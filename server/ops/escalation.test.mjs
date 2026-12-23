import { describe, expect, it } from "vitest";
import { createRegistry, validateParameters } from "./registry.mjs";
import { operationModules, registry } from "./index.mjs";
import { dataMoveRisk, adminAccountRisk, escalationRiskHooks, higherOf, homepageHostRisk, loginHomesFrom, packetFilterUnit, reachesBackupDestination, serveWithdrawRisk } from "./escalation.mjs";
import { loadCatalog } from "../catalog/index.mjs";
import { onLinux } from "../../test/platform.mjs";
import { servesHome } from "../tasks/served-folder.mjs";
import { readFile } from "node:fs/promises";

/** The tier a job is staged at, as the jobs service works it out. */
const withHooks = createRegistry(operationModules).useRiskHooks(escalationRiskHooks);
const tier = (id, parameters) => withHooks.effectiveRisk(id, parameters);

describe("a medium operation is high for what it acts on", () => {
  it("names only registered medium operations, so a hook can never lower a tier", () => {
    for (const id of Object.keys(escalationRiskHooks)) expect(registry.get(id)?.risk, id).toBe("medium");
  });

  it("raises a share or export of a login account's home, and leaves the data drives alone", async () => {
    expect(await tier("samba.apply", { shares: [{ name: "Media", path: "/mnt/media" }, { name: "Admin", path: "/home/admin" }] })).toBe("high");
    expect(await tier("samba.apply", { shares: [{ name: "Home", path: "/home" }] })).toBe("high");
    expect(await tier("samba.apply", { shares: [{ name: "Media", path: "/mnt/media" }, { name: "Srv", path: "/srv/homework" }] })).toBe("medium");
    expect(await tier("samba.apply", { shares: [] })).toBe("medium");
    expect(await tier("nfs.apply", { exports: [{ path: "/home/admin/photos" }] })).toBe("high");
    expect(await tier("nfs.apply", { exports: [{ path: "/srv/media" }] })).toBe("medium");
  });

  it("raises a new account that comes with SSH keys, as importing them is", async () => {
    expect(await tier("users.add", { username: "sam", githubUser: "sam" })).toBe("high");
    expect(await tier("users.add", { username: "sam", githubUser: null })).toBe("medium");
    expect(await tier("users.add", { username: "sam" })).toBe("medium");
    expect(registry.get("users.keys.import").risk).toBe("high");
  });

  // M90: locking or unlocking an administrator is changing who administers, as users.sudo.set (high) is.
  it("raises locking or unlocking an administrator, and leaves other people's accounts one approval", async () => {
    const etc = {
      "/etc/passwd": "alex:x:1000:1000::/home/alex:/bin/bash\nsam:x:1001:1001::/home/sam:/bin/bash\npat:x:1002:1002::/home/pat:/bin/bash\nal:x:1003:1003::/home/al:/bin/bash\n",
      "/etc/group": "adm:x:4:syslog\nsudo:x:27:alex,sam\nusers:x:100:pat\n",
      "/etc/sudoers": "root ALL=(ALL:ALL) ALL\n%sudo ALL=(ALL:ALL) ALL\n@includedir /etc/sudoers.d\n",
    };
    const sources = (files, folder = []) => ({ read: async (file) => (file in files ? files[file] : Promise.reject(new Error("EACCES"))), list: async () => folder });
    const hook = adminAccountRisk(sources(etc));
    expect(await hook({ username: "alex" })).toBe("high");
    expect(await hook({ username: "sam" })).toBe("high");
    expect(await hook({ username: "pat" })).toBeNull();
    expect(await hook({ username: "al" })).toBeNull();
    // M90 review: docker, lxd, libvirt, wheel and admin are root in all but name, and so is a sudoers grant.
    for (const name of ["docker", "lxd", "libvirt", "wheel", "admin"]) {
      expect(await adminAccountRisk(sources({ ...etc, "/etc/group": `${etc["/etc/group"]}${name}:x:900:pat\n` }))({ username: "pat" }), name).toBe("high");
    }
    expect(await adminAccountRisk(sources({ ...etc, "/etc/group": `${etc["/etc/group"]}pat:x:1002:\n` }))({ username: "pat" })).toBeNull();
    expect(await adminAccountRisk(sources({ ...etc, "/etc/group": "docker:x:1002:\n" }))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(sources({ ...etc, "/etc/sudoers.d/pat": "pat ALL=(ALL) /usr/bin/systemctl\n" }, ["pat"]))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(sources({ ...etc, "/etc/sudoers.d/ops": "%users ALL=(ALL) NOPASSWD: ALL\n" }, ["ops"]))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(sources({ ...etc, "/etc/sudoers.d/sam": "sam ALL=(ALL) ALL\n" }, ["sam"]))({ username: "pat" })).toBeNull();
    // What cannot be read or understood counts as an administrator.
    for (const missing of ["/etc/group", "/etc/passwd", "/etc/sudoers"]) {
      expect(await adminAccountRisk(sources(Object.fromEntries(Object.entries(etc).filter(([file]) => file !== missing))))({ username: "pat" }), missing).toBe("high");
    }
    expect(await adminAccountRisk({ read: sources(etc).read, list: async () => { throw new Error("EACCES"); } })({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(sources(etc, ["unread"]))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(sources({ ...etc, "/etc/sudoers": `User_Alias OPS = pat\n${etc["/etc/sudoers"]}` }))({ username: "pat" })).toBe("high");
    // As the web service sees it on Ubuntu: sudoers is root's alone. The root helper's users.inspect,
    // which reads sudoers and sudoers.d in full, decides then (M94); an admin named only in
    // sudoers.d was medium when the groups alone decided (M90).
    const denied = (files, inspect) => ({ read: async (file) => (file === "/etc/sudoers" ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })) : files[file]), list: async () => [], inspect });
    const inspected = (users) => async () => ({ users });
    expect(await adminAccountRisk(denied(etc, inspected([{ name: "pat", rootEquivalent: false }])))({ username: "pat" })).toBeNull();
    expect(await adminAccountRisk(denied(etc, inspected([{ name: "pat", rootEquivalent: true }])))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(denied(etc, inspected([{ name: "alex", rootEquivalent: false }])))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(denied(etc, async () => { throw new Error("helper_unavailable"); }))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(denied(etc))({ username: "pat" })).toBe("high");
    expect(await adminAccountRisk(denied(etc, inspected([{ name: "alex", rootEquivalent: false }])))({ username: "alex" })).toBe("high");
    for (const name of ["docker", "boxpilot", "disk"]) {
      expect(await adminAccountRisk(denied({ ...etc, "/etc/group": `${etc["/etc/group"]}${name}:x:900:pat\n` }, inspected([{ name: "pat", rootEquivalent: false }])))({ username: "pat" }), name).toBe("high");
    }
    for (const id of ["users.lock", "users.unlock"]) expect(id in escalationRiskHooks, id).toBe(true);
    expect(registry.get("users.remove").risk).toBe("high");
  });

  it("raises removing what keeps SSH, Tailscale and the firewall up, however apt is told", async () => {
    for (const packages of [["openssh-server"], ["htop", "ufw"], ["tailscale"], ["openssh-server-"], ["sudo:amd64"], ["docker-ce"]]) {
      expect(await tier("apt.remove", { packages }), packages.join(" ")).toBe("high");
    }
    expect(await tier("apt.remove", { packages: ["htop", "ncdu"] })).toBe("medium");
    // Installing passes --no-remove (tasks/apt.mjs): "ufw-" or a Conflicts is refused by apt itself,
    // so installing ufw or fail2ban from the Firewall page stays an operator's.
    expect(await tier("apt.install", { packages: ["ufw"] })).toBe("medium");
  });

  it("raises any action on a unit that loads or flushes the packet filter", async () => {
    for (const unit of ["nftables.service", "netfilter-persistent.service", "iptables.service", "ip6tables-restore.service"]) {
      expect(packetFilterUnit.test(unit), unit).toBe(true);
      expect(await tier("service.action", { unit, action: "start" }), unit).toBe("high");
    }
    expect(await tier("service.action", { unit: "nginx.service", action: "restart" })).toBe("medium");
  });

  it("raises mounting anything at the backup destination, which is choosing where backups leave the box", async () => {
    expect(await tier("share.mount", { kind: "smb", host: "nas.lan", share: "backups", name: "boxpilot-backup" })).toBe("high");
    expect(await tier("share.mount", { kind: "smb", host: "nas.lan", share: "media", name: "media" })).toBe("medium");
    expect(await tier("storage.mount", { uuid: "1234-ABCD", name: "boxpilot-backup" })).toBe("high");
    expect(await tier("storage.mount", { uuid: "1234-ABCD", name: "media" })).toBe("medium");
  });
});

