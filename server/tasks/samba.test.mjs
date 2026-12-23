import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { onLinux } from "../../test/platform.mjs";
import { discoveryState, parseSmbConf, renderSmbConf, sambaApply, sambaDiagnose, sambaDiscoverySet, sambaRecycleEmpty, sambaShareWritable, sambaUserRemove, sambaUserSet, sharePathDenyPrefixes, validateSambaConfig } from "./samba.mjs";
import { cleanServedPath } from "./served-folder.mjs";

function fakeRun({ testparmFails = false, lanDevice = "eno1", users = {} } = {}) {
  return vi.fn(async (binary, args) => {
    if (binary.endsWith("testparm")) return testparmFails ? { ok: false, stdout: "", stderr: "Error loading services" } : { ok: true, stdout: "Loaded services file OK.", stderr: "" };
    if (binary.endsWith("/ip")) return { ok: true, stdout: JSON.stringify([{ dst: "default", dev: lanDevice }]), stderr: "" };
    if (binary.endsWith("getent") && args[0] === "group") return { ok: true, stdout: "sambashare:x:125:", stderr: "" };
    if (binary.endsWith("getent") && args[0] === "passwd") { const entry = users[args[1]]; return entry ? { ok: true, stdout: entry, stderr: "" } : { ok: false, stdout: "", stderr: "" }; }
    // `ss -H -l -n -t`: State Recv-Q Send-Q Local:Port Peer:Port (no type column with a single -t)
    if (binary.endsWith("/ss")) return { ok: true, stdout: "LISTEN 0 50 100.64.0.5:445 0.0.0.0:*\nLISTEN 0 50 127.0.0.1:445 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:8787 0.0.0.0:*\n", stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  });
}
function fakeFiles({ existing = null, ownerUid = 1000 } = {}) {
  const state = { conf: existing, written: {}, backups: [] };
  return {
    state,
    readFile: vi.fn(async () => { if (state.conf === null) throw new Error("ENOENT"); return state.conf; }),
    writeFile: vi.fn(async (path, content) => { state.written[path] = content; if (path === "/etc/samba/smb.conf") state.conf = content; }),
    rename: vi.fn(async (from, to) => { state.written[to] = state.written[from]; state.conf = state.written[to]; delete state.written[from]; }),
    copyFile: vi.fn(async (from, to) => { state.backups.push(to); }),
    stat: vi.fn(async () => ({ isDirectory: () => true, uid: ownerUid })),
    access: vi.fn(async () => {}),
  };
}

describe("what a share may serve, and who may sign in", () => {
  // A share is served by smbd as root, and a medium-risk approval sets it up: the folders it may
  // name are the ones BoxPilot does not protect, however the path is spelled.
  it.each(["/./etc", "//etc", "/srv/./../etc", "/.", "//", "/var", "/var/lib", "/mnt/boxpilot", "/mnt/boxpilot/backup", "/srv//x"])("refuses %s", (path) => {
    expect(validateSambaConfig({ shares: [{ name: "X", path }] })).toContain("system locations");
  });

  it("still serves ordinary folders", () => {
    for (const path of ["/srv/media", "/mnt/nas-media", "/home/homebox/Shared", "/media/usb", "/data/photos"]) expect(validateSambaConfig({ shares: [{ name: "X", path }] })).toBeNull();
  });

  it("refuses a folder that leads into a protected location through a link", async () => {
    const files = { ...fakeFiles({ existing: "# Managed by BoxPilot\n[global]\n" }), realpath: vi.fn(async () => "/etc") };
    await expect(sambaApply({ shares: [{ name: "Media", path: "/srv/media" }] }, { run: fakeRun(), files })).rejects.toThrow(/protected|system location/);
    expect(files.writeFile).not.toHaveBeenCalled();
  });

  it("refuses a folder that reaches a login account's home only through a link", async () => {
    const files = { ...fakeFiles({ existing: "# Managed by BoxPilot\n[global]\n" }), realpath: vi.fn(async () => "/home/admin") };
    await expect(sambaApply({ shares: [{ name: "Media", path: "/srv/media" }] }, { run: fakeRun(), files })).rejects.toThrow(/leads to \/home\/admin, which reaches a login account's home/);
    expect(files.writeFile).not.toHaveBeenCalled();
  });

  // Needs Linux: a real symbolic link to /etc, resolved by the real realpath the task uses.
  // Resolves against the host's real /etc, which only a Linux checkout has in the shape this asserts.
  it.skipIf(!onLinux)("refuses a real link into /etc, resolved as the root task resolves it", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-share-"));
    try {
      await symlink("/etc", path.join(directory, "media"));
      const files = { ...fakeFiles({ existing: "# Managed by BoxPilot\n[global]\n" }), realpath };
      await expect(sambaApply({ shares: [{ name: "Media", path: path.join(directory, "media") }] }, { run: fakeRun(), files })).rejects.toThrow(/leads to \/etc/);
      expect(files.writeFile).not.toHaveBeenCalled();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("never hands a protected folder to anyone, however the share's path was written", async () => {
    const conf = "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0\n[Etc]\n   path = /./etc\n   read only = no\n";
    const chown = vi.fn(async () => {});
    const files = { ...fakeFiles({ existing: conf, ownerUid: 0 }), realpath: vi.fn(async (value) => value) };
    await expect(sambaShareWritable({ share: "Etc" }, { run: fakeRun({ users: { 1000: "homebox:x:1000:1000::/home/homebox:/bin/bash" } }), files, chown })).rejects.toThrow();
    expect(chown).not.toHaveBeenCalled();
  });

  it("gives root, and system accounts it did not make, no file-server password", async () => {
    const run = fakeRun({ users: { root: "root:x:0:0:root:/root:/bin/bash", "www-data": "www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin", backup: "backup:x:998:998:BoxPilot Samba user:/nonexistent:/usr/sbin/nologin" } });
    await expect(sambaUserSet({ username: "root", password: "long enough pw" }, { run })).rejects.toThrow(/system account/);
    await expect(sambaUserSet({ username: "www-data", password: "long enough pw" }, { run })).rejects.toThrow(/system account/);
    expect(run.mock.calls.some(([binary]) => binary.endsWith("smbpasswd") || binary.endsWith("usermod"))).toBe(false);
    // One BoxPilot made earlier keeps working.
    await expect(sambaUserSet({ username: "backup", password: "long enough pw" }, { run })).resolves.toMatchObject({ updated: true });
  });

  // A reload rereads smb.conf but keeps the sockets smbd already has: one started by the package
  // with its own configuration went on listening on every address after a tailnet-only apply.
  it("restarts smbd when a reload leaves it listening on every address", async () => {
    const files = fakeFiles({ existing: "# Managed by BoxPilot\n[global]\n" });
    let restarted = false;
    const base = fakeRun();
    const run = vi.fn(async (binary, args, options) => {
      if (binary.endsWith("systemctl") && args[0] === "restart" && args[1] === "smbd") { restarted = true; return { ok: true, stdout: "", stderr: "" }; }
      if (binary.endsWith("/ss")) return { ok: true, stdout: restarted ? "LISTEN 0 50 127.0.0.1:445 0.0.0.0:*\nLISTEN 0 50 [::1]:445 [::]:*\n" : "LISTEN 0 50 0.0.0.0:445 0.0.0.0:*\nLISTEN 0 50 [::]:445 [::]:*\n", stderr: "" };
      return base(binary, args, options);
    });
    const result = await sambaApply({ shares: [{ name: "Media", path: "/srv/media" }] }, { run, files });
    expect(restarted).toBe(true);
    expect(result.listening).toEqual(["127.0.0.1:445", "[::1]:445"]);
  });

  it("tells Samba itself never to sign root in", () => {
    expect(renderSmbConf({ scope: "tailscale" })).toContain("   invalid users = root\n");
  });
});

describe("samba tasks", () => {
  it("refuses a comment that would swallow the next line, and a path Samba would rewrite", () => {
    expect(validateSambaConfig({ shares: [{ name: "Media", path: "/srv/media", comment: "films \\ " }] })).toContain("backslash");
    expect(validateSambaConfig({ shares: [{ name: "Media", path: "/srv/%h/media" }] })).toContain("Samba replaces");
    expect(validateSambaConfig({ shares: [{ name: "Media", path: "/srv/50% off", comment: "C:\\films, on %h" }] })).toBeNull();
  });

  it("validates the declarative configuration", () => {
    expect(validateSambaConfig({ shares: [{ name: "Media", path: "/mnt/nas-media", readOnly: true, guest: true }] })).toBeNull();
    expect(validateSambaConfig({ scope: "internet" })).toContain("scope");
    expect(validateSambaConfig({ workgroup: "bad group" })).toContain("workgroup");
    expect(validateSambaConfig({ shares: [{ name: "global", path: "/srv" }] })).toContain("invalid");
    expect(validateSambaConfig({ shares: [{ name: "A", path: "/srv/a" }, { name: "a", path: "/srv/b" }] })).toContain("twice");
    expect(validateSambaConfig({ shares: [{ name: "Etc", path: "/etc" }] })).toContain("system locations");
    expect(validateSambaConfig({ shares: [{ name: "Up", path: "/srv/../etc" }] })).toContain("system locations");
    expect(validateSambaConfig({ shares: [{ name: "X", path: "/srv/x", guest: true, users: ["jamie"] }] })).toContain("guest share");
    expect(validateSambaConfig({ shares: [{ name: "X", path: "/srv/x", users: ["Jamie!"] }] })).toContain("usernames");
  });

  it("renders a tailnet-only configuration and parses it back", () => {
    const text = renderSmbConf({ scope: "tailscale", shares: [{ name: "Media", path: "/mnt/nas-media/", comment: "Films", readOnly: true, guest: true }, { name: "Private", path: "/srv/private", users: ["jamie", "sam"] }], forceUsers: { Private: "homebox" } });
    expect(text.startsWith("# Managed by BoxPilot")).toBe(true);
    expect(text).toContain("   interfaces = lo tailscale0\n   bind interfaces only = yes\n   smb ports = 445\n   disable netbios = yes");
    expect(text).toContain("[Media]\n   comment = Films\n   path = /mnt/nas-media\n   browseable = yes\n   read only = yes\n   guest ok = yes\n   force group = sambashare");
    expect(text).toContain("[Private]\n   comment = Private\n   path = /srv/private\n   browseable = yes\n   read only = no\n   guest ok = no\n   valid users = jamie sam\n   force user = homebox");
    const parsed = parseSmbConf(text);
    expect(parsed).toMatchObject({ managed: true, workgroup: "WORKGROUP", scope: "tailscale", interfaces: ["lo", "tailscale0"] });
    expect(parsed.shares).toEqual([
      { name: "Media", path: "/mnt/nas-media", comment: "Films", readOnly: true, guest: true, users: [], forceUser: null, recycle: false },
      { name: "Private", path: "/srv/private", comment: "Private", readOnly: false, guest: false, users: ["jamie", "sam"], forceUser: "homebox", recycle: false },
    ]);
    expect(renderSmbConf({ scope: "lan", lanInterface: "eno1" })).toContain("   interfaces = lo tailscale0 eno1\n   bind interfaces only = yes\n   smb ports = 445\n   disable netbios = no");
    expect(parseSmbConf("[global]\n   workgroup = HOME\n[printers]\n   path = /var/spool/samba\n   printable = yes\n")).toMatchObject({ managed: false, workgroup: "HOME", scope: "lan", shares: [] });
  });

  it("turns directory leases off where smbd has them, and leaves the option out where it does not", async () => {
    // Samba 4.22 and later: with directory leases on, Windows cannot make a folder inside one it has just made.
    const rendered = renderSmbConf({ shares: [] });
    expect(rendered).toContain("   server smb encrypt = desired\n   smb3 directory leases = no\n");
    expect(parseSmbConf(rendered).directoryLeases).toBe("no");
    expect(renderSmbConf({ shares: [], directoryLeasesOff: false })).not.toContain("directory leases");
    const applyWith = async (version) => {
      const files = fakeFiles();
      const base = fakeRun();
      const run = vi.fn(async (binary, args, options) => (binary.endsWith("/smbd") && args[0] === "--version" ? version : base(binary, args, options)));
      await sambaApply({ shares: [] }, { run, files });
      return files.state.conf;
    };
    expect(await applyWith({ ok: true, stdout: "Version 4.23.6-Ubuntu-4.23.6+dfsg-1ubuntu2.4", stderr: "" })).toContain("   smb3 directory leases = no\n");
    expect(await applyWith({ ok: true, stdout: "Version 5.0.1", stderr: "" })).toContain("   smb3 directory leases = no\n");
    // 4.19 (Ubuntu 24.04) does not know the option and would log a warning about it on every start.
    expect(await applyWith({ ok: true, stdout: "Version 4.19.5-Ubuntu", stderr: "" })).not.toContain("directory leases");
    // A version smbd will not tell: write it, since older Samba only ignores the line.
    expect(await applyWith({ ok: false, stdout: "", stderr: "smbd: not found" })).toContain("   smb3 directory leases = no\n");
  });

  it("renders a recycle bin for a share, and empties it by share name only", async () => {
    const conf = renderSmbConf({ scope: "lan", lanInterface: "eno1", shares: [{ name: "dump", path: "/mnt/the-dump", readOnly: false, guest: false, users: ["homebox"], recycle: true }], forceUsers: { dump: "homebox" } });
    expect(conf).toContain("vfs objects = fruit streams_xattr recycle");
    expect(conf).toContain("recycle:repository = .recycle");
    expect(parseSmbConf(conf).shares[0].recycle).toBe(true);

    const calls = [];
    const run = vi.fn(async (binary, args) => { calls.push([binary, ...args]); return binary.endsWith("/du") ? { ok: true, stdout: "5242880\t/mnt/the-dump/.recycle", stderr: "" } : { ok: true, stdout: "", stderr: "" }; });
    const files = { readFile: vi.fn(async () => conf) };

    const all = await sambaRecycleEmpty({ share: "dump" }, { run, files });
    expect(all).toMatchObject({ emptied: true, share: "dump", path: "/mnt/the-dump/.recycle", freedBytes: 5242880 });
    expect(calls.some(([bin, ...a]) => bin.endsWith("/rm") && a.includes("/mnt/the-dump/.recycle"))).toBe(true);

    calls.length = 0;
    await sambaRecycleEmpty({ share: "dump", olderThanDays: 30 }, { run, files });
    expect(calls.some(([bin, ...a]) => bin.endsWith("/find") && a.includes("-mtime") && a.includes("+30"))).toBe(true);
    expect(calls.some(([bin]) => bin.endsWith("/rm"))).toBe(false); // an age-based clean never wipes the whole bin

    await expect(sambaRecycleEmpty({ share: "nope" }, { run, files })).rejects.toThrow(/No share named/);
  });

  it("applies the configuration: backs up a foreign smb.conf, validates with testparm, reloads, and verifies listening", async () => {
    const files = fakeFiles({ existing: "[global]\n   workgroup = OLD\n" });
    const run = fakeRun({ users: { 1000: "homebox:x:1000:1000::/home/homebox:/bin/bash" } });
    const result = await sambaApply({ scope: "tailscale", shares: [{ name: "Media", path: "/mnt/nas-media", readOnly: true, guest: true }] }, { run, files });
    expect(result).toMatchObject({ applied: true, scope: "tailscale", shares: ["Media"], interfaces: ["lo", "tailscale0"], listening: ["100.64.0.5:445", "127.0.0.1:445"], forceUsers: { Media: "homebox" } });
    expect(files.state.backups).toEqual(["/etc/samba/smb.conf.before-boxpilot"]);
    expect(files.state.conf).toContain("[Media]");
    expect(files.state.conf).toContain("force user = homebox");
    const calls = run.mock.calls.map(([binary, args]) => `${binary.split("/").at(-1)} ${args.join(" ")}`);
    expect(calls).toContain("testparm -s --suppress-prompt /etc/samba/smb.conf");
    expect(calls).toContain("systemctl enable --now smbd");
    expect(calls).toContain("systemctl reload-or-restart smbd");
    expect(calls).toContain("systemctl disable --now nmbd");
    // LAN scope resolves the default-route interface and keeps NetBIOS for discovery.
    const lan = await sambaApply({ scope: "lan", shares: [] }, { run: fakeRun(), files: fakeFiles() });
    expect(lan.interfaces).toEqual(["lo", "tailscale0", "eno1"]);
  });

  it("restores the previous smb.conf when testparm rejects the new one, and refuses without Samba", async () => {
    const files = fakeFiles({ existing: "# Managed by BoxPilot\n[global]\n" });
    await expect(sambaApply({ shares: [{ name: "X", path: "/srv/x" }] }, { run: fakeRun({ testparmFails: true }), files })).rejects.toThrow("put the previous smb.conf back");
    expect(files.state.conf).toBe("# Managed by BoxPilot\n[global]\n");
    expect(files.state.backups).toEqual([]); // already managed: no backup copy
    const missing = fakeFiles();
    missing.access = vi.fn(async () => { throw new Error("ENOENT"); });
    await expect(sambaApply({ shares: [] }, { run: fakeRun(), files: missing })).rejects.toThrow("not installed");
    await expect(sambaApply({ shares: [{ name: "Bad", path: "/etc" }] }, { run: fakeRun(), files: fakeFiles() })).rejects.toThrow("Invalid configuration");
  });

  it("creates shell-less accounts and feeds smbpasswd on stdin, never on the command line", async () => {
    const run = fakeRun();
    await expect(sambaUserSet({ username: "sam", password: "correct horse battery" }, { run })).resolves.toEqual({ username: "sam", created: true, updated: false });
    expect(run).toHaveBeenCalledWith("/usr/sbin/useradd", ["--system", "--no-create-home", "--shell", "/usr/sbin/nologin", "--groups", "sambashare", "--comment", "BoxPilot Samba user", "sam"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/bin/smbpasswd", ["-s", "-a", "sam"], expect.objectContaining({ input: "correct horse battery\ncorrect horse battery\n" }));
    expect(run.mock.calls.every(([, args]) => !args.join(" ").includes("correct horse"))).toBe(true);
    const existing = fakeRun({ users: { homebox: "homebox:x:1000:1000::/home/homebox:/bin/bash" } });
    await expect(sambaUserSet({ username: "homebox", password: "another long one" }, { run: existing })).resolves.toMatchObject({ created: false, updated: true });
    expect(existing).toHaveBeenCalledWith("/usr/sbin/usermod", ["-a", "-G", "sambashare", "homebox"], expect.anything());
    await expect(sambaUserSet({ username: "sam", password: "short" }, { run })).rejects.toThrow("8 to 128");
    await expect(sambaUserSet({ username: "Bad Name", password: "long enough pw" }, { run })).rejects.toThrow("Username");
    await expect(sambaUserRemove({ username: "sam" }, { run })).resolves.toEqual({ username: "sam", removed: true, accountKept: true });
    expect(run).toHaveBeenCalledWith("/usr/bin/smbpasswd", ["-x", "sam"], expect.anything());
  });
  it("turns Windows discovery on: installs wsdd only when missing, then enables it and opens the discovery ports", async () => {
    // The reason a healthy share is invisible in File Explorer: Windows browses with WS-Discovery,
    // which Samba does not speak. wsdd answers it, and the multicast needs the two ports open.
    let installed = false;
    const run = vi.fn(async (binary, args) => {
      if (binary.endsWith("apt-get")) { installed = true; return { ok: true, stdout: "", stderr: "" }; }
      if (args?.[0] === "is-active") return { ok: true, stdout: "active\n", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    });
    const files = { access: async (target) => { if (target.includes("wsdd-server") || (target.includes("wsdd") && !installed)) throw new Error("ENOENT"); }, readFile: async () => "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0 eno1\n" };

    const first = await sambaDiscoverySet({ enabled: true }, { run, files });
    expect(first).toMatchObject({ enabled: true, installed: true, running: true, allowed: ["3702/udp", "5357/tcp"] });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "-y", "--no-install-recommends", "wsdd"], expect.anything());   // the env is pinned by its own test below
    expect(run).toHaveBeenCalledWith(expect.stringContaining("systemctl"), ["enable", "--now", "wsdd"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/sbin/ufw", ["allow", "3702/udp", "comment", "BoxPilot WS-Discovery"], expect.anything());

    // Already installed: no second apt-get, the service is just (re-)enabled.
    run.mockClear();
    await sambaDiscoverySet({ enabled: true }, { run, files });
    expect(run.mock.calls.some(([binary]) => binary.endsWith("apt-get"))).toBe(false);
  });

  it("installs and starts wsdd-server where the release split the service out of wsdd (Ubuntu 26.04)", async () => {
    // wsdd 0.8 ships the tool in wsdd and the service in wsdd-server. A server with only the tool
    // has /usr/bin/wsdd but no unit, and starting "wsdd" failed with "Unit wsdd.service does not
    // exist" - what the owner's server did before this.
    let serverInstalled = false;
    const run = vi.fn(async (binary, args) => {
      if (binary.endsWith("apt-cache")) return { ok: true, stdout: "wsdd-server:\n  Installed: (none)\n  Candidate: 2:0.8-5ubuntu1\n", stderr: "" };
      if (binary.endsWith("apt-get")) { serverInstalled = args.includes("wsdd-server"); return { ok: true, stdout: "", stderr: "" }; }
      if (args?.[0] === "is-active") return { ok: true, stdout: "active\n", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    });
    // The wsdd tool is already there; only wsdd-server brings a unit.
    const files = { access: async (target) => { if (target === "/usr/bin/wsdd") return; if (target.endsWith("wsdd-server.service") && serverInstalled) return; throw new Error("ENOENT"); }, readFile: async () => "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0 eno1\n" };

    const result = await sambaDiscoverySet({ enabled: true }, { run, files });
    expect(result).toMatchObject({ enabled: true, installed: true, running: true, unit: "wsdd-server" });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "-y", "--no-install-recommends", "wsdd-server"], expect.anything());
    expect(run).toHaveBeenCalledWith(expect.stringContaining("systemctl"), ["enable", "--now", "wsdd-server"], expect.anything());
    expect(run).not.toHaveBeenCalledWith(expect.stringContaining("systemctl"), ["enable", "--now", "wsdd"], expect.anything());
  });

  it("counts the wsdd tool without a service as not installed", async () => {
    const run = vi.fn(async () => ({ ok: true, stdout: "", stderr: "" }));
    const files = { access: async (target) => { if (target === "/usr/bin/wsdd") return; throw new Error("ENOENT"); } };
    await expect(discoveryState(run, files)).resolves.toEqual({ installed: false, running: false, unit: null });
  });

  it("turns Windows discovery off by stopping wsdd and withdrawing the discovery rules", async () => {
    const run = vi.fn(async () => ({ ok: true, stdout: "inactive\n", stderr: "" }));
    const files = { access: async () => { throw new Error("ENOENT"); }, readFile: async () => "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0 eno1\n" };
    await expect(sambaDiscoverySet({ enabled: false }, { run, files })).resolves.toMatchObject({ enabled: false, installed: false });
    // Whichever unit this release has is disabled; the one it lacks is simply not there.
    expect(run).toHaveBeenCalledWith(expect.stringContaining("systemctl"), ["disable", "--now", "wsdd-server"], expect.anything());
    expect(run).toHaveBeenCalledWith(expect.stringContaining("systemctl"), ["disable", "--now", "wsdd"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/sbin/ufw", ["--force", "delete", "allow", "3702/udp"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/sbin/ufw", ["--force", "delete", "allow", "5357/tcp"], expect.anything());
  });

  it("reports a clear failure when wsdd cannot be installed", async () => {
    const run = vi.fn(async (binary) => (binary.endsWith("apt-get") ? { ok: false, stdout: "", stderr: "E: Unable to locate package wsdd" } : { ok: true, stdout: "", stderr: "" }));
    const files = { access: async () => { throw new Error("ENOENT"); }, readFile: async () => "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0 eno1\n" };
    await expect(sambaDiscoverySet({ enabled: true }, { run, files })).rejects.toThrow("Could not install wsdd");
  });
  describe("sambaDiagnose", () => {
    const CONF = [
      "# Managed by BoxPilot", "[global]", "   workgroup = WORKGROUP", "   interfaces = lo tailscale0 eno1", "   smb3 directory leases = no",
      "[the-dump]", "   path = /mnt/the-dump", "   read only = no", "   guest ok = no", "   valid users = alex",
    ].join("\n");
    // A server where everything that can be right, is: running, valid, listening, discoverable.
    function healthyRun({ discovery = true, ufw = "Status: active\n445/tcp ALLOW Anywhere\n", listen = "LISTEN 0 50 0.0.0.0:445 0.0.0.0:*", smbd = "Version 4.23.6-Ubuntu-4.23.6+dfsg-1ubuntu2.4" } = {}) {
      return vi.fn(async (binary, args) => {
        if (binary.endsWith("/smbd") && args?.[0] === "--version") return { ok: true, stdout: smbd, stderr: "" };
        if (args?.[0] === "is-active" && args?.[1] === "smbd") return { ok: true, stdout: "active\n", stderr: "" };
        if (args?.[0] === "is-active" && args?.[1] === "wsdd") return { ok: true, stdout: discovery ? "active\n" : "inactive\n", stderr: "" };
        if (binary.endsWith("testparm")) return { ok: true, stdout: "", stderr: "" };
        if (binary.endsWith("/ss")) return { ok: true, stdout: listen, stderr: "" };
        if (binary.endsWith("ufw")) return { ok: true, stdout: ufw, stderr: "" };
        if (args?.[0] === "group") return { ok: true, stdout: "sambashare:x:1001:alex\n", stderr: "" };
        return { ok: true, stdout: "", stderr: "" };
      });
    }
    const filesFor = ({ uid = 1000, exists = true, isDir = true, wsdd = true, conf = CONF } = {}) => ({
      readFile: async () => conf,
      stat: async () => { if (!exists) throw new Error("ENOENT"); return { uid, isDirectory: () => isDir }; },
      access: async (target) => { if (target.includes("wsdd-server") || (target.includes("wsdd") && !wsdd)) throw new Error("ENOENT"); },
    });
    const byId = (result) => Object.fromEntries(result.checks.map((check) => [check.id, check]));

    it("reports a healthy server as ok across the board", async () => {
      const result = await sambaDiagnose({}, { run: healthyRun(), files: filesFor() });
      expect(result.ok).toBe(true);
      const checks = byId(result);
      expect(checks.running.state).toBe("ok");
      expect(checks.config.state).toBe("ok");
      expect(checks.listening.detail).toContain("0.0.0.0:445");
      expect(checks.discovery.state).toBe("ok");
      expect(checks["share.the-dump.write"].state).toBe("ok");
      expect(checks["directory-leases"]).toBeUndefined();
    });

    it("warns that Windows may stop copying folders when a file written before the fix leaves directory leases on", async () => {
      const before = CONF.replace("   smb3 directory leases = no\n", "");
      const result = await sambaDiagnose({}, { run: healthyRun(), files: filesFor({ conf: before }) });
      const leases = byId(result)["directory-leases"];
      expect(leases.state).toBe("warn");
      expect(leases.detail).toContain("Insufficient system resources");
      expect(leases.hint).toContain("Apply the shares again");
      expect(result.ok).toBe(true); // the shares still work; only deep folder copies fail
      // Samba before 4.22 has no directory leases, and a file BoxPilot does not manage is not its to rewrite.
      expect(byId(await sambaDiagnose({}, { run: healthyRun({ smbd: "Version 4.19.5-Ubuntu" }), files: filesFor({ conf: before }) }))["directory-leases"]).toBeUndefined();
      expect(byId(await sambaDiagnose({}, { run: healthyRun(), files: filesFor({ conf: before.replace("# Managed by BoxPilot\n", "") }) }))["directory-leases"]).toBeUndefined();
    });

    it("names the silent failure: a root-owned folder nobody can write to", async () => {
      // The qBittorrent/the-dump class of problem - connecting works, writing fails, no error anywhere.
      const result = await sambaDiagnose({}, { run: healthyRun(), files: filesFor({ uid: 0 }) });
      const write = byId(result)["share.the-dump.write"];
      expect(result.ok).toBe(false);
      expect(write.state).toBe("problem");
      expect(write.detail).toContain("owned by root");
      expect(write.hint).toContain("Hand the folder to a user");
    });

    it("explains an invisible-but-working server, and does not call it broken", async () => {
      const result = await sambaDiagnose({}, { run: healthyRun({ discovery: false }), files: filesFor({ wsdd: false }) });
      const discovery = byId(result).discovery;
      expect(discovery.state).toBe("warn");            // a warning, not a problem: the share does work
      expect(result.ok).toBe(true);                     // so the overall verdict stays ok
      expect(discovery.detail).toContain("WS-Discovery");
      expect(discovery.hint).toContain("type the address");
    });

    it("catches a missing folder, a blocking firewall, and users that do not exist", async () => {
      const gone = await sambaDiagnose({}, { run: healthyRun(), files: filesFor({ exists: false }) });
      expect(byId(gone)["share.the-dump.path"].state).toBe("problem");

      const blocked = await sambaDiagnose({}, { run: healthyRun({ ufw: "Status: active\n22/tcp ALLOW Anywhere\n" }), files: filesFor() });
      expect(byId(blocked).firewall.state).toBe("problem");

      const noUser = vi.fn(async (binary, args) => (args?.[0] === "group" ? { ok: true, stdout: "sambashare:x:1001:\n", stderr: "" } : healthyRun()(binary, args)));
      const missing = await sambaDiagnose({}, { run: noUser, files: filesFor() });
      expect(byId(missing)["share.the-dump.users"].detail).toContain("alex");
    });

    it("stops at the first thing that makes the rest moot", async () => {
      const result = await sambaDiagnose({}, { run: healthyRun(), files: { ...filesFor(), access: async () => { throw new Error("ENOENT"); } } });
      expect(result.ok).toBe(false);
      expect(result.checks).toHaveLength(1);
      expect(result.checks[0].id).toBe("installed");
    });
  });
  it("refuses to open LAN ports when the shares are tailnet-only", async () => {
    // wsdd multicasts this server's name to the LAN and the two rules are LAN-facing. On a
    // tailnet-only server that is the opposite of what the scope asked for. The UI hides the
    // button in that scope, but a hidden button is not a check.
    const tailnetOnly = "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0\n";
    const run = vi.fn(async () => ({ ok: true, stdout: "", stderr: "" }));
    const files = { access: async () => {}, readFile: async () => tailnetOnly };   // wsdd present
    await expect(sambaDiscoverySet({ enabled: true }, { run, files })).rejects.toThrow("Tailscale only");
    expect(run.mock.calls.some(([binary]) => binary.endsWith("ufw") || binary.endsWith("apt-get"))).toBe(false);
    // Turning it off is always allowed: there is no reason to refuse to close ports.
    await expect(sambaDiscoverySet({ enabled: false }, { run, files })).resolves.toMatchObject({ enabled: false });
  });

  it("suspends needrestart while installing, so apt cannot restart BoxPilot mid-job", async () => {
    let installed = false;
    const run = vi.fn(async (binary) => { if (binary.endsWith("apt-get")) installed = true; return { ok: true, stdout: "active\n", stderr: "" }; });
    const files = { access: async (target) => { if (target.includes("wsdd-server") || (target.includes("wsdd") && !installed)) throw new Error("ENOENT"); }, readFile: async () => "# Managed by BoxPilot\n[global]\n   interfaces = lo tailscale0 eno1\n" };
    await sambaDiscoverySet({ enabled: true }, { run, files });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", expect.anything(), expect.objectContaining({ env: { DEBIAN_FRONTEND: "noninteractive", NEEDRESTART_SUSPEND: "1" } }));
  });
});

describe("letting people write to a share nobody can write to (M35)", () => {
  // Samba writes as the folder's owner; a root-owned folder leaves it nobody to write as, so every
  // client is read-only however the share is set. Repair used to say "hand the folder to a user".
  const conf = renderSmbConf({ shares: [{ name: "Documents", path: "/srv/documents" }, { name: "Media", path: "/mnt/media", readOnly: true, guest: true }] });
  function rig({ fstype = "ext4", users = { 1000: "alex:x:1000:1000::/home/alex:/bin/bash" } } = {}) {
    const files = fakeFiles({ existing: conf });
    const owner = { uid: 0 };
    files.stat = vi.fn(async () => ({ isDirectory: () => true, uid: owner.uid }));
    const base = fakeRun({ users });
    const run = vi.fn(async (binary, args, options) => (binary.endsWith("findmnt") ? { ok: true, stdout: `${fstype} ${fstype === "exfat" ? "/mnt/the-dump" : "/"}\n`, stderr: "" } : base(binary, args, options)));
    const chown = vi.fn(async (_path, uid) => { owner.uid = uid; });
    return { files, run, chown, owner };
  }

  it("hands that one folder to the user apps run as, and applies the shares so it writes as them", async () => {
    const { files, run, chown } = rig();
    const result = await sambaShareWritable({ share: "Documents" }, { run, files, chown });
    expect(result).toEqual({ writable: true, share: "Documents", path: "/srv/documents", owner: "alex", forceUser: "alex" });
    expect(chown).toHaveBeenCalledWith("/srv/documents", 1000, 1000);
    expect(chown).toHaveBeenCalledTimes(1);   // the folder itself, never what is inside it
    expect(parseSmbConf(files.state.conf).shares.find((share) => share.name === "Documents").forceUser).toBe("alex");
    // The read-only share is applied again as it was.
    expect(parseSmbConf(files.state.conf).shares.find((share) => share.name === "Media")).toMatchObject({ readOnly: true, guest: true });
  });

  it("refuses a folder on an exFAT drive, which keeps no owners, and names the fix that works, before changing anything", async () => {
    const { files, run, chown } = rig({ fstype: "exfat" });
    await expect(sambaShareWritable({ share: "Documents" }, { run, files, chown })).rejects.toThrow('keeps no owners, so the folder cannot be handed to anyone; the drive\'s mount decides. Use "Let apps write to the drive"');
    expect(chown).not.toHaveBeenCalled();
    expect(files.writeFile).not.toHaveBeenCalled();
  });

  it("refuses a read-only share, one that is not there, and a server with no user to hand it to", async () => {
    const { files, run, chown } = rig();
    await expect(sambaShareWritable({ share: "Media" }, { run, files, chown })).rejects.toThrow("read-only on purpose");
    await expect(sambaShareWritable({ share: "Nope" }, { run, files, chown })).rejects.toThrow("There is no share named Nope");
    await expect(sambaShareWritable({ share: "../x" }, { run, files, chown })).rejects.toThrow("Share name is invalid");
    const nobody = rig({ users: {} });
    await expect(sambaShareWritable({ share: "Documents" }, { run: nobody.run, files: nobody.files, chown: nobody.chown })).rejects.toThrow("There is no user 1000");
    expect(chown).not.toHaveBeenCalled();
  });
});

describe("results that tell the truth (M73)", () => {
  const conf = "# Managed by BoxPilot\n[global]\n";
  const failing = (match, stderr = "it failed") => {
    const base = fakeRun({ users: { homebox: "homebox:x:1000:1000::/home/homebox:/bin/bash" } });
    return vi.fn(async (binary, args, options) => (match(binary, args) ? { ok: false, stdout: "", stderr } : base(binary, args, options)));
  };

  it("refuses to share the old backup mount, /mnt/boxpilot-backup, and anything inside it (M72)", () => {
    for (const path of ["/mnt/boxpilot-backup", "/mnt/boxpilot-backup/", "/mnt/boxpilot-backup/apps"]) {
      expect(cleanServedPath(path, sharePathDenyPrefixes)).toBeNull();
      expect(validateSambaConfig({ shares: [{ name: "X", path }] })).toContain("system locations");
    }
    // A name that only starts the same is someone else's folder.
    expect(cleanServedPath("/mnt/boxpilot-backups", sharePathDenyPrefixes)).toBe("/mnt/boxpilot-backups");
  });

  it("fails when the account cannot be enabled, rather than saying the password was set", async () => {
    const run = failing((binary, args) => binary.endsWith("smbpasswd") && args[0] === "-e", "Failed to modify password entry");
    const log = vi.fn();
    await expect(sambaUserSet({ username: "sam", password: "correct horse battery" }, { run, log })).rejects.toThrow(/could not be enabled, so it cannot sign in yet: Failed to modify password entry/);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Samba password set"), "stdout");
  });

  it("warns, and still sets the password, when an existing account cannot join sambashare", async () => {
    const run = failing((binary) => binary.endsWith("usermod"), "usermod: group 'sambashare' does not exist");
    const result = await sambaUserSet({ username: "homebox", password: "another long one" }, { run });
    expect(result).toMatchObject({ created: false, updated: true });
    expect(result.warnings).toEqual([expect.stringContaining("could not be added to the sambashare group")]);
    // Nothing to warn about when it worked.
    expect(await sambaUserSet({ username: "homebox", password: "another long one" }, { run: fakeRun({ users: { homebox: "homebox:x:1000:1000::/home/homebox:/bin/bash" } }) })).not.toHaveProperty("warnings");
  });

  it("on a first apply Samba rejects, removes the new smb.conf and says so, rather than claiming a restore", async () => {
    const files = { ...fakeFiles(), unlink: vi.fn(async () => {}) };
    await expect(sambaApply({ shares: [{ name: "X", path: "/srv/x" }] }, { run: fakeRun({ testparmFails: true }), files })).rejects.toThrow("there was no smb.conf before, so the rejected one was removed");
    expect(files.unlink).toHaveBeenCalledWith("/etc/samba/smb.conf");
    const stuck = { ...fakeFiles(), unlink: vi.fn(async () => { throw new Error("EROFS"); }) };
    await expect(sambaApply({ shares: [] }, { run: fakeRun({ testparmFails: true }), files: stuck })).rejects.toThrow("could not be removed (EROFS); it is still at /etc/samba/smb.conf");
  });

  it("says the previous smb.conf could not be put back when writing it fails", async () => {
    const files = fakeFiles({ existing: conf });
    const write = files.writeFile;
    files.writeFile = vi.fn(async (path, content, options) => { if (path === "/etc/samba/smb.conf") throw new Error("ENOSPC"); return write(path, content, options); });
    await expect(sambaApply({ shares: [] }, { run: fakeRun({ testparmFails: true }), files })).rejects.toThrow("could not put the previous smb.conf back (ENOSPC)");
  });

  it("fails when smbd does not reload, and warns when nmbd will not follow the scope", async () => {
    const reload = failing((binary, args) => args[0] === "reload-or-restart", "Job failed");
    await expect(sambaApply({ shares: [] }, { run: reload, files: fakeFiles({ existing: conf }) })).rejects.toThrow("smbd did not load it: Job failed");
    const nmbd = failing((binary, args) => args.includes("nmbd"), "Unit nmbd.service not found");
    const lan = await sambaApply({ scope: "lan", shares: [] }, { run: nmbd, files: fakeFiles({ existing: conf }) });
    expect(lan.warnings).toEqual([expect.stringContaining("nmbd did not start (Unit nmbd.service not found)")]);
    const tailnet = await sambaApply({ shares: [] }, { run: nmbd, files: fakeFiles({ existing: conf }) });
    expect(tailnet.warnings).toEqual([expect.stringContaining("nmbd could not be stopped")]);
    expect(await sambaApply({ shares: [] }, { run: fakeRun(), files: fakeFiles({ existing: conf }) })).not.toHaveProperty("warnings");
  });

  it("logs, and still reports the bin emptied, when only the empty folders cannot be removed", async () => {
    const files = { readFile: async () => "# Managed by BoxPilot\n[global]\n[Media]\n   path = /srv/media\n   vfs objects = fruit streams_xattr recycle\n" };
    const run = failing((binary, args) => binary.endsWith("find") && args.includes("-empty"), "find: cannot delete: Device or resource busy");
    const log = vi.fn();
    await expect(sambaRecycleEmpty({ share: "Media", olderThanDays: 30 }, { run, log, files })).resolves.toMatchObject({ emptied: true });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Could not remove the recycle bin's empty folders"), "stderr");
  });

  it("turning discovery off fails when the service keeps running, and warns about a rule it could not withdraw", async () => {
    const files = { access: async (target) => { if (!target.endsWith("/wsdd.service")) throw new Error("ENOENT"); }, readFile: async () => conf };
    const running = vi.fn(async (binary, args) => (args[0] === "is-active" ? { ok: true, stdout: "active\n", stderr: "" } : args[0] === "disable" ? { ok: false, stdout: "", stderr: "Access denied" } : { ok: true, stdout: "", stderr: "" }));
    await expect(sambaDiscoverySet({ enabled: false }, { run: running, files })).rejects.toThrow("Could not stop wsdd, so Windows still lists this server");
    const ruleStays = vi.fn(async (binary, args) => (args[0] === "is-active" ? { ok: false, stdout: "inactive\n", stderr: "" } : binary.endsWith("ufw") ? { ok: false, stdout: "", stderr: "ERROR: problem running iptables" } : { ok: true, stdout: "", stderr: "" }));
    const off = await sambaDiscoverySet({ enabled: false }, { run: ruleStays, files });
    expect(off).toMatchObject({ enabled: false, running: false });
    expect(off.warnings).toEqual([expect.stringContaining("3702/udp could not be removed"), expect.stringContaining("5357/tcp could not be removed")]);
  });
});