describe("BoxPilot's root tasks are not service.action's to control", () => {
  it("refuses a boxpilot-run@ unit whatever the action, and still controls the web and agents services", () => {
    expect(registry.validate("service.action", { unit: "boxpilot-run@0f8f1c2e-1111-4222-8333-444455556666.service", action: "restart" })).toContain("root tasks");
    expect(registry.validate("service.action", { unit: "boxpilot-run@x.service", action: "stop" })).toContain("root tasks");
    expect(registry.validate("service.action", { unit: "boxpilot-agents.service", action: "restart" })).toBeNull();
    expect(registry.validate("service.action", { unit: "boxpilot.service", action: "restart" })).toBeNull();
  });

  it("raises the Cloudflare tunnel: installing it, and giving it a new token", async () => {
    expect(await readFile("catalog/cloudflared.yaml", "utf8")).toMatch(/^risk: high$/m);
    expect(await tier("app.reconfigure", { id: "cloudflared", values: { env: { TUNNEL_TOKEN: "eyJ..." } } })).toBe("high");
    expect(await tier("app.reconfigure", { id: "cloudflared", values: { ports: {} } })).toBe("medium");
    expect(await tier("app.reconfigure", { id: "jellyfin", values: { env: { TUNNEL_TOKEN: "x" } } })).toBe("medium");
  });

  // M72 review: the host's network after install is what installing on it is (Pi-hole: high).
  it("raises moving an app onto the host's network", async () => {
    expect(await tier("app.reconfigure", { id: "pi-hole", values: { networkMode: "host" } })).toBe("high");
    expect(await tier("app.reconfigure", { id: "pi-hole", values: { networkMode: "bridge" } })).toBe("medium");
  });

  it("raises a backup that would prune below what housekeeping always keeps", async () => {
    expect(await tier("app.backup", { id: "vaultwarden", keep: 1 })).toBe("high");
    expect(await tier("app.backup", { id: "vaultwarden", keep: 2 })).toBe("high");
    expect(await tier("app.backup", { id: "vaultwarden", keep: 3 })).toBe("medium");
    expect(await tier("app.backup", { id: "vaultwarden" })).toBe("medium");
    expect(await tier("app.backup.many", { ids: ["vaultwarden", "immich"], keep: 1 })).toBe("high");
    expect(await tier("app.backup.many", { ids: ["vaultwarden", "immich"] })).toBe("medium");
  });

  it("raises withdrawing the tailnet address BoxPilot itself is served at", async () => {
    const hooks = createRegistry(operationModules).useRiskHooks({ "app.serve.withdraw": serveWithdrawRisk(async () => ["https://box.tail1234.ts.net", "https://box.tail1234.ts.net:8443"]) });
    expect(await hooks.effectiveRisk("app.serve.withdraw", { port: 443 })).toBe("high");
    expect(await hooks.effectiveRisk("app.serve.withdraw", { port: 8443 })).toBe("high");
    expect(await hooks.effectiveRisk("app.serve.withdraw", { port: 8084 })).toBe("medium");
    const unreadable = createRegistry(operationModules).useRiskHooks({ "app.serve.withdraw": serveWithdrawRisk(async () => { throw new Error("tailscale is not running"); }) });
    expect(await unreadable.effectiveRisk("app.serve.withdraw", { port: 443 })).toBe("medium");
  });

  it("raises a data folder chosen outside /mnt, /media and /srv, on install and on a settings change", async () => {
    for (const folder of ["/var/spool/cron", "/home/admin", "/home/admin/Photos", "/opt/data", "/mnt", "/srvx/media", "/tmp"]) {
      expect(await tier("app.install", { id: "filebrowser", values: { volumes: { data: folder } } }), folder).toBe("high");
      expect(await tier("app.reconfigure", { id: "filebrowser", values: { volumes: { data: folder } } }), folder).toBe("high");
    }
    for (const folder of ["/mnt/media", "/media/usb/photos", "/srv/files/", "/srv/a/b"]) {
      expect(await tier("app.install", { id: "filebrowser", values: { volumes: { data: folder } } }), folder).toBe("medium");
    }
    // No folder chosen: the manifest's own default, which the catalog wrote.
    expect(await tier("app.install", { id: "filebrowser", values: {} })).toBe("medium");
    expect(await tier("app.reconfigure", { id: "filebrowser", values: { ports: { web: 8080 } } })).toBe("medium");
  });

  it("raises a data folder that holds the backups or sits inside them, which /mnt is the way to", async () => {
    for (const folder of ["/mnt/boxpilot", "/mnt/boxpilot/backup", "/mnt/boxpilot/backup/apps/vaultwarden", "/mnt/boxpilot-backup", "/mnt/boxpilot-backup/apps", "/mnt/", "/"]) {
      expect(reachesBackupDestination(folder), folder).toBe(true);
      expect(await tier("app.install", { id: "filebrowser", values: { volumes: { data: folder } } }), folder).toBe("high");
      expect(await tier("app.reconfigure", { id: "filebrowser", values: { volumes: { data: folder } } }), folder).toBe("high");
    }
    for (const folder of ["/mnt/media", "/mnt/boxpilot2", "/mnt/boxpilot-backups", "/srv/files", "/media/usb"]) expect(reachesBackupDestination(folder), folder).toBe(false);
    expect(reachesBackupDestination(undefined)).toBe(false);
  });

  it("holds every catalog app that is handed the Docker socket to write to, or a writable folder holding the backups, to the owner", async () => {
    const { manifests } = await loadCatalog();
    const reaching = manifests.filter((manifest) => (manifest.volumes ?? []).some((volume) => typeof volume.hostPath === "string" && !volume.readOnly
      && (/docker\.sock$/.test(volume.hostPath) || reachesBackupDestination(volume.hostPath))));
    expect(reaching.map((manifest) => manifest.id).sort()).toEqual(["backrest", "dockge", "duplicati", "filebrowser", "kopia", "portainer"]);
    for (const manifest of reaching) expect(manifest.risk, manifest.id).toBe("high");
  });

  it("raises Homepage's links pointed at another machine, and leaves this server's own names one click", async () => {
    const hooks = createRegistry(operationModules).useRiskHooks({ "homepage.sync": homepageHostRisk(async () => ["https://box.tail1234.ts.net", "https://box.tail1234.ts.net:8443"]) });
    for (const host of ["evil.example", "192.0.2.7", "box.tail9999.ts.net"]) expect(await hooks.effectiveRisk("homepage.sync", { host }), host).toBe("high");
    for (const host of ["box.tail1234.ts.net", "BOX.tail1234.ts.net.", "127.0.0.1", "localhost"]) expect(await hooks.effectiveRisk("homepage.sync", { host }), host).toBe("low");
    expect(await hooks.effectiveRisk("homepage.sync", {})).toBe("low");   // no host: the server works out its own
    const unreadable = createRegistry(operationModules).useRiskHooks({ "homepage.sync": homepageHostRisk(async () => { throw new Error("tailscale is not running"); }) });
    expect(await unreadable.effectiveRisk("homepage.sync", { host: "evil.example" })).toBe("high");
  });

  it("raises moving an app's data when the folder is a home or the backups, which only its settings say", async () => {
    const held = { data: "/mnt/media/app", home: "/home/alex", backups: "/mnt/boxpilot/backup", system: "/var/lib/other" };
    const move = dataMoveRisk(async () => ({ applications: [{ id: "files", state: { values: { volumes: held } } }] }));
    const tier = (volume, id = "files") => move({ id, volume, drive: "media", folder: "copy" });
    expect(await tier("data")).toBeNull();
    expect(await tier("home")).toBe("high");
    expect(await tier("backups")).toBe("high");
    expect(await tier("system")).toBe("high");
    expect(await tier("default")).toBeNull();
    expect(await tier("data", "unknown")).toBe("high");
    expect(await dataMoveRisk(async () => { throw new Error("helper is away"); })({ id: "files", volume: "data" })).toBe("high");
    // The read index.mjs hands it takes no parameters: asked for one app, it was refused, and every move was high.
    expect(validateParameters(registry.get("app.inspect").parameters, {})).toBeNull();
    expect(validateParameters(registry.get("app.inspect").parameters, { id: "files" })).toContain("accepts no parameters");
  });

  it("stages an install at the higher of its manifest's tier and its folders'", async () => {
    const manifestTier = async (parameters) => (parameters.id === "pihole" ? "high" : "medium");
    const install = higherOf(escalationRiskHooks["app.install"], manifestTier);
    expect(await install({ id: "pihole", values: {} })).toBe("high");
    expect(await install({ id: "jellyfin", values: { volumes: { media: "/home/admin" } } })).toBe("high");
    expect(await install({ id: "jellyfin", values: { volumes: { media: "/mnt/media" } } })).toBe("medium");
    expect(await higherOf(async () => { throw new Error("catalog down"); }, async () => "medium")({})).toBe("medium");
  });

  it("reads which accounts can log in, and where their homes are, from /etc/passwd", () => {
    const passwd = [
      "root:x:0:0:root:/root:/bin/bash",
      "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
      "postgres:x:114:120:PostgreSQL administrator:/var/lib/postgresql:/bin/bash",
      "backup:x:34:34:backup:/var/backups:/usr/sbin/nologin",
      "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
      "sync:x:4:65534:sync:/bin:/bin/sync",
      "git:x:998:998::/srv/git/:/usr/bin/git-shell",
      "",
    ].join("\n");
    expect(loginHomesFrom(passwd)).toEqual(["/root", "/var/lib/postgresql", "/srv/git"]);
    // A share that holds a home serves it too.
    expect(servesHome(["/mnt/data"], ["/mnt/data/alice"])).toBe(true);
    expect(servesHome(["/mnt/media"], ["/mnt/data/alice"])).toBe(false);
    expect(servesHome(["/var/lib"], ["/var/lib/postgresql"])).toBe(true);
  });

  // Linux only: reads the host's own /etc/passwd, where root logs in with a shell at /root.
  // Reads the host's own /etc/passwd: root's home is /root on Linux and /var/root on macOS, so
  // elsewhere the lookup finds no login account at the path this asserts on.
  it.skipIf(!onLinux)("raises a share or export inside any login account's home, not only under /home", async () => {
    expect(await tier("samba.apply", { shares: [{ name: "Root", path: "/root/files" }] })).toBe("high");
    expect(await tier("nfs.apply", { exports: [{ path: "/root" }] })).toBe("high");
    expect(await tier("samba.apply", { shares: [{ name: "Media", path: "/mnt/media" }] })).toBe("medium");
  });

  it("raises local names pointed at another machine, routes offered to the tailnet, and a cleanup that erases history", async () => {
    expect(await tier("dns.names.apply", { address: "192.0.2.77" })).toBe("high");
    expect(await tier("dns.names.apply", { address: "127.0.0.1" })).toBe("medium");
    expect(await tier("tailscale.set", { exitNode: true })).toBe("high");
    expect(await tier("tailscale.set", { subnetRouter: true, routes: ["172.17.0.0/16"] })).toBe("high");
    // What the Network page sends: no routes, and the task advertises the LAN's own subnets.
    expect(await tier("tailscale.set", { exitNode: false, subnetRouter: true })).toBe("high");
    expect(await tier("tailscale.set", { exitNode: false, subnetRouter: false, routes: [] })).toBe("medium");
    expect(await tier("space.cleanup", { categories: ["journal"], journalMaxAgeDays: 1 })).toBe("high");
    expect(await tier("space.cleanup", { categories: ["journal"], journalMaxBytes: 64 * 1024 ** 2 })).toBe("high");
    expect(await tier("space.cleanup", { categories: ["job-logs"], jobLogRetentionDays: 1 })).toBe("high");
    expect(await tier("space.cleanup", { categories: ["journal", "job-logs"], journalMaxAgeDays: 30, jobLogRetentionDays: 14 })).toBe("medium");
    expect(await tier("space.cleanup", { categories: ["apt-cache"], journalMaxAgeDays: 1 })).toBe("medium");
  });

  it("raises emptying a share's recycle bin of anything recycled this week", async () => {
    expect(await tier("samba.recycle.empty", { share: "Media" })).toBe("high");
    expect(await tier("samba.recycle.empty", { share: "Media", olderThanDays: 0 })).toBe("high");
    expect(await tier("samba.recycle.empty", { share: "Media", olderThanDays: 30 })).toBe("medium");
    expect(registry.get("vm.snapshot.delete").minimumRole).toBe("owner");
  });
});
