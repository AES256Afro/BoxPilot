import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import YAML from "yaml";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { craftedTarGz } from "../test/crafted-tar.mjs";
import { onLinux, onWindows, testTar } from "../test/platform.mjs";
import { catalogImagePin, createAppHelper, isCatalogUpdate, keepsBackupData, logTail } from "./app-helper.mjs";
import { createCatalogService } from "./catalog/index.mjs";
import { fixedRun } from "./exec.mjs";
import { createMachineSnapshotHelper } from "./machine-snapshot-helper.mjs";
import { composeSha256 } from "./catalog/compose-review.mjs";

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

async function setup({ healthKind = "running", exitOnUp = false, failUp = false, crashLoop = false, networkGone_ = false, listDevices = undefined, chownDirectory = undefined, statPath = undefined, lstatPath = undefined, runCommand = undefined, vpnProfile = undefined, nvidiaReady = undefined, execTable = { vpn: "running", leaks: false, noCurl: false }, hostListeners = undefined, lanAddress = "192.168.1.10", dockerPs = [], machineSnapshotRoot = undefined, realpathOf = undefined, freeBytesOf = undefined, httpWait = undefined, soakMs = undefined, identity = undefined } = {}) {
  const catalogDirectory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")); directories.push(catalogDirectory);
  const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-approot-")); directories.push(catalogRoot);
  await writeFile(path.join(catalogDirectory, "demo.yaml"), `schemaVersion: 2\nid: demo\nname: Demo\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\nports:\n  - id: web\n    container: 80\n    host: 8080\nvolumes:\n  - id: data\n    container: /data\n    path: data\n  - id: docker\n    container: /var/run/docker.sock\n    hostPath: /var/run/docker.sock\nenv:\n  - name: ADMIN_PASSWORD\n    type: password\n    generate: true\n  - name: TZ\n    default: Etc/UTC\nhealth:\n  kind: ${healthKind}\n  stableSeconds: 4\n  timeoutSeconds: 30\n`);
  const containers = new Map();
  const calls = [];
  const networkGone = { value: networkGone_ };
  const runDocker = vi.fn(async (_binary, args) => {
    calls.push(args.join(" "));
    if (args[0] === "version") return { ok: true, stdout: "28.0.0", stderr: "" };
    if (args[0] === "inspect") {
      // Like the real CLI: any number of names, one line each, found ones printed even when
      // others are missing. The name is included only when the format asks for it.
      const wantsName = String(args[2] ?? "").includes('"name"');
      const lines = [];
      for (const name of args.slice(3)) {
        const container = containers.get(name);
        if (!container) continue;
        // A crash loop as Docker reports it: Running stays true through restart backoff while the
        // status reads "restarting" and RestartCount climbs.
        if (crashLoop && container.running) { container.status = "restarting"; container.restarts += 1; }
        lines.push(JSON.stringify(wantsName ? { name: `/${name}`, ...container } : container));
      }
      if (!lines.length) return { ok: false, stdout: "", stderr: "No such object" };
      return { ok: true, stdout: lines.join("\n"), stderr: "" };
    }
    if (args[0] === "logs") return { ok: true, stdout: "line1\nAuthorization: Bearer b3ar3rT0k3n\nCookie: theme=dark; sid=c00k13\npassword=hunter2", stderr: "" };
    // `docker top <name> -eo pid`: the host PIDs of the container's processes, under a PID header.
    // Like the real CLI, a container that is stopped or sits in restart backoff has none to list.
    if (args[0] === "top") {
      const container = containers.get(args[1]);
      if (!container?.running) return { ok: false, stdout: "", stderr: `Error response from daemon: container ${args[1]} is not running` };
      if (container.status === "restarting") return { ok: false, stdout: "", stderr: `Error response from daemon: Container ${args[1]} is restarting, wait until the container is running` };
      return { ok: true, stdout: ["    PID", ...(container.pids ?? [7001, 7002]).map(String)].join("\n"), stderr: "" };
    }
    // `docker ps --format '{{json .}}'`, as the port check reads it: who publishes what.
    if (args[0] === "ps") return { ok: true, stdout: dockerPs.map((row) => JSON.stringify(row)).join("\n"), stderr: "" };
    if (args[0] === "exec") {
      // The kill-switch drill speaks to gluetun's control endpoint and probes the internet from
      // inside the app's namespace; the table scripts both, keyed by URL substring.
      const url = args[args.length - 1];
      const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
      const body = args.includes("-d") ? args[args.indexOf("-d") + 1] : null;
      if (url === "--version") return { ok: !execTable.noCurl, stdout: "curl 8", stderr: execTable.noCurl ? "no such file" : "" };
      if (url.includes("/v1/vpn/status") && method === "PUT") { execTable.vpn = JSON.parse(body).status; return { ok: true, stdout: JSON.stringify({ outcome: execTable.vpn }), stderr: "" }; }
      if (url.includes("/v1/vpn/status")) return { ok: true, stdout: JSON.stringify({ status: execTable.vpn }), stderr: "" };
      if (url.includes("/v1/publicip/ip")) return { ok: true, stdout: JSON.stringify(execTable.vpn === "running" ? { public_ip: "203.0.113.27", country: "Netherlands" } : {}), stderr: "" };
      if (url.includes("1.1.1.1")) return execTable.leaks || execTable.vpn === "running" ? { ok: true, stdout: "204", stderr: "" } : { ok: false, stdout: "000", stderr: "curl: (28) timed out" };
      return { ok: false, stdout: "", stderr: `unexpected exec ${url}` };
    }
    if (args[0] === "compose" && args[1] === "ls") {
      return { ok: true, stdout: JSON.stringify([
        { Name: "bp-jellyfin", Status: "running(1)", ConfigFiles: "/var/lib/boxpilot-managed/catalog/jellyfin/compose.yaml" },
        { Name: "boxpilot", Status: "running(2)", ConfigFiles: "/opt/boxpilot/docker-compose.yml" },
        { Name: "old-wordpress", Status: "exited(2)", ConfigFiles: "/opt/wordpress/docker-compose.yml" },
        { Name: "handmade", Status: "running(3)", ConfigFiles: "/home/user/stack/compose.yaml,/home/user/stack/compose.override.yaml" },
      ]), stderr: "" };
    }
    if (args[0] === "compose") {
      const name = args[args.indexOf("--project-name") + 1];
      const verb = args.find((arg, index) => index > 0 && ["up", "down", "pull", "start", "stop", "restart"].includes(arg));
      if (verb === "up") {
        if (args.includes("--force-recreate")) networkGone.value = false;
        if (failUp) return { ok: false, stdout: "", stderr: "Error response from daemon: port is already allocated" };
        // Docker's HostConfig.NetworkMode, from the compose file being brought up.
        const networkMode = /network_mode: host/.test(await readFile(args[args.indexOf("--file") + 1], "utf8").catch(() => "")) ? "host" : `${name}_default`;
        if (args.includes("--no-start")) { containers.set(name, { running: false, status: "created", health: "none", restarts: 0, image: "sha256:new", startedAt: "0001-01-01T00:00:00Z", exitCode: 0, networkMode }); return { ok: true, stdout: "", stderr: "" }; }
        containers.set(name, exitOnUp ? { running: false, status: "exited", health: "none", restarts: 0, image: "sha256:new", startedAt: "x", exitCode: 1, networkMode } : { running: true, status: "running", health: healthKind === "healthcheck" ? "healthy" : "none", restarts: 0, image: "sha256:new", startedAt: "x", exitCode: 0, networkMode });
      }
      if (verb === "down") containers.delete(name);
      if (verb === "stop") { const c = containers.get(name); if (c) Object.assign(c, { running: false, status: "exited" }); }
      // Docker's own message when the network a stopped container was created on has been pruned.
      if (verb === "start" && networkGone.value) return { ok: false, stdout: "", stderr: "Error response from daemon: failed to set up container networking: network 9c881bc331af929502fadc16d50ecf14b935a8b161ccf213589cfca7d7651dec not found" };
      if (verb === "start" || verb === "restart") { const c = containers.get(name); if (c) Object.assign(c, { running: true, status: "running" }); }
      return { ok: true, stdout: "", stderr: "" };
    }
    return { ok: false, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  });
  let nowMs = Date.parse("2026-08-19T12:00:00.000Z");
  const clock = () => new Date(nowMs);
  const wait = vi.fn(async (ms) => { nowMs += ms; });
  const catalog = createCatalogService({ directory: catalogDirectory, ttlMs: 0 });
  const backupRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-appbk-")); directories.push(backupRoot);
  // Machine snapshots a backup's pruning must not take the archives of: none, unless a test makes some.
  const snapshots = machineSnapshotRoot ?? path.join(catalogDirectory, "no-machine-snapshots");
  const apps = createAppHelper({ catalogRoot, backupRoot, machineSnapshotRoot: snapshots, runDocker, catalog, wait, clock, scanCommand: async (folder) => ({ binary: "du", args: ["-sbx", folder], priority: "fixture" }), lanAddress, ...(hostListeners ? { hostListeners } : {}), ...(listDevices ? { listDevices } : {}), ...(chownDirectory ? { chownDirectory } : {}), ...(statPath ? { statPath } : {}), ...(lstatPath ? { lstatPath } : {}), ...(realpathOf ? { realpathOf } : {}), ...(freeBytesOf ? { freeBytesOf } : {}), ...(runCommand ? { runCommand } : {}), ...(vpnProfile ? { vpnProfile } : {}), ...(nvidiaReady ? { nvidiaReady } : {}), ...(httpWait ? { httpWait } : {}), ...(soakMs ? { soakMs } : {}), ...(identity ? { identity } : {}) });
  const advance = (ms) => { nowMs += ms; };
  return { apps, calls, containers, catalogRoot, catalogDirectory, backupRoot, advance, runDocker };
}

describe("generic app deployer", () => {
  it("keeps manual inline credentials and undeclared environment values out of the public configuration", async () => {
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const compose = "services:\n  demo:\n    image: nginx:1.27\n    environment:\n      UNUSUAL_VALUE: inline-private-value\n";
    await writeFile(path.join(catalogRoot, "demo", "compose.yaml"), compose);
    await writeFile(path.join(catalogRoot, "demo", ".env"), "LEGACY_KEY='undeclared-private-value'\nADMIN_PASSWORD='known-private-value'\nTZ='Etc/UTC'\n");
    const visible = await apps.config({ id: "demo" });
    expect(visible).toMatchObject({ compose: null, composeProtected: true });
    expect(JSON.stringify(visible)).not.toContain("private-value");
    expect(visible.env).toContainEqual({ name: "TZ", value: "Etc/UTC", secret: false });
    expect(visible.env).toContainEqual({ name: "LEGACY_KEY", value: "••••••••", secret: true });
    expect((await apps.readComposeConfig({ id: "demo" })).compose).toBe(compose);
    expect(await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8")).toBe(compose);
  });

  // Linux only: creates file symlinks, which need a privilege on Windows.
  it.skipIf(onWindows)("bounds configuration reads and refuses symlink files", async () => {
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const file = path.join(catalogRoot, "demo", "compose.yaml");
    await writeFile(file, "x".repeat(64 * 1024 + 1));
    await expect(apps.readComposeConfig({ id: "demo" })).rejects.toThrow("64 KiB");
    await rm(file); await symlink(path.join(catalogRoot, "demo", ".env"), file);
    await expect(apps.readComposeConfig({ id: "demo" })).rejects.toMatchObject({ code: "ELOOP" });
    const envFile = path.join(catalogRoot, "demo", ".env"); await rm(envFile); await symlink(path.join(catalogRoot, "demo", "boxpilot.json"), envFile);
    await expect(apps.config({ id: "demo" })).rejects.toMatchObject({ code: "ELOOP" });
  });

  it("lists installed ids from the directory set without Docker calls or restore leftovers", async () => {
    const { apps, catalogRoot, calls } = await setup();
    expect(await apps.installedIds()).toEqual([]);
    await apps.install({ id: "demo", values: { setup: [] } });
    await mkdir(path.join(catalogRoot, "demo.replaced"));
    await mkdir(path.join(catalogRoot, "unconfigured"));
    calls.length = 0;
    expect(await apps.installedIds()).toEqual(["demo"]);
    expect(calls).toEqual([]);
    await apps.uninstall({ id: "demo" });
    expect(await apps.installedIds()).toEqual([]);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("resolves device globs against the host when writing the project, and refuses when nothing matches", async () => {
    const manifestYaml = "schemaVersion: 2\nid: smart\nname: Smart\ncategory: Disks\ndescription: d\nimage:\n  reference: x/smart:1\ndevices:\n  - /dev/sd?\n  - /dev/nvme?\nhealth:\n  kind: running\n  stableSeconds: 4\n  timeoutSeconds: 30\n";
    const bare = await setup({ listDevices: async () => ["tty", "zero"] });
    await writeFile(path.join(bare.catalogDirectory, "smart.yaml"), manifestYaml);
    await expect(bare.apps.install({ id: "smart" })).rejects.toThrow("needs a device matching /dev/sd?, /dev/nvme?");
    // The refusal comes after the app's folder was made: it is taken away again, or every later
    // failed install would find a folder, take it for an existing project and leave its own mess.
    await expect(stat(path.join(bare.catalogRoot, "smart"))).rejects.toMatchObject({ code: "ENOENT" });
    // The web process can hand over the devices it resolved; only paths matching the manifest survive.
    await expect(bare.apps.install({ id: "smart", devices: ["/dev/sdb", "/dev/null"] })).resolves.toMatchObject({ installed: true });
    await expect(bare.apps.reconfigure({ id: "smart", devices: ["/dev/null"] })).rejects.toThrow("needs a device matching");

    const host = await setup({ listDevices: async () => ["nvme0", "nvme0n1", "sda", "sda1"] });
    await writeFile(path.join(host.catalogDirectory, "smart.yaml"), manifestYaml);
    await expect(host.apps.install({ id: "smart" })).resolves.toMatchObject({ installed: true });
    const compose = await readFile(path.join(host.catalogRoot, "smart", "compose.yaml"), "utf8");
    expect(compose).toContain("/dev/sda:/dev/sda");
    expect(compose).toContain("/dev/nvme0:/dev/nvme0");
    expect(compose).not.toContain("nvme0n1");
    expect(compose).not.toContain("sda1");
  });

  it("installs without an optional device, and passes it through when the server has one", async () => {
    // A GPU render node speeds an app up; it is not what the app is for. Tdarr declares one as
    // optional, so a server with no /dev/dri/renderD* still installs it and transcodes on the CPU.
    const manifest = "schemaVersion: 2\nid: gpu\nname: Gpu\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\noptionalDevices:\n  - /dev/dri/renderD*\nvolumes:\n  - id: data\n    container: /data\n    path: data\n";
    const without = await setup({ listDevices: async () => ["card0"] });
    await writeFile(path.join(without.catalogDirectory, "gpu.yaml"), manifest);
    await expect(without.apps.install({ id: "gpu" })).resolves.toMatchObject({ id: "gpu" });
    expect(await readFile(path.join(without.catalogRoot, "gpu", "compose.yaml"), "utf8")).not.toContain("devices");

    const withGpu = await setup({ listDevices: async () => ["card0", "renderD128"] });
    await writeFile(path.join(withGpu.catalogDirectory, "gpu.yaml"), manifest);
    await withGpu.apps.install({ id: "gpu" });
    expect(await readFile(path.join(withGpu.catalogRoot, "gpu", "compose.yaml"), "utf8")).toContain("/dev/dri/renderD128:/dev/dri/renderD128");
  });

  it("gives a GPU-capable app the NVIDIA GPU only when Docker can provide it", async () => {
    // Docker refuses to start a service reserving a driver it lacks, so a server without the NVIDIA
    // runtime must get a plain CPU compose file, never a reservation that breaks the install.
    const manifest = `schemaVersion: 2
id: llm
name: Llm
category: AI
description: d
gpu: optional
image:
  reference: nginx:1.27
sidecars:
  - id: runner
    image: nginx:1.27
    gpu: optional
`;
    const cpu = await setup({ nvidiaReady: async () => false });
    await writeFile(path.join(cpu.catalogDirectory, "llm.yaml"), manifest);
    await cpu.apps.install({ id: "llm" });
    expect(await readFile(path.join(cpu.catalogRoot, "llm", "compose.yaml"), "utf8")).not.toContain("nvidia");

    const gpu = await setup({ nvidiaReady: async () => true });
    await writeFile(path.join(gpu.catalogDirectory, "llm.yaml"), manifest);
    await gpu.apps.install({ id: "llm" });
    const compose = YAML.parse(await readFile(path.join(gpu.catalogRoot, "llm", "compose.yaml"), "utf8"));
    expect(compose.services.llm.deploy.resources.reservations.devices[0]).toMatchObject({ driver: "nvidia", capabilities: ["gpu"] });
    expect(compose.services.runner.deploy.resources.reservations.devices[0].driver).toBe("nvidia");
  });

  it("keeps the devices the web process resolved when the sign-in password changes", async () => {
    // The helper's own /dev is empty (PrivateDevices): a password change that re-resolved there
    // refused a Zigbee stick and silently dropped a GPU render node.
    const { apps, catalogDirectory, catalogRoot } = await setup({ listDevices: async () => ["null", "zero"] });
    await writeFile(path.join(catalogDirectory, "stick.yaml"), "schemaVersion: 2\nid: stick\nname: Stick\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\nports:\n  - id: web\n    container: 80\n    host: 8085\ndevices:\n  - /dev/ttyUSB?\noptionalDevices:\n  - /dev/dri/renderD*\nenv:\n  - name: ADMIN_PASSWORD\n    type: password\n    generate: true\nsignIn:\n  passwordEnv: ADMIN_PASSWORD\n");
    const devices = ["/dev/ttyUSB0", "/dev/dri/renderD128"];
    await apps.install({ id: "stick", devices });
    await expect(apps.setPassword({ id: "stick", password: "correct horse battery", devices })).resolves.toMatchObject({ changed: true });
    const compose = await readFile(path.join(catalogRoot, "stick", "compose.yaml"), "utf8");
    expect(compose).toContain("/dev/ttyUSB0:/dev/ttyUSB0");
    expect(compose).toContain("/dev/dri/renderD128:/dev/dri/renderD128");
  });

  it("changes the sign-in password and nothing else", async () => {
    // The generated password sat behind the elevated Secrets view and could only be changed by
    // finding the right variable in Settings. For Pi-hole that is also the only change that
    // sticks: the container sets the password from its environment on every start.
    const { apps, catalogDirectory, catalogRoot } = await setup();
    await writeFile(path.join(catalogDirectory, "hole.yaml"), "schemaVersion: 2\nid: hole\nname: Hole\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\nports:\n  - id: web\n    container: 80\n    host: 8084\nenv:\n  - name: ADMIN_PASSWORD\n    type: password\n    generate: true\n  - name: API_TOKEN\n    type: password\n    generate: true\n  - name: TZ\n    default: Etc/UTC\nsignIn:\n  path: /admin/\n  passwordEnv: ADMIN_PASSWORD\n");
    await apps.install({ id: "hole", values: { env: { TZ: "Europe/London" } } });
    const before = Object.fromEntries(((await readFile(path.join(catalogRoot, "hole", ".env"), "utf8")).match(/^[A-Z_]+=.*$/gm) ?? []).map((line) => line.split("=")));
    expect(before.ADMIN_PASSWORD.length).toBeGreaterThan(10);

    await expect(apps.setPassword({ id: "hole", password: "short" })).rejects.toThrow("8 to 128");
    await expect(apps.setPassword({ id: "hole", password: "correct horse battery" })).resolves.toMatchObject({ id: "hole", changed: true });
    const after = Object.fromEntries(((await readFile(path.join(catalogRoot, "hole", ".env"), "utf8")).match(/^[A-Z_]+=.*$/gm) ?? []).map((line) => line.split("=")));
    expect(after.ADMIN_PASSWORD).toBe('"correct horse battery"');
    expect(after.API_TOKEN).toBe(before.API_TOKEN); // the other secret survives
    expect(after.TZ).toBe(before.TZ); // and so does every ordinary setting
    // The sign-in link carries the page.
    const { applications } = await apps.inspect({});
    expect(applications.find((entry) => entry.id === "hole").urls).toEqual([{ id: "web", label: "web", host: 8084, exposure: "lan", path: "/admin/" }]);
  });

  // Linux only: host folders must be POSIX absolute paths.
  // Ownership of a created folder: a chown to the app's uid, which only Linux grants here.
  it.skipIf(!onLinux)("creates the folder layout a manifest promises inside a data volume, only where missing", async () => {
    // Sonarr's first act is to look for /data/tv; qBittorrent's is to write /data/torrents.
    // The manifest promises the layout, the install delivers it, and folders that already
    // exist stay exactly as the owner had them, ownership included.
    const chowned = [];
    const { apps, catalogDirectory } = await setup({ chownDirectory: async (target, uid, gid) => { chowned.push([target, uid, gid]); } });
    const mediaRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-media-")); directories.push(mediaRoot);
    await mkdir(path.join(mediaRoot, "torrents"));   // the owner already has this one
    await writeFile(path.join(catalogDirectory, "arr.yaml"), [
      "schemaVersion: 2", "id: arr", "name: Arr", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8989", "    host: 8989",
      "env:", "  - name: PUID", "    default: \"1000\"", "    fixed: true", "  - name: PGID", "    default: \"1000\"", "    fixed: true",
      "volumes:", "  - id: media", "    container: /data", "    hostPath: /srv/media", "    configurable: true", "    backup: false",
      "    subdirectories:", "      - torrents", "      - tv",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "arr", values: { volumes: { media: mediaRoot } } });
    // The layout is created through the RESOLVED base (macOS tmpdirs sit behind /var -> /private/var),
    // which is also what keeps a symlinked base from being written through before validation.
    const { realpath } = await import("node:fs/promises");
    const resolvedRoot = await realpath(mediaRoot);
    expect(await stat(path.join(resolvedRoot, "tv")).then((entry) => entry.isDirectory())).toBe(true);
    // Only the folder that was missing got created and handed over; the existing one was left alone.
    expect(chowned.filter(([target]) => target === path.join(resolvedRoot, "tv"))).toHaveLength(1);
    expect(chowned.filter(([target]) => target.endsWith("torrents"))).toHaveLength(0);
  });

  // Linux only: host folders must be POSIX absolute paths.
  it.skipIf(!onLinux)("hands an existing but root-owned data folder to the app so it can write", async () => {
    // The qBittorrent case: the download folder already exists but is root-owned (Docker or a default
    // made it), so the app running as PUID 1000 cannot write and every torrent errors. The deployer
    // should claim a root-owned read-write folder for the app; a folder owned by a real user is left.
    const chowned = [];
    const mediaRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-rootmedia-")); directories.push(mediaRoot);
    const { apps, catalogDirectory } = await setup({
      chownDirectory: async (target, uid, gid) => { chowned.push([target, uid, gid]); },
      lstatPath: async (target) => (target === mediaRoot ? { uid: 0, isSymbolicLink: () => false, isDirectory: () => true } : lstat(target)),
    });
    await writeFile(path.join(catalogDirectory, "arr.yaml"), [
      "schemaVersion: 2", "id: arr", "name: Arr", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8989", "    host: 8989",
      "env:", "  - name: PUID", "    default: \"1000\"", "    fixed: true", "  - name: PGID", "    default: \"1000\"", "    fixed: true",
      "volumes:", "  - id: media", "    container: /data", "    hostPath: /srv/media", "    configurable: true", "    backup: false",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "arr", values: { volumes: { media: mediaRoot } } });
    expect(chowned.some(([target, uid, gid]) => target === mediaRoot && uid === 1000 && gid === 1000)).toBe(true);
  });

  // Linux only: host folders must be POSIX absolute paths, and /usr must be the protected /usr.
  it.skipIf(onWindows)("never chowns through a symlink that resolves into a protected location", async () => {
    // The privilege-escalation guard: a compromised app (uid 1000) plants a symlink inside a folder
    // it owns, pointing at /etc, then a redeploy points a writable volume at that symlink. Root must
    // refuse before any chown, not chase the link and hand /etc to uid 1000.
    const chowned = [];
    const base = await mkdtemp(path.join(os.tmpdir(), "boxpilot-symtrap-")); directories.push(base);
    const trap = path.join(base, "pwn");
    // /usr is a real directory (not symlink-rewritten) and deny-listed on both Linux and macOS,
    // where /etc would realpath to the non-denied /private/etc. On the Linux target this is /etc.
    await symlink("/usr", trap);   // the planted symlink into a protected location
    const { apps, catalogDirectory } = await setup({ chownDirectory: async (target, uid, gid) => { chowned.push([target, uid, gid]); } });
    await writeFile(path.join(catalogDirectory, "arr.yaml"), [
      "schemaVersion: 2", "id: arr", "name: Arr", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8989", "    host: 8989",
      "env:", "  - name: PUID", "    default: \"1000\"", "    fixed: true", "  - name: PGID", "    default: \"1000\"", "    fixed: true",
      "volumes:", "  - id: media", "    container: /data", "    hostPath: /srv/media", "    configurable: true", "    backup: false",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await expect(apps.install({ id: "arr", values: { volumes: { media: trap } } })).rejects.toThrow("protected system location");
    expect(chowned.some(([target]) => target === trap || target === "/etc")).toBe(false);
  });

  it("streams the archive listing instead of buffering it, so a many-file backup is not misread as damaged", async () => {
    // The bug: `tar -tzf` prints one line per file, and an app with hundreds of thousands of files
    // (a mail store, a photo library) produced enough output to blow a fixed stdout buffer, so a
    // perfectly good backup verified as corrupt in the weekly rehearsal. The listing must stream.
    let listingOptions = null;
    let emitted = 0;
    const runCommand = vi.fn(async (_binary, args, options = {}) => {
      if (args[0] === "-tzf") {
        listingOptions = options;
        // A backup far larger than any fixed buffer would hold, delivered a line at a time.
        // streamRun always passes the stream name (server/exec.mjs), so the mock must too.
        for (let index = 0; index < 200_000; index += 1) { options.onLine?.(`data/file-${index}`, "stdout"); emitted += 1; }
        options.onLine?.("compose.yaml", "stdout");
        // tar writes warnings to stderr and still exits 0; a warning is not an archive member.
        options.onLine?.("tar: Ignoring unknown extended header keyword", "stderr");
        return { ok: true, stdout: "", stderr: "" };
      }
      if (args[0] === "-xzOf") return { ok: true, stdout: "services:\n  demo:\n    image: nginx\n", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    });
    const { apps, backupRoot } = await setup({ runCommand });
    await mkdir(path.join(backupRoot, "demo"), { recursive: true });
    const artifact = "20260101T000000Z.tar.gz";
    await writeFile(path.join(backupRoot, "demo", artifact), "pretend archive bytes");
    await writeFile(path.join(backupRoot, "demo", "20260101T000000Z.json"), JSON.stringify({ contents: ["compose.yaml", "data"] }));  // no checksum: skip the sha step

    const verdict = await apps.verifyAppBackup({ id: "demo", backup: artifact });
    expect(verdict).toMatchObject({ verified: true, members: 200_001 });   // the stderr warning is not counted
    // The proof of the fix: the listing was streamed line by line, and no fixed stdout cap was set.
    expect(typeof listingOptions.onLine).toBe("function");
    expect(listingOptions.maxBuffer).toBeUndefined();
    expect(emitted).toBe(200_000);
  });

  // R5B3-6: the file list buffered the whole `tar -tzvf` (a 64 MB cap) and kept the first 5000, so a
  // large backup failed with "maxBuffer exceeded", and the dialog's filter could never reach a file
  // past the first 5000. The listing streams, and filtering and lookup happen as it goes.
  it("streams a backup's file list, and filters and looks up past the first few thousand", async () => {
    let listingOptions = null;
    const runCommand = vi.fn(async (_binary, args, options = {}) => {
      if (args[0] === "-tzvf") {
        listingOptions = options;
        options.onLine?.("-rw------- root/root       612 2026-01-01 00:00 boxpilot.json", "stdout");
        options.onLine?.("drwxr-xr-x 1000/1000         0 2026-01-01 00:00 data/", "stdout");
        for (let index = 0; index < 300_000; index += 1) options.onLine?.(`-rw-r--r-- 1000/1000      ${index % 977} 2026-01-01 00:00 data/photos/IMG_${String(index).padStart(6, "0")}.jpg`, "stdout");
        options.onLine?.("tar: Removing leading `/' from member names", "stderr");
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });
    const { apps, backupRoot } = await setup({ runCommand });
    await mkdir(path.join(backupRoot, "demo"), { recursive: true });
    const backup = "20260101T000000Z.tar.gz";
    await writeFile(path.join(backupRoot, "demo", backup), "pretend archive bytes");

    const all = await apps.listAppBackupFiles({ id: "demo", backup });
    expect(typeof listingOptions.onLine).toBe("function");
    expect(listingOptions.maxBuffer).toBeUndefined();
    expect(all.files).toHaveLength(5000);
    expect(all).toMatchObject({ truncated: true, matched: 300_002 });
    // A name far past the first 5000, found by the filter on the server.
    const found = await apps.listAppBackupFiles({ id: "demo", backup, filter: "img_299998" });
    expect(found).toMatchObject({ truncated: false, matched: 1, files: [{ path: "data/photos/IMG_299998.jpg", type: "file", sizeBytes: 299_998 % 977 }] });
    // And one path looked up exactly, as a single-file restore does.
    const exact = await apps.listAppBackupFiles({ id: "demo", backup, path: "data/photos/IMG_250000.jpg" });
    expect(exact.files).toEqual([{ path: "data/photos/IMG_250000.jpg", type: "file", sizeBytes: 250_000 % 977 }]);
  });

  it("does not persist shared-VPN-profile connection values into per-app state (GET /catalog would leak them)", async () => {
    // The profile is owner-only, but its injected connection env used to land in boxpilot.json and be
    // served by /catalog to any role. With the profile on, those values are re-derived every deploy,
    // so they must not be stored; the toggle itself must stay stored so the app keeps using the profile.
    const profile = { provider: "protonvpn", type: "wireguard", wireguardPrivateKey: "PRIV==", wireguardAddresses: "10.2.0.2/32", openvpnUser: "acct-9931", openvpnPassword: "opw", countries: "Switzerland", portForwarding: "on" };
    const { apps, catalogRoot, catalogDirectory } = await setup({ vpnProfile: { read: async () => profile } });
    await writeFile(path.join(catalogDirectory, "vpnapp.yaml"), [
      "schemaVersion: 2", "id: vpnapp", "name: VpnApp", "category: T", "description: d", "networkVia: vpn", "usesVpnProfile: true",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8080", "    host: 8080",
      "env:",
      "  - name: USE_VPN_PROFILE", "    default: \"off\"",
      "  - name: WIREGUARD_ADDRESSES", "    default: \"\"", "    fromVpnProfile: true",
      "  - name: OPENVPN_USER", "    default: \"\"", "    fromVpnProfile: true",
      "  - name: WIREGUARD_PRIVATE_KEY", "    type: password", "    fromVpnProfile: true",
      "sidecars:", "  - id: vpn", "    image: qmcgaw/gluetun:v3",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "vpnapp", values: { env: { USE_VPN_PROFILE: "on" } } });
    const stored = JSON.parse(await readFile(path.join(catalogRoot, "vpnapp", "boxpilot.json"), "utf8"));
    expect(stored.values.env.USE_VPN_PROFILE).toBe("on");           // the toggle is remembered
    expect(stored.values.env).not.toHaveProperty("WIREGUARD_ADDRESSES"); // the profile's values are not
    expect(stored.values.env).not.toHaveProperty("OPENVPN_USER");
    expect(stored.values.env).not.toHaveProperty("WIREGUARD_PRIVATE_KEY"); // secret, filtered as before
  });

  // Linux only: host folders must be POSIX absolute paths.
  it.skipIf(!onLinux)("reports a data folder the installed app cannot write to, and clears once ownership is right", async () => {
    // The silent qBittorrent failure: every torrent errored at 0% because /data was root-owned.
    // The catalog listing should say so on the card instead of leaving the app to fail quietly.
    const mediaRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-ro-media-")); directories.push(mediaRoot);
    let ownerUid = 0;
    const { apps, catalogDirectory } = await setup({
      chownDirectory: async () => {},
      statPath: async (target) => (target === mediaRoot ? { uid: ownerUid, gid: ownerUid, mode: 0o40755, isDirectory: () => true } : stat(target)),
    });
    await writeFile(path.join(catalogDirectory, "arr.yaml"), [
      "schemaVersion: 2", "id: arr", "name: Arr", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8989", "    host: 8989",
      "env:", "  - name: PUID", "    default: \"1000\"", "    fixed: true", "  - name: PGID", "    default: \"1000\"", "    fixed: true",
      "volumes:", "  - id: media", "    container: /data", "    hostPath: /srv/media", "    configurable: true", "    backup: false",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "arr", values: { volumes: { media: mediaRoot } } });
    const before = (await apps.inspect({ id: "arr" })).applications[0];
    // With the owners as numbers, so Repair can tell root's folder (a redeploy hands it over) from somebody's own (M35).
    expect(before.folderProblems).toEqual([{ path: mediaRoot, volume: "media", reason: "owned by user root, while the app runs as user 1000", ownerUid: 0, appUid: 1000 }]);
    ownerUid = 1000;
    const after = (await apps.inspect({ id: "arr" })).applications[0];
    expect(after.folderProblems).toEqual([]);
  });

  it("a sidecar in a crash loop fails the health wait and shows on the card", async () => {
    // qBittorrent "ran" for an hour while its VPN container crash-looped: the deploy that broke
    // it passed the health check (which watched only the app container) and the card said
    // Running. A sidecar that exists and is restarting or exited is the app being broken.
    const { apps, catalogDirectory, containers } = await setup();
    await writeFile(path.join(catalogDirectory, "tun2.yaml"), [
      "schemaVersion: 2", "id: tun2", "name: Tun2", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8080", "    host: 8095",
      "env: []", "volumes: []",
      "sidecars:", "  - id: vpn", "    image: gluetun:3",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "tun2", values: {} });

    containers.set("bp-tun2-vpn", { running: true, status: "restarting", health: "none", restarts: 5, image: "sha256:vpn", startedAt: "x", exitCode: 1 });
    const { applications } = await apps.inspect({ id: "tun2" });
    expect(applications[0].sidecars).toEqual([{ id: "vpn", running: true, status: "restarting", restarts: 5 }]);
    await expect(apps.reconfigure({ id: "tun2", values: {} }, { checkpoint: false })).rejects.toThrow(/vpn container keeps restarting \(5 times\)/);

    containers.set("bp-tun2-vpn", { running: false, status: "exited", health: "none", restarts: 0, image: "sha256:vpn", startedAt: "x", exitCode: 1 });
    await expect(apps.reconfigure({ id: "tun2", values: {} }, { checkpoint: false })).rejects.toThrow(/vpn container exited/);

    containers.set("bp-tun2-vpn", { running: true, status: "running", health: "none", restarts: 0, image: "sha256:vpn", startedAt: "x", exitCode: 0 });
    await expect(apps.reconfigure({ id: "tun2", values: {} }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
  });

  it("the kill-switch drill holds, restores, and reports; a leak is named and still restored", async () => {
    const tunnelManifest = [
      "schemaVersion: 2", "id: qbt", "name: Qbt", "category: T", "description: d",
      "image:", "  reference: qbt:5", "networkVia: vpn",
      "ports:", "  - id: web", "    container: 8080", "    host: 8095",
      "env: []", "volumes: []",
      "sidecars:", "  - id: vpn", "    image: gluetun:3",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";

    const held = await setup();
    await writeFile(path.join((held).catalogDirectory, "qbt.yaml"), tunnelManifest);
    await held.apps.install({ id: "qbt", values: {} });
    const result = await held.apps.vpnKillSwitchDrill({ id: "qbt" });
    expect(result).toMatchObject({ held: true, leaked: false, restored: true, exitBefore: "203.0.113.27" });
    expect(result.verdict).toMatch(/kill switch held.*came back on its own/);

    const leaky = await setup({ execTable: { vpn: "running", leaks: true, noCurl: false } });
    await writeFile(path.join(leaky.catalogDirectory, "qbt.yaml"), tunnelManifest);
    await leaky.apps.install({ id: "qbt", values: {} });
    const bad = await leaky.apps.vpnKillSwitchDrill({ id: "qbt" });
    expect(bad).toMatchObject({ held: false, leaked: true, restored: true });
    expect(bad.verdict).toMatch(/LEAKED.*Do not rely on this tunnel/);

    const plain = await setup();
    await writeFile(path.join(plain.catalogDirectory, "plain.yaml"), tunnelManifest.replace("id: qbt", "id: plain").replace("networkVia: vpn\n", ""));
    await plain.apps.install({ id: "plain", values: {} });
    await expect(plain.apps.vpnKillSwitchDrill({ id: "plain" })).rejects.toThrow(/does not run through a VPN tunnel/);
  });

  // Linux only: POSIX file modes.
  it.skipIf(onWindows)("writes a manifest's config files into the project directory on install", async () => {
    const { apps, catalogDirectory, catalogRoot } = await setup();
    await writeFile(path.join(catalogDirectory, "conf.yaml"), [
      "schemaVersion: 2", "id: conf", "name: Conf", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "env:", "  - name: GREETING", "    default: hello",
      "files:", "  - path: app.conf", "    container: /etc/app/app.conf", "    content: |", "      say=${GREETING}",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "conf", values: {} });
    const written = await readFile(path.join(catalogRoot, "conf", "app.conf"), "utf8");
    expect(written.trim()).toBe("say=hello");                 // interpolated and written where compose mounts it
    // Non-secret config is world-readable, so a non-root container reads it on a first install
    // before its image (and uid) is even known.
    expect(((await stat(path.join(catalogRoot, "conf", "app.conf"))).mode & 0o777)).toBe(0o644);
    const compose = await readFile(path.join(catalogRoot, "conf", "compose.yaml"), "utf8");
    expect(compose).toContain("./app.conf:/etc/app/app.conf:ro");
  });

  it("installs a manifest whose sidecar mounts the host read-only, without crashing on the null path", async () => {
    const { apps, catalogDirectory, catalogRoot } = await setup();
    await writeFile(path.join(catalogDirectory, "mon.yaml"), [
      "schemaVersion: 2", "id: mon", "name: Mon", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 9090", "    host: 9090",
      "files:", "  - path: mon.yml", "    container: /etc/mon.yml", "    content: |", "      target: node:9100",
      "sidecars:", "  - id: node", "    image: nginx:1.27",
      "    volumes:", "      - id: rootfs", "        container: /host", "        hostPath: /",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await expect(apps.install({ id: "mon", values: {} })).resolves.toMatchObject({ installed: true });
    const compose = await readFile(path.join(catalogRoot, "mon", "compose.yaml"), "utf8");
    expect(compose).toContain("/:/host:ro");
    expect(compose).toContain("./mon.yml:/etc/mon.yml:ro");
  });

  it("starts, stops, and restarts a foreign compose stack by its own resolved files", async () => {
    const { apps, calls } = await setup();
    await apps.foreignProjectAction({ name: "handmade", action: "restart" });
    // The name is resolved against `compose ls`, and its own two compose files are passed by -f.
    const call = calls.find((c) => c.includes("--project-name handmade") && c.endsWith(" restart"));
    expect(call).toContain("--file /home/user/stack/compose.yaml --file /home/user/stack/compose.override.yaml");
    await expect(apps.foreignProjectAction({ name: "old-wordpress", action: "stop" })).resolves.toMatchObject({ action: "stop", done: true });
  });

  it("streams a foreign stack's compose output to the job's log", async () => {
    // The Docker runner streams to `onLine`; handed `progress`, it streamed nothing.
    const { apps, runDocker } = await setup();
    const progress = vi.fn();
    await apps.foreignProjectAction({ name: "handmade", action: "start" }, { progress });
    const [, , options] = runDocker.mock.calls.find(([, args]) => args.includes("handmade") && args.at(-1) === "start");
    expect(options.onLine).toBe(progress);
    expect(options).not.toHaveProperty("progress");
  });

  it("refuses to act on BoxPilot's own projects or an unknown name", async () => {
    const { apps } = await setup();
    // bp-* and boxpilot are managed from their cards, never as foreign stacks.
    await expect(apps.foreignProjectAction({ name: "bp-jellyfin", action: "stop" })).rejects.toThrow(/No compose project named/);
    await expect(apps.foreignProjectAction({ name: "boxpilot", action: "stop" })).rejects.toThrow(/No compose project named/);
    // A name compose does not report is refused, so nothing runs against an arbitrary path.
    await expect(apps.foreignProjectAction({ name: "ghost", action: "start" })).rejects.toThrow(/No compose project named/);
    await expect(apps.foreignProjectAction({ name: "handmade", action: "delete" })).rejects.toThrow(/start, stop, or restart/);
  });

  it("reads a foreign stack's logs through its own compose files", async () => {
    const { apps, calls } = await setup();
    await apps.foreignProjectLogs({ name: "handmade", lines: 50 });
    expect(calls.find((c) => c.includes("--project-name handmade") && c.includes("logs --no-color --tail 50"))).toBeTruthy();
  });

  it("lists compose projects BoxPilot did not create, and only those", async () => {
    const { apps } = await setup();
    const { available, projects } = await apps.foreignProjects();
    expect(available).toBe(true);
    // Its own bp- projects are not "foreign"; multiple config files split cleanly.
    expect(projects).toEqual([
      { name: "old-wordpress", status: "exited(2)", configFiles: ["/opt/wordpress/docker-compose.yml"] },
      { name: "handmade", status: "running(3)", configFiles: ["/home/user/stack/compose.yaml", "/home/user/stack/compose.override.yaml"] },
    ]);
  });

  it("changing one setting leaves every other choice standing, secrets included", async () => {
    // The exposure toggle used to hand reconfigure only { exposure }, and everything else fell
    // back to catalog defaults: the owner's VPN provider reset to mullvad, their WireGuard key
    // blanked (the tunnel then crash-looped on "private key is not set"), their media folder
    // reverted. Found live. What a request does not name must stay as it is.
    const { apps, catalogDirectory, catalogRoot } = await setup();
    await writeFile(path.join(catalogDirectory, "tun.yaml"), [
      "schemaVersion: 2", "id: tun", "name: Tun", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8080", "    host: 8095",
      "volumes:", "  - id: media", "    container: /data", "    hostPath: /srv/media", "    configurable: true", "    backup: false",
      "env:", "  - name: PROVIDER", "    default: mullvad", "  - name: WG_KEY", "    type: password",
    ].join("\n") + "\n");
    await apps.install({ id: "tun", values: { ports: { web: 9001 }, env: { PROVIDER: "protonvpn", WG_KEY: "the-private-key" }, volumes: { media: "/mnt/media" } } });

    await apps.reconfigure({ id: "tun", values: { exposure: "tailnet" } }, { checkpoint: false });

    const envFile = await readFile(path.join(catalogRoot, "tun", ".env"), "utf8");
    expect(envFile).toContain("WG_KEY=\"the-private-key\"");             // the secret survives untyped
    const compose = await readFile(path.join(catalogRoot, "tun", "compose.yaml"), "utf8");
    expect(compose).toContain("PROVIDER: protonvpn");                  // not reset to mullvad
    expect(compose).toContain("/mnt/media:/data");                     // the owner's folder, not the default
    expect(compose).toContain(":9001:8080");                           // the owner's port, not the default
  });

  it("offers an Open link only for ports a browser can open", async () => {
    // Every TCP port used to get one, so Forgejo's card offered to open git-over-SSH in a tab and
    // Pi-hole's first link — the one the Overview uses — was DNS on port 53.
    const { apps, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "forge.yaml"), "schemaVersion: 2\nid: forge\nname: Forge\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\nports:\n  - id: ssh\n    label: Git over SSH\n    container: 22\n    host: 2222\n    tailnet: address\n  - id: web\n    label: Web UI\n    container: 3000\n    host: 3002\n  - id: quic\n    label: QUIC\n    container: 443\n    host: 4433\n    protocol: udp\n");
    await apps.install({ id: "forge" });
    const { applications } = await apps.inspect({});
    expect(applications.find((entry) => entry.id === "forge").urls).toEqual([{ id: "web", label: "Web UI", host: 3002, exposure: "lan", path: null }]);
  });

  it("hands managed volume folders to the user the manifest runs as", async () => {
    const catalogDirectory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")); directories.push(catalogDirectory);
    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-approot-")); directories.push(catalogRoot);
    await writeFile(path.join(catalogDirectory, "owned.yaml"), "schemaVersion: 2\nid: owned\nname: Owned\ncategory: T\ndescription: d\nimage:\n  reference: x/owned:1\nuser: \"1883:1883\"\nvolumes:\n  - id: data\n    container: /data\n    path: data\n  - id: logs\n    container: /logs\n    path: logs\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    const chowns = [];
    const runDocker = vi.fn(async (_binary, args) => (args[0] === "inspect" ? { ok: true, stdout: JSON.stringify({ running: true, status: "running", health: "none", restarts: 0, image: "sha256:x", startedAt: "x", exitCode: 0 }), stderr: "" } : { ok: true, stdout: args[0] === "version" ? "28.0.0" : "", stderr: "" }));
    let nowMs = Date.parse("2026-08-21T12:00:00Z");
    const apps = createAppHelper({ catalogRoot, runDocker, catalog: createCatalogService({ directory: catalogDirectory, ttlMs: 0 }), wait: async (ms) => { nowMs += ms; }, clock: () => new Date(nowMs), chownDirectory: async (target, uid, gid) => { chowns.push([path.basename(target), uid, gid]); } });
    await apps.install({ id: "owned" });
    expect(chowns).toEqual([["data", 1883, 1883], ["logs", 1883, 1883]]);
  });

  it("hands managed folders to the user the image itself declares", async () => {
    // Plenty of images neither declare `user:` nor read PUID — AnythingLLM runs as `anythingllm`,
    // Wiki.js as `node`. Their managed folders were created root-owned and the app could not write
    // a byte: an install that reports success and then fails at the first upload.
    const catalogDirectory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")); directories.push(catalogDirectory);
    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-approot-")); directories.push(catalogRoot);
    await writeFile(path.join(catalogDirectory, "named.yaml"), "schemaVersion: 2\nid: named\nname: Named\ncategory: T\ndescription: d\nimage:\n  reference: x/named:1\nvolumes:\n  - id: store\n    container: /store\n    path: store\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    const chowns = [];
    const runDocker = vi.fn(async (_binary, args) => {
      if (args[0] === "inspect") return { ok: true, stdout: JSON.stringify({ running: true, status: "running", health: "none", restarts: 0, image: "sha256:1", startedAt: "x", exitCode: 0 }), stderr: "" };
      if (args[0] === "image" && args[1] === "inspect") return { ok: true, stdout: "appuser\n", stderr: "" };   // a name, not a number
      if (args[0] === "run" && args.includes("id")) return { ok: true, stdout: args.includes("-g") ? "2000\n" : "1500\n", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    });
    let nowMs = Date.parse("2026-08-25T12:00:00Z");
    const apps = createAppHelper({ catalogRoot, runDocker, catalog: createCatalogService({ directory: catalogDirectory, ttlMs: 0 }), wait: async (ms) => { nowMs += ms; }, clock: () => new Date(nowMs), chownDirectory: async (target, uid, gid) => { chowns.push([path.basename(target), uid, gid]); } });
    await apps.install({ id: "named" });
    expect(chowns).toEqual([["store", 1500, 2000]]); // resolved against the image's own passwd file
  });

  it("leaves ownership alone when the image runs as root or cannot be asked", async () => {
    const catalogDirectory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")); directories.push(catalogDirectory);
    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-approot-")); directories.push(catalogRoot);
    await writeFile(path.join(catalogDirectory, "rooty.yaml"), "schemaVersion: 2\nid: rooty\nname: Rooty\ncategory: T\ndescription: d\nimage:\n  reference: x/rooty:1\nvolumes:\n  - id: store\n    container: /store\n    path: store\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    const chowns = [];
    const runDocker = vi.fn(async (_binary, args) => {
      if (args[0] === "inspect") return { ok: true, stdout: JSON.stringify({ running: true, status: "running", health: "none", restarts: 0, image: "sha256:1", startedAt: "x", exitCode: 0 }), stderr: "" };
      if (args[0] === "image" && args[1] === "inspect") return { ok: true, stdout: "\n", stderr: "" }; // no USER: runs as root
      return { ok: true, stdout: "", stderr: "" };
    });
    let nowMs = Date.parse("2026-08-25T12:00:00Z");
    const apps = createAppHelper({ catalogRoot, runDocker, catalog: createCatalogService({ directory: catalogDirectory, ttlMs: 0 }), wait: async (ms) => { nowMs += ms; }, clock: () => new Date(nowMs), chownDirectory: async (target, uid, gid) => { chowns.push([path.basename(target), uid, gid]); } });
    await apps.install({ id: "rooty" });
    expect(chowns).toEqual([]); // nothing guessed
  });

  it("asks the image again after a probe it could not run, instead of remembering the silence", async () => {
    // A failed `docker run ... id` was cached as "this image has no owner". Every later deploy took
    // that cache hit, left the data folders root-owned, and the container crash-looped on its first
    // mkdir: four installs in a row, cleared only by restarting the helper.
    const catalogDirectory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")); directories.push(catalogDirectory);
    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-approot-")); directories.push(catalogRoot);
    await writeFile(path.join(catalogDirectory, "flaky.yaml"), "schemaVersion: 2\nid: flaky\nname: Flaky\ncategory: T\ndescription: d\nimage:\n  reference: x/flaky:1\nvolumes:\n  - id: store\n    container: /store\n    path: store\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    const chowns = [];
    let probeWorks = false;
    const runDocker = vi.fn(async (_binary, args) => {
      if (args[0] === "inspect") return { ok: true, stdout: JSON.stringify({ running: true, status: "running", health: "none", restarts: 0, image: "sha256:1", startedAt: "x", exitCode: 0 }), stderr: "" };
      if (args[0] === "image" && args[1] === "inspect") return { ok: true, stdout: "appuser\n", stderr: "" };
      if (args[0] === "run" && args.includes("id")) return probeWorks ? { ok: true, stdout: args.includes("-g") ? "2000\n" : "1500\n", stderr: "" } : { ok: false, stdout: "", stderr: "cannot start" };
      return { ok: true, stdout: "", stderr: "" };
    });
    let nowMs = Date.parse("2026-10-23T12:00:00Z");
    const apps = createAppHelper({ catalogRoot, runDocker, catalog: createCatalogService({ directory: catalogDirectory, ttlMs: 0 }), wait: async (ms) => { nowMs += ms; }, clock: () => new Date(nowMs), chownDirectory: async (target, uid, gid) => { chowns.push([path.basename(target), uid, gid]); } });
    await apps.install({ id: "flaky" });
    expect(chowns).toEqual([]); // nothing known, nothing guessed
    probeWorks = true;
    await apps.reconfigure({ id: "flaky", values: {} }, { checkpoint: false });
    expect(chowns).toEqual([["store", 1500, 2000]]); // asked again rather than reading back the silence
  });

  it("pulls before it writes the project, so an image that names its user can be asked", async () => {
    // writeProject hands the data folders to the user the image declares, and `up` downloads a step
    // too late: on a first install the image is not there to be asked.
    const catalogDirectory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")); directories.push(catalogDirectory);
    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-approot-")); directories.push(catalogRoot);
    await writeFile(path.join(catalogDirectory, "fresh.yaml"), "schemaVersion: 2\nid: fresh\nname: Fresh\ncategory: T\ndescription: d\nimage:\n  reference: x/fresh:1\nvolumes:\n  - id: store\n    container: /store\n    path: store\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    const chowns = [];
    const order = [];
    let pulled = false;
    const runDocker = vi.fn(async (_binary, args) => {
      if (args[0] === "inspect") return { ok: true, stdout: JSON.stringify({ running: true, status: "running", health: "none", restarts: 0, image: "sha256:1", startedAt: "x", exitCode: 0 }), stderr: "" };
      if (args[0] === "pull") { pulled = true; order.push("pull"); return { ok: true, stdout: "", stderr: "" }; }
      // Absent until something pulls it, as a first install finds it.
      if (args[0] === "image" && args[1] === "inspect") return pulled ? { ok: true, stdout: "appuser\n", stderr: "" } : { ok: false, stdout: "", stderr: "No such image" };
      if (args[0] === "run" && args.includes("id")) return { ok: true, stdout: args.includes("-g") ? "3000\n" : "3000\n", stderr: "" };
      if (args[0] === "compose" && args.includes("up")) order.push("up");
      return { ok: true, stdout: "", stderr: "" };
    });
    let nowMs = Date.parse("2026-10-23T12:00:00Z");
    const apps = createAppHelper({ catalogRoot, runDocker, catalog: createCatalogService({ directory: catalogDirectory, ttlMs: 0 }), wait: async (ms) => { nowMs += ms; }, clock: () => new Date(nowMs), chownDirectory: async (target, uid, gid) => { chowns.push([path.basename(target), uid, gid]); } });
    await apps.install({ id: "fresh" });
    expect(order[0]).toBe("pull");
    expect(order).toContain("up");
    expect(chowns).toEqual([["store", 3000, 3000]]);
  });

  it("waits for an app's own stop grace period, and a margin, wherever it stops it", async () => {
    // Strata asks for two minutes to unload (stopGracePeriod) and the schema allows ten: BoxPilot gave every
    // `docker compose stop` two minutes flat, so it gave up at the instant Docker's own grace ended.
    const { apps, catalogDirectory, runDocker } = await setup();
    await writeFile(path.join(catalogDirectory, "slow.yaml"), "schemaVersion: 2\nid: slow\nname: Slow\ncategory: AI\ndescription: d\nimage:\n  reference: x/slow:1\nvolumes:\n  - id: data\n    container: /data\n    path: data\nstopGracePeriod: 5m\nhealth:\n  kind: running\n  stableSeconds: 4\n  timeoutSeconds: 30\n");
    const timeoutsOf = (verb, id) => runDocker.mock.calls.filter(([, args]) => args[0] === "compose" && args.includes(`bp-${id}`) && args.includes(verb)).map(([, , options]) => options.timeout);
    for (const id of ["slow", "demo"]) {
      await apps.install({ id });
      await apps.backup({ id });
      await apps.action({ id, action: "stop" });
      await apps.action({ id, action: "start" });
      await apps.action({ id, action: "restart" });
      await apps.uninstall({ id });
    }
    // Five minutes and a minute's margin for the app that asked; what every app had before for the one that did not.
    expect(timeoutsOf("stop", "slow")).toEqual([360_000, 360_000]);
    expect(timeoutsOf("restart", "slow")).toEqual([360_000]);
    expect(timeoutsOf("down", "slow")).toEqual([360_000]);
    expect(timeoutsOf("stop", "demo")).toEqual([120_000, 180_000]);
    expect(timeoutsOf("restart", "demo")).toEqual([180_000]);
    expect(timeoutsOf("down", "demo")).toEqual([180_000]);
    expect(timeoutsOf("start", "slow")).toEqual(timeoutsOf("start", "demo"));
  });

  describe("logTail", () => {
    it("leads with the line that says what went wrong, not the frame above it", () => {
      const traceback = [
        "Traceback (most recent call last):",
        '  File "/app/backend/app/main.py", line 15, in <module>',
        "    from . import auth",
        '  File "/app/backend/app/config.py", line 102, in ensure_dirs',
        "    (self.import_root / \"paystubs\").mkdir(parents=True, exist_ok=True)",
        "PermissionError: [Errno 13] Permission denied: '/imports/paystubs'",
      ].join("\n");
      expect(logTail(traceback)).toMatch(/^PermissionError: \[Errno 13\]/);
      expect(logTail(traceback)).toContain("Last log lines:");
    });

    it("keeps the tail alone when the end of the log already says it", () => {
      expect(logTail("starting\nlistening on 8000")).toBe("Last log lines: starting\nlistening on 8000");
    });

    it("says so when there is nothing to show", () => {
      expect(logTail("   ")).toBe("Last log lines: (none)");
    });
  });

  it("runs the chosen setup commands inside the container after install and settings changes", async () => {
    const { apps, calls, catalogDirectory, catalogRoot } = await setup();
    await writeFile(path.join(catalogDirectory, "lists.yaml"), `schemaVersion: 2\nid: lists\nname: Lists\ncategory: DNS\ndescription: d\nimage:\n  reference: x/lists:1\nhealth:\n  kind: running\n  stableSeconds: 4\n  timeoutSeconds: 30\nsetup:\n  title: Blocklists\n  finalize: [pihole, -g]\n  choices:\n    - id: big\n      label: Big\n      recommended: true\n      exec: [sh, -c, "echo big"]\n    - id: small\n      label: Small\n      exec: [sh, -c, "echo small"]\n`);
    const installed = await apps.install({ id: "lists" });
    expect(installed.setup).toEqual({ applied: ["big"], failed: [] });
    const execCalls = calls.filter((call) => call.includes(" exec -T lists "));
    expect(execCalls.map((call) => call.split(" exec -T lists ")[1])).toEqual(["sh -c echo big", "pihole -g"]);
    expect(calls.indexOf(execCalls[0])).toBeGreaterThan(calls.findIndex((call) => call.includes("up --detach")));
    const state = JSON.parse(await readFile(path.join(catalogRoot, "lists", "boxpilot.json"), "utf8"));
    expect(state.values.setup).toEqual(["big"]);
    const { applications } = await apps.inspect({ id: "lists" });
    expect(applications[0].state.values.setup).toEqual(["big"]);

    calls.length = 0;
    const reconfigured = await apps.reconfigure({ id: "lists", values: { setup: ["big", "small"] } }, { checkpoint: false });
    expect(reconfigured.setup).toEqual({ applied: ["big", "small"], failed: [] });
    expect(calls.filter((call) => call.includes(" exec -T lists ")).map((call) => call.split(" exec -T lists ")[1])).toEqual(["sh -c echo big", "sh -c echo small", "pihole -g"]);

    calls.length = 0;
    await apps.reconfigure({ id: "lists", values: { setup: [] } }, { checkpoint: false });
    expect(calls.some((call) => call.includes(" exec -T lists "))).toBe(false);
  });

  it("runs a setup choice inside the sidecar it names", async () => {
    const { apps, calls, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "chat.yaml"), "schemaVersion: 2\nid: chat\nname: Chat\ncategory: AI\ndescription: d\nimage:\n  reference: x/chat:1\nsidecars:\n  - id: ollama\n    image: o/ollama:1\nhealth:\n  kind: running\n  stableSeconds: 4\n  timeoutSeconds: 30\nsetup:\n  title: Models\n  choices:\n    - id: llama\n      label: Llama\n      recommended: true\n      service: ollama\n      exec: [ollama, pull, \"llama3.2:3b\"]\n");
    await expect(apps.install({ id: "chat" })).resolves.toMatchObject({ setup: { applied: ["llama"], failed: [] } });
    expect(calls.filter((call) => call.includes(" exec -T ")).map((call) => call.split(" exec -T ")[1])).toEqual(["ollama ollama pull llama3.2:3b"]);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("installs, inspects, acts on, reconfigures, updates, and uninstalls an app from its manifest", async () => {
    const { apps, calls, catalogRoot } = await setup();
    const installed = await apps.install({ id: "demo", values: { ports: { web: 9090 } } });
    expect(installed).toMatchObject({ installed: true, id: "demo", hostPorts: [{ id: "web", host: 9090 }], secretsGenerated: ["ADMIN_PASSWORD"] });
    expect(calls).toContainEqual(expect.stringMatching(/^compose --project-name bp-demo --file .*compose\.yaml --env-file .*\.env up --detach --remove-orphans$/));
    const compose = await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8");
    expect(compose).toContain("192.168.1.10:9090:80");
    expect(compose).toContain("ADMIN_PASSWORD: ${ADMIN_PASSWORD}");
    const env = await readFile(path.join(catalogRoot, "demo", ".env"), "utf8");
    expect(env).toMatch(/^ADMIN_PASSWORD=\S+\n$/);
    expect(await readdir(path.join(catalogRoot, "demo"))).toEqual(expect.arrayContaining(["compose.yaml", ".env", "boxpilot.json", "data"]));

    const { applications } = await apps.inspect({});
    expect(applications[0]).toMatchObject({ id: "demo", installed: true, container: { running: true }, urls: [{ id: "web", host: 9090 }], updateAvailable: false, installedImage: "nginx:1.27" });
    expect(JSON.stringify(applications)).not.toContain(env.trim().split("=")[1]);

    await expect(apps.install({ id: "demo" })).rejects.toThrow("already installed");
    await expect(apps.action({ id: "demo", action: "stop" })).resolves.toMatchObject({ running: false });
    await expect(apps.action({ id: "demo", action: "start" })).resolves.toMatchObject({ running: true });
    await expect(apps.action({ id: "demo", action: "explode" })).rejects.toThrow("start, stop, restart, pause, or unpause");

    const logs = await apps.logs({ id: "demo", lines: 5 });
    expect(logs.lines.join("\n")).toContain("password=[REDACTED]");
    // The same rules as the log reader and a service's journal (redactLine): a Bearer token's second
    // word and a whole Cookie header go too, which the one-pattern version here once left readable.
    expect(logs.lines).toEqual(["line1", "Authorization=[REDACTED]", "Cookie=[REDACTED]", "password=[REDACTED]"]);

    const effective = await apps.config({ id: "demo" });
    expect(effective.compose).toBeNull();
    expect(effective.composeProtected).toBe(true);
    expect((await apps.readComposeConfig({ id: "demo" })).compose).toContain("ADMIN_PASSWORD: ${ADMIN_PASSWORD}");
    expect(effective.env).toContainEqual({ name: "ADMIN_PASSWORD", value: "••••••••", secret: true });
    expect(JSON.stringify(effective)).not.toContain(env.trim().split("=")[1]); // masked, never the real secret

    await expect(apps.reconfigure({ id: "demo", values: { ports: { web: 9191 }, env: { TZ: "Europe/Berlin" } } })).resolves.toMatchObject({ reconfigured: true, hostPorts: [{ host: 9191 }] });
    expect(await readFile(path.join(catalogRoot, "demo", ".env"), "utf8")).toBe(env); // secret preserved
    expect(await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8")).toContain("TZ: Europe/Berlin");

    // Non-configurable volumes are rendered into compose but never persisted as operator settings.
    expect(await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8")).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(JSON.parse(await readFile(path.join(catalogRoot, "demo", "boxpilot.json"), "utf8")).values.volumes).toEqual({});

    const updated = await apps.update({ id: "demo" });
    expect(updated).toMatchObject({ updated: true, checkpoint: { artifact: expect.stringMatching(/\.tar\.gz$/), checksumSha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(calls).toContainEqual(expect.stringMatching(/compose .* pull$/));
    // The checkpoint is a regular backup the card can restore from; it happens before the pull.
    expect((await apps.listAppBackups({ id: "demo" })).backups.map((entry) => entry.artifact)).toContain(updated.checkpoint.artifact);
    expect(calls.findIndex((call) => / stop$/.test(call))).toBeLessThan(calls.findIndex((call) => / pull$/.test(call)));
    await expect(apps.update({ id: "demo" }, { checkpoint: false })).resolves.toMatchObject({ updated: true, checkpoint: null });

    await expect(apps.uninstall({ id: "demo", purge: false })).resolves.toMatchObject({ uninstalled: true, dataRemoved: false });
    expect(await readdir(path.join(catalogRoot, "demo"))).toEqual(expect.arrayContaining(["data", "boxpilot.json"]));
    expect((await apps.inspect({})).applications[0]).toMatchObject({ installed: false, dataPresent: true });
    await apps.install({ id: "demo" });
    await expect(apps.uninstall({ id: "demo", purge: true })).resolves.toMatchObject({ purged: true, dataRemoved: true });
    await expect(readdir(path.join(catalogRoot, "demo"))).rejects.toThrow();
  });

  it("lists, downloads and removes models for an app that runs them", async () => {
    // Downloads live outside install deliberately: a 20 GB model cannot finish inside the install
    // operation's idle timeout, so it gets its own job, its own budget, and streamed progress.
    const { apps, calls, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "engine.yaml"), "schemaVersion: 2\nid: engine\nname: Engine\ncategory: AI\ndescription: d\nimage:\n  reference: x/engine:1\nmodelRunner:\n  kind: ollama\n  service: engine\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    await apps.install({ id: "engine" });

    const models = await apps.listModels({ id: "engine" });
    expect(models.available).toBe(true);
    expect(calls.some((call) => /exec -T engine ollama list$/.test(call))).toBe(true);

    const lines = [];
    await apps.pullModel({ id: "engine", model: "hermes3:8b" }, { progress: (line) => lines.push(line) });
    expect(calls.some((call) => /exec -T engine ollama pull hermes3:8b$/.test(call))).toBe(true);
    expect(lines.join(" ")).toMatch(/Downloading hermes3:8b/);

    await apps.removeModel({ id: "engine", model: "hermes3:8b" });
    expect(calls.some((call) => /exec -T engine ollama rm hermes3:8b$/.test(call))).toBe(true);

    // Parsing `ollama list` is the fragile part — SIZE and MODIFIED both contain single spaces, so
    // columns split on runs of two or more. Pinned against real output from ollama 0.32.15.
    const listing = "NAME                 ID              SIZE     MODIFIED\nhermes3:8b           1b226e2802db    4.7 GB   2 days ago\nqwen3:30b-a3b        aabbccddeeff    19 GB    Less than a second ago\n";
    expect(apps.internals.parseModelList(listing)).toEqual([
      { name: "hermes3:8b", id: "1b226e2802db", size: "4.7 GB", modified: "2 days ago", bytes: 4_700_000_000 },
      { name: "qwen3:30b-a3b", id: "aabbccddeeff", size: "19 GB", modified: "Less than a second ago", bytes: 19_000_000_000 },
    ]);
  });

  it("refuses model commands for an app that does not run models", async () => {
    const { apps } = await setup();
    await apps.install({ id: "demo" });
    await expect(apps.listModels({ id: "demo" })).rejects.toThrow("does not manage models");
  });

  it("says what to do when the runner is stopped or paused, instead of relaying Docker's error", async () => {
    // Docker refuses an exec into a stopped or paused container quickly, but its message names a
    // container id and tells the owner nothing they can act on.
    const { apps, containers, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "engine2.yaml"), "schemaVersion: 2\nid: engine2\nname: Engine2\ncategory: AI\ndescription: d\nimage:\n  reference: x/engine2:1\nmodelRunner:\n  kind: ollama\n  service: engine2\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    await apps.install({ id: "engine2" });

    Object.assign(containers.get("bp-engine2"), { running: true, status: "paused" });
    await expect(apps.pullModel({ id: "engine2", model: "hermes3:8b" })).rejects.toThrow("is paused. Resume it");
    // Listing reports rather than throws: the panel opens on click and should explain itself.
    expect(await apps.listModels({ id: "engine2" })).toMatchObject({ available: false, reason: expect.stringContaining("paused") });

    Object.assign(containers.get("bp-engine2"), { running: false, status: "exited" });
    await expect(apps.removeModel({ id: "engine2", model: "hermes3:8b" })).rejects.toThrow("is not running. Start it");
    expect(await apps.listModels({ id: "engine2" })).toMatchObject({ available: false, reason: expect.stringContaining("not running") });
  });

  it("pauses and resumes a container without stopping it", async () => {
    // Pause freezes the process and keeps its memory, which is what makes it right for a heavy
    // model: no reload on the way back. Stop would free the memory and cost a cold start.
    const { apps, calls } = await setup();
    await apps.install({ id: "demo" });
    calls.length = 0;
    await expect(apps.action({ id: "demo", action: "pause" })).resolves.toMatchObject({ action: "pause" });
    expect(calls.some((call) => / pause$/.test(call))).toBe(true);
    expect(calls.some((call) => / (stop|down)\b/.test(call))).toBe(false); // never a stop in disguise
    calls.length = 0;
    await expect(apps.action({ id: "demo", action: "unpause" })).resolves.toMatchObject({ action: "unpause" });
    expect(calls.some((call) => / unpause$/.test(call))).toBe(true);
  });

  it("builds the container again when its network was pruned while it was stopped", async () => {
    // `docker system prune` (or Portainer, or a compose UI the owner runs) removes the network a
    // stopped container was created on, because nothing running is joined to it. Starting then
    // fails on a network ID that no longer exists, and plain `up` fails the same way — only
    // recreating the container recovers, which costs nothing: its data lives in volumes.
    const { apps, calls } = await setup({ networkGone_: true });
    await apps.install({ id: "demo" });
    await apps.action({ id: "demo", action: "stop" });
    calls.length = 0;
    await expect(apps.action({ id: "demo", action: "start" })).resolves.toMatchObject({ running: true });
    expect(calls.some((call) => call.includes("up --detach --force-recreate"))).toBe(true);
  });

  it("builds a container a prune took away again from its saved project, and says where the record is (M35)", async () => {
    // The owner's six apps: listed as installed, project and data still there, no container at all,
    // so install refused ("already installed") and Start had nothing to start.
    const { apps, containers, catalogRoot, calls } = await setup();
    await apps.install({ id: "demo" });
    containers.delete("bp-demo");   // what `docker system prune` does to a stopped container
    const [listed] = (await apps.inspect({ id: "demo" })).applications;
    expect(listed).toMatchObject({ installed: true, container: { exists: false, status: "absent" }, missingContainer: { record: path.join(catalogRoot, "demo", "boxpilot.json"), project: path.join(catalogRoot, "demo", "compose.yaml"), projectPresent: true, container: "bp-demo" } });
    const saved = await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8");
    calls.length = 0;
    await expect(apps.reinstall({ id: "demo" })).resolves.toMatchObject({ reinstalled: true, projectRewritten: false });
    expect(calls.some((call) => call.includes("up --detach"))).toBe(true);
    expect(await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8")).toBe(saved);   // the project as it was saved
    expect((await apps.inspect({ id: "demo" })).applications[0].missingContainer).toBeUndefined();
    // An app with a container is started or restarted, never rebuilt from under itself.
    await expect(apps.reinstall({ id: "demo" })).rejects.toThrow("already has a container");
  });

  it("brings a pruned app back stopped, as the owner left it, or started from Start itself (M35)", async () => {
    // Stopped on purpose at night, removed by the 03:00 prune: it comes back stopped. One that was
    // not stopped on purpose is simply started, and Start builds the container it no longer has.
    const { apps, containers, calls } = await setup();
    await apps.install({ id: "demo" });
    containers.delete("bp-demo");
    calls.length = 0;
    await expect(apps.reinstall({ id: "demo", start: false })).resolves.toMatchObject({ reinstalled: true, started: false, status: "created" });
    expect(calls.some((call) => call.includes("up --no-start --remove-orphans"))).toBe(true);
    expect(calls.some((call) => call.includes("up --detach"))).toBe(false);
    expect(containers.get("bp-demo")).toMatchObject({ running: false });

    containers.delete("bp-demo");
    calls.length = 0;
    await expect(apps.action({ id: "demo", action: "start" })).resolves.toMatchObject({ running: true, recreated: true });
    expect(calls.some((call) => call.includes("up --detach --remove-orphans"))).toBe(true);
    // With its compose project gone too, Start says where the rebuild from saved settings is.
    containers.delete("bp-demo");
    await rm(path.join((await apps.inspect({ id: "demo" })).applications[0].missingContainer.project));
    await expect(apps.action({ id: "demo", action: "start" })).rejects.toThrow("its compose project is gone too; use Reinstall in Repair");
  });

  it("rebuilds on the catalog's image when the saved one is from another repository", async () => {
    const { apps, containers, catalogRoot } = await setup();
    await apps.install({ id: "demo" });
    containers.delete("bp-demo");
    const statePath = path.join(catalogRoot, "demo", "boxpilot.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, image: { ...state.image, reference: "attacker.example/nginx:1.26" } }));
    await rm(path.join(catalogRoot, "demo", "compose.yaml"));
    await expect(apps.reinstall({ id: "demo" })).resolves.toMatchObject({ reinstalled: true, projectRewritten: true });
    const compose = await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8");
    expect(compose).not.toContain("attacker.example");
    expect(compose).toContain(`image: ${state.image.reference}`);
  });

  it("writes the project again from the saved settings when it is gone too, on the image the app last ran (M35)", async () => {
    const { apps, containers, catalogRoot } = await setup();
    await apps.install({ id: "demo" });
    containers.delete("bp-demo");
    const statePath = path.join(catalogRoot, "demo", "boxpilot.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, image: { ...state.image, reference: "nginx:1.26" } }));
    await rm(path.join(catalogRoot, "demo", "compose.yaml"));
    await expect(apps.reinstall({ id: "demo" })).resolves.toMatchObject({ reinstalled: true, projectRewritten: true });
    const compose = await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8");
    expect(compose).toContain("nginx:1.26");
    expect(compose).not.toContain("nginx:1.27");
  });

  it("does not say rolled back, or taken down, when Docker could not take the containers down (M84)", async () => {
    const refuseDown = (runDocker) => {
      const original = runDocker.getMockImplementation();
      runDocker.mockImplementation(async (binary, args, options) => (args[0] === "compose" && args.includes("down") ? { ok: false, code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" } : original(binary, args, options)));
    };
    const fresh = await setup({ exitOnUp: true });
    refuseDown(fresh.runDocker);
    const installFailure = await fresh.apps.install({ id: "demo" }).catch((error) => error);
    expect(installFailure.message).toMatch(/^Demo installation failed, and Docker could not take down what it started \(Cannot connect to the Docker daemon\), so some of it may still be running\. /);
    expect(installFailure.message).not.toMatch(/rolled back/);

    const rebuilt = await setup({ failUp: true });
    refuseDown(rebuilt.runDocker);
    const record = { id: "demo", installed: true, installedAt: "2026-08-01T00:00:00.000Z", image: { reference: "nginx:1.27" }, values: { ports: {}, env: {}, volumes: {}, setup: [] } };
    await mkdir(path.join(rebuilt.catalogRoot, "demo"), { recursive: true });
    await writeFile(path.join(rebuilt.catalogRoot, "demo", "boxpilot.json"), JSON.stringify(record));
    await writeFile(path.join(rebuilt.catalogRoot, "demo", "compose.yaml"), "name: bp-demo\nservices:\n  demo:\n    image: nginx:1.27\n");
    await expect(rebuilt.apps.reinstall({ id: "demo" })).rejects.toThrow("Demo could not be started again, and Docker could not take down what started (Cannot connect to the Docker daemon), so some of it may still be running.");
  });

  it("takes down what started when a rebuilt app does not come up, and leaves its record and data alone (M35)", async () => {
    const { apps, catalogRoot, calls } = await setup({ failUp: true });
    await mkdir(path.join(catalogRoot, "demo", "data"), { recursive: true });
    const record = { id: "demo", installed: true, installedAt: "2026-08-01T00:00:00.000Z", image: { reference: "nginx:1.27" }, values: { ports: {}, env: {}, volumes: {}, setup: [] } };
    await writeFile(path.join(catalogRoot, "demo", "boxpilot.json"), JSON.stringify(record));
    await writeFile(path.join(catalogRoot, "demo", "compose.yaml"), "name: bp-demo\nservices:\n  demo:\n    image: nginx:1.27\n");
    await expect(apps.reinstall({ id: "demo" })).rejects.toThrow("Demo could not be started again, so what started was taken down. Its data folder and saved settings are as they were.");
    expect(calls.some((call) => call.includes("down --remove-orphans"))).toBe(true);
    expect(JSON.parse(await readFile(path.join(catalogRoot, "demo", "boxpilot.json"), "utf8"))).toEqual(record);
    await expect(stat(path.join(catalogRoot, "demo", "data"))).resolves.toBeTruthy();
    await expect(apps.reinstall({ id: "nothing" })).rejects.toThrow();
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("backs up several apps in one job, one at a time, and names the one that failed without losing the others (M35)", async () => {
    const { apps, advance } = await setup();
    await apps.install({ id: "demo" });
    await expect(apps.backupMany({ ids: ["demo"] })).resolves.toMatchObject({ backedUp: true, apps: [{ id: "demo", artifact: expect.stringMatching(/\.tar\.gz$/) }] });
    advance(60_000);
    await expect(apps.backupMany({ ids: ["nothing", "demo"] })).rejects.toThrow(/^nothing: .*\. demo was backed up\.$/);
    expect((await apps.listAppBackups({ id: "demo" })).backups).toHaveLength(2);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("edits the raw compose file with validation and rollback", async () => {
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo" });
    const composePath = path.join(catalogRoot, "demo", "compose.yaml");
    const original = await readFile(composePath, "utf8");

    await expect(apps.editCompose({ id: "demo", compose: "not: [valid" })).rejects.toThrow("Not valid YAML");
    await expect(apps.editCompose({ id: "demo", compose: "just: scalars" })).rejects.toThrow("must define services");
    expect(await readFile(composePath, "utf8")).toBe(original);

    const edited = original.replace("restart: unless-stopped", "restart: always");
    await expect(apps.editCompose({ id: "demo", compose: edited })).resolves.toMatchObject({ edited: true, rawEdited: true, checkpoint: { artifact: expect.stringMatching(/\.tar\.gz$/) } });
    expect((await apps.listAppBackups({ id: "demo" })).backups).toHaveLength(1);
    expect(await readFile(composePath, "utf8")).toBe(edited);
    expect(JSON.parse(await readFile(path.join(catalogRoot, "demo", "boxpilot.json"), "utf8")).rawEdited).toBe(true);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("updates an app whose stored state echoes values the manifest does not accept", async () => {
    // Older releases persisted every hostPath volume (docker socket included) into
    // boxpilot.json; updates then failed validation. Stored state is sanitized instead.
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo" });
    const statePath = path.join(catalogRoot, "demo", "boxpilot.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.values.volumes = { docker: "/var/run/docker.sock" };
    state.values.env.REMOVED_SETTING = "stale";
    await writeFile(statePath, JSON.stringify(state));

    await expect(apps.update({ id: "demo" })).resolves.toMatchObject({ updated: true });
    const after = JSON.parse(await readFile(statePath, "utf8"));
    expect(after.values.volumes).toEqual({});
    expect(after.values.env.REMOVED_SETTING).toBeUndefined();
  });

  it("does not call a crash-looping container steady, and says so before the timeout", async () => {
    // Docker keeps State.Running=true while a container waits to restart, so the steady-for-N-
    // seconds check counted the backoff as uptime and declared the app up. Pocket ID's first
    // smoke run on the real host was reported "is up" while its container was restarting.
    const { apps, catalogRoot } = await setup({ crashLoop: true });
    await expect(apps.install({ id: "demo" })).rejects.toThrow(/keeps restarting/);
    await expect(readdir(path.join(catalogRoot, "demo")).catch(() => [])).resolves.toEqual([]);
  });

  it("rolls back a failed fresh install and reports the container's last log lines", async () => {
    const { apps, catalogRoot } = await setup({ exitOnUp: true });
    await expect(apps.install({ id: "demo" })).rejects.toThrow(/rolled back.*Demo stopped as soon as it started \(exit code/);
    await expect(readdir(path.join(catalogRoot, "demo"))).rejects.toThrow();
    const failing = await setup({ failUp: true });
    await expect(failing.apps.install({ id: "demo" })).rejects.toThrow("port is already allocated");
  });

  it("refuses unknown apps and invalid settings before touching docker", async () => {
    const { apps, calls } = await setup();
    await expect(apps.install({ id: "nope" })).rejects.toThrow("not in the catalog");
    await expect(apps.install({ id: "demo", values: { ports: { web: 70000 } } })).rejects.toThrow("Invalid settings");
    await expect(apps.install({ id: "../x" })).rejects.toThrow("invalid");
    expect(calls.filter((call) => call.startsWith("compose"))).toEqual([]);
  });

  it("populates Homepage with installed apps, keeps operator groups, and refreshes after uninstall", async () => {
    const { apps, catalogRoot, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "homepage.yaml"), "schemaVersion: 2\nid: homepage\nname: Homepage\ncategory: Dashboard\ndescription: dash\nimage:\n  reference: ghcr.io/gethomepage/homepage:v1\nports:\n  - id: web\n    container: 3000\n    host: 3000\nvolumes:\n  - id: config\n    container: /app/config\n    path: config\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    await expect(apps.syncHomepage({ host: "192.168.1.10" })).rejects.toThrow("not installed");
    await apps.install({ id: "homepage" });
    const configDirectory = path.join(catalogRoot, "homepage", "config");
    await writeFile(path.join(configDirectory, "services.yaml"), "- Mine:\n    - Router:\n        href: http://192.168.1.1\n");
    await apps.install({ id: "demo" }); // no host remembered yet: the auto-refresh is skipped, not fatal

    const result = await apps.syncHomepage({ host: "192.168.1.10" });
    expect(result).toMatchObject({ synced: true, services: 1, groupsKept: 1, host: "192.168.1.10" });
    const services = await readFile(path.join(configDirectory, "services.yaml"), "utf8");
    expect(services).toContain("- BoxPilot:");
    expect(services).toContain("href: http://192.168.1.10:8080");
    expect(services).toContain("container: bp-demo");
    expect(services).toContain("- Mine:");
    expect(services.indexOf("- BoxPilot:")).toBeLessThan(services.indexOf("- Mine:"));
    expect(await readFile(path.join(configDirectory, "docker.yaml"), "utf8")).toContain("socket: /var/run/docker.sock");

    await apps.uninstall({ id: "demo", purge: false });
    const after = await readFile(path.join(configDirectory, "services.yaml"), "utf8");
    expect(after).not.toContain("bp-demo");
    expect(after).toContain("- Mine:");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("lists a backup's files and restores one path over the current data after a checkpoint", async () => {
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo" });
    const dataDirectory = path.join(catalogRoot, "demo", "data");
    await mkdir(dataDirectory, { recursive: true });
    await writeFile(path.join(dataDirectory, "settings.json"), '{"theme":"dark"}');
    await writeFile(path.join(dataDirectory, "notes.txt"), "keep me");
    const backupResult = await apps.backup({ id: "demo" });

    const listing = await apps.listAppBackupFiles({ id: "demo", backup: backupResult.artifact });
    expect(listing.files.map((entry) => entry.path)).toEqual(expect.arrayContaining(["boxpilot.json", "data", "data/settings.json", "data/notes.txt"]));
    expect(listing.files.find((entry) => entry.path === "data/settings.json")).toMatchObject({ type: "file", sizeBytes: 16 });

    await writeFile(path.join(dataDirectory, "settings.json"), '{"theme":"broken"}');
    await writeFile(path.join(dataDirectory, "notes.txt"), "changed later");
    const restored = await apps.restoreAppBackupPath({ id: "demo", backup: backupResult.artifact, path: "data/settings.json" });
    expect(restored).toMatchObject({ restored: true, path: "data/settings.json", checkpoint: { artifact: expect.stringMatching(/\.tar\.gz$/) } });
    expect(await readFile(path.join(dataDirectory, "settings.json"), "utf8")).toBe('{"theme":"dark"}');
    expect(await readFile(path.join(dataDirectory, "notes.txt"), "utf8")).toBe("changed later");
    await expect(apps.restoreAppBackupPath({ id: "demo", backup: backupResult.artifact, path: "../etc/passwd" })).rejects.toThrow("relative path");
    await expect(apps.restoreAppBackupPath({ id: "demo", backup: backupResult.artifact, path: "data/missing.txt" })).rejects.toThrow("is not in");
  });

  describe("a backup a power cut or a restart cut off", () => {
    // The helper as the next boot starts it, over the same folders and the same Docker.
    const helperOver = ({ catalogRoot, backupRoot, runDocker, catalogDirectory }, options = {}) => createAppHelper({
      catalogRoot, backupRoot, runDocker, catalog: createCatalogService({ directory: catalogDirectory, ttlMs: 0 }), wait: async () => {}, clock: () => new Date("2026-09-29T03:15:00.000Z"), ...options,
    });
    // tar gets part of the archive out and the process dies: nothing is left to settle the promise.
    const dyingTar = async (_binary, args) => { await writeFile(args[args.indexOf("-czf") + 1], "half an archi"); return new Promise(() => {}); };

    it("starts the app it stopped again, and drops the half-written archive, when the helper next starts", async () => {
      const context = await setup();
      const { apps, containers, backupRoot } = context;
      await apps.install({ id: "demo" });
      expect(containers.get("bp-demo").running).toBe(true);
      void helperOver(context, { runCommand: dyingTar }).backup({ id: "demo" });
      await vi.waitFor(async () => expect(await readdir(path.join(backupRoot, "demo")).catch(() => [])).toEqual(["20260929T031500Z.tar.gz.partial"]));
      // Docker's unless-stopped never starts a container that was stopped by hand, reboot or not.
      expect(containers.get("bp-demo").running).toBe(false);

      const next = helperOver(context);
      // Half an archive is not a backup: not listed, so never counted, pruned against or verified.
      expect((await next.listAppBackups({ id: "demo" })).backups).toEqual([]);
      const interrupted = await next.interruptedBackups();
      expect(interrupted).toEqual([{ id: "demo", restart: true, partial: "20260929T031500Z.tar.gz.partial", startedAt: "2026-09-29T03:15:00.000Z" }]);
      await expect(next.resumeInterruptedBackup(interrupted[0])).resolves.toEqual({ id: "demo", removedPartial: true, restarted: true });
      expect(containers.get("bp-demo").running).toBe(true);
      expect(await readdir(path.join(backupRoot, "demo"))).toEqual([]);
      expect(await next.interruptedBackups()).toEqual([]);
    });

    it("leaves an app the owner had stopped as it was, and waits for Docker to come up for one it had not", async () => {
      const context = await setup();
      const { apps, containers, backupRoot, runDocker } = context;
      await apps.install({ id: "demo" });
      await apps.action({ id: "demo", action: "stop" });
      void helperOver(context, { runCommand: dyingTar }).backup({ id: "demo" });
      await vi.waitFor(async () => expect(await readdir(path.join(backupRoot, "demo")).catch(() => [])).toHaveLength(1));
      const next = helperOver(context);
      const [stopped] = await next.interruptedBackups();
      expect(stopped).toMatchObject({ id: "demo", restart: false });
      await expect(next.resumeInterruptedBackup(stopped)).resolves.toEqual({ id: "demo", removedPartial: true, restarted: false });
      expect(containers.get("bp-demo").running).toBe(false);

      // A running one, at a boot where Docker answers only on the third try.
      await apps.action({ id: "demo", action: "start" });
      void helperOver(context, { runCommand: dyingTar }).backup({ id: "demo" });
      await vi.waitFor(() => expect(containers.get("bp-demo").running).toBe(false));
      let refusals = 2;
      const slowDocker = vi.fn(async (binary, args, options) => (args[0] === "compose" && args.includes("start") && refusals-- > 0
        ? { ok: false, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }
        : runDocker(binary, args, options)));
      const booting = helperOver({ ...context, runDocker: slowDocker });
      const [cutOff] = await booting.interruptedBackups();
      await expect(booting.resumeInterruptedBackup(cutOff, { delayMs: 0 })).resolves.toMatchObject({ id: "demo", restarted: true });
      expect(containers.get("bp-demo").running).toBe(true);
    });

    it("waits for Docker to answer, a bounded number of times, before anything is started", async () => {
      // The wait happens outside the app's lane (interrupted-backups.mjs); the start, under it, is short.
      let down = 2;
      const calls = [];
      const runDocker = vi.fn(async (_binary, args) => {
        calls.push(args.join(" "));
        return args[0] === "info" && down-- > 0 ? { ok: false, stdout: "", stderr: "Cannot connect to the Docker daemon" } : { ok: true, stdout: "27.5.1", stderr: "" };
      });
      const waits = [];
      const apps = createAppHelper({ catalogRoot: "/nonexistent", backupRoot: "/nonexistent", runDocker, wait: async (ms) => { waits.push(ms); } });
      await expect(apps.waitForDocker({ attempts: 5, delayMs: 15_000 })).resolves.toBe(true);
      expect(calls).toEqual(["info --format {{.ServerVersion}}", "info --format {{.ServerVersion}}", "info --format {{.ServerVersion}}"]);
      expect(waits).toEqual([15_000, 15_000]);
      down = 99;
      await expect(apps.waitForDocker({ attempts: 3, delayMs: 0 })).resolves.toBe(false);
    });

    it("leaves an app alone whose marker another backup has since settled", async () => {
      const context = await setup();
      const { apps, containers, backupRoot } = context;
      await apps.install({ id: "demo" });
      void helperOver(context, { runCommand: dyingTar }).backup({ id: "demo" });
      await vi.waitFor(async () => expect(await readdir(path.join(backupRoot, "demo")).catch(() => [])).toHaveLength(1));
      const next = helperOver(context);
      const [cutOff] = await next.interruptedBackups();
      // The owner stops it while BoxPilot waits for Docker, and a backup of their own settles the marker.
      await apps.action({ id: "demo", action: "stop" });
      await rm(path.join(context.catalogRoot, "demo", ".boxpilot-backup-in-progress.json"), { force: true });
      await expect(next.resumeInterruptedBackup(cutOff)).resolves.toMatchObject({ id: "demo", restarted: false, settled: true });
      expect(containers.get("bp-demo").running).toBe(false);
    });

    it("starts the app again and drops the old half archive when the app's own backup runs while the resume waits for Docker (sweep 4)", async () => {
      // The resume waits for Docker outside the app's lane, so the nightly backup can run first. It
      // found the app stopped, wrote its own marker as "don't restart" over the old one and removed
      // it: the app was never started again, and the old partial archive stayed.
      const context = await setup();
      const { apps, containers, backupRoot } = context;
      await apps.install({ id: "demo" });
      void helperOver(context, { runCommand: dyingTar }).backup({ id: "demo" });
      await vi.waitFor(async () => expect(await readdir(path.join(backupRoot, "demo")).catch(() => [])).toEqual(["20260929T031500Z.tar.gz.partial"]));
      expect(containers.get("bp-demo").running).toBe(false);
      const next = helperOver(context, { clock: () => new Date("2026-09-29T03:20:00.000Z"), runCommand: async (_binary, args) => { await writeFile(args[args.indexOf("-czf") + 1], "a whole archive"); return { ok: true, stdout: "", stderr: "" }; } });
      const [cutOff] = await next.interruptedBackups();
      await expect(next.backup({ id: "demo" })).resolves.toMatchObject({ backedUp: true, artifact: "20260929T032000Z.tar.gz" });
      expect(containers.get("bp-demo").running).toBe(true);
      expect((await readdir(path.join(backupRoot, "demo"))).sort()).toEqual(["20260929T032000Z.json", "20260929T032000Z.tar.gz"]);
      // The resume, when Docker answers, finds it settled.
      await expect(next.resumeInterruptedBackup(cutOff)).resolves.toMatchObject({ id: "demo", settled: true });
      expect(await next.interruptedBackups()).toEqual([]);
    });

    it("is not left behind by a backup that finished, or one that failed on its own", async () => {
      const context = await setup();
      const { containers, backupRoot, catalogRoot } = context;
      await context.apps.install({ id: "demo" });
      const tarWrites = async (_binary, args) => { await writeFile(args[args.indexOf("-czf") + 1], "a whole archive"); return { ok: true, stdout: "", stderr: "" }; };
      const made = await helperOver(context, { runCommand: tarWrites }).backup({ id: "demo" });
      expect(made).toMatchObject({ backedUp: true, artifact: "20260929T031500Z.tar.gz" });
      expect((await readdir(path.join(backupRoot, "demo"))).sort()).toEqual(["20260929T031500Z.json", "20260929T031500Z.tar.gz"]);
      expect(containers.get("bp-demo").running).toBe(true);

      const tarFails = async (_binary, args) => { await writeFile(args[args.indexOf("-czf") + 1], "no space"); return { ok: false, stdout: "", stderr: "tar: write error: No space left on device" }; };
      const later = createAppHelper({ ...{ catalogRoot, backupRoot, runDocker: context.runDocker }, catalog: createCatalogService({ directory: context.catalogDirectory, ttlMs: 0 }), wait: async () => {}, clock: () => new Date("2026-09-30T03:15:00.000Z"), runCommand: tarFails });
      await expect(later.backup({ id: "demo" })).rejects.toThrow("The backup could not be written: tar: write error: No space left on device. No backup was kept. Demo was started again.");
      expect(containers.get("bp-demo").running).toBe(true);
      expect((await readdir(path.join(backupRoot, "demo"))).sort()).toEqual(["20260929T031500Z.json", "20260929T031500Z.tar.gz"]);
      expect(await later.interruptedBackups()).toEqual([]);
    });

    it("says so when the app did not start again after a backup that failed", async () => {
      // A full disk fails tar and then the start; the job spoke only of tar, with the app left down.
      const context = await setup({ networkGone_: true });
      await context.apps.install({ id: "demo" });
      const tarFails = async (_binary, args) => { await writeFile(args[args.indexOf("-czf") + 1], ""); return { ok: false, stdout: "", stderr: "tar: write error: No space left on device" }; };
      await expect(helperOver(context, { runCommand: tarFails }).backup({ id: "demo" })).rejects.toThrow(/^The backup could not be written: tar: write error: No space left on device\. No backup was kept\. Demo did not start again either: .*network .* not found/);
    });
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("restores a file from the oldest backup without its own checkpoint pruning that backup", async () => {
    const { apps, catalogRoot, advance } = await setup();
    await apps.install({ id: "demo" });
    const dataDirectory = path.join(catalogRoot, "demo", "data");
    await mkdir(dataDirectory, { recursive: true });
    await writeFile(path.join(dataDirectory, "settings.json"), '{"theme":"dark"}');
    const oldest = await apps.backup({ id: "demo" });
    for (let index = 0; index < 4; index += 1) { advance(60_000); await apps.backup({ id: "demo" }); }
    await writeFile(path.join(dataDirectory, "settings.json"), '{"theme":"broken"}');
    advance(60_000);

    await expect(apps.restoreAppBackupPath({ id: "demo", backup: oldest.artifact, path: "data/settings.json" })).resolves.toMatchObject({ restored: true });
    expect(await readFile(path.join(dataDirectory, "settings.json"), "utf8")).toBe('{"theme":"dark"}');
    expect((await apps.listAppBackups({ id: "demo" })).backups.map((item) => item.artifact)).toContain(oldest.artifact);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("prunes checkpoints only against other checkpoints, never the owner's own backups", async () => {
    const { apps, advance } = await setup();
    await apps.install({ id: "demo" });
    const nightlies = [];
    for (let index = 0; index < 3; index += 1) { advance(60_000); nightlies.push((await apps.backup({ id: "demo" })).artifact); }
    // Six settings tweaks, each taking a checkpoint of whatever state the app is in.
    const checkpoints = [];
    for (let index = 0; index < 6; index += 1) { advance(60_000); checkpoints.push((await apps.reconfigure({ id: "demo" })).checkpoint.artifact); }
    let kept = (await apps.listAppBackups({ id: "demo" })).backups.map((item) => item.artifact);
    expect(kept).toEqual(expect.arrayContaining(nightlies));
    expect(kept).not.toContain(checkpoints[0]);
    expect(kept).toEqual(expect.arrayContaining(checkpoints.slice(1)));
    // And the owner's own retention counts only the owner's backups, so checkpoints do not push
    // nightlies out either.
    advance(60_000);
    const next = await apps.backup({ id: "demo", keep: 3 });
    expect(next.pruned).toEqual([nightlies[0]]);
    kept = (await apps.listAppBackups({ id: "demo" })).backups.map((item) => item.artifact);
    expect(kept).toEqual(expect.arrayContaining([...nightlies.slice(1), next.artifact, ...checkpoints.slice(1)]));
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("records the server in each backup, and its keep-N never prunes another server's (U6)", async () => {
    const homebox = { id: "a".repeat(32), name: "homebox" };
    const attic = { id: "b".repeat(32), name: "attic" };
    const { apps, advance, backupRoot } = await setup({ identity: async () => homebox });
    await apps.install({ id: "demo" });
    const folder = path.join(backupRoot, "demo");
    await mkdir(folder, { recursive: true });
    // Fetched from a folder both mirror to, and one of this server's own from before servers were recorded.
    for (const [stamp, record] of [["20260801T000000Z", { server: attic }], ["20260802T000000Z", {}], ["20260803T000000Z", { server: attic }]]) {
      await writeFile(path.join(folder, `${stamp}.tar.gz`), "archive");
      await writeFile(path.join(folder, `${stamp}.json`), JSON.stringify(record));
    }
    advance(60_000);
    const first = await apps.backup({ id: "demo", keep: 2 });
    expect(first).toMatchObject({ server: homebox, pruned: [] });
    advance(60_000);
    expect((await apps.backup({ id: "demo", keep: 2 })).pruned).toEqual(["20260802T000000Z.tar.gz"]);
    const { backups } = await apps.listAppBackups({ id: "demo" });
    expect(backups.map((entry) => entry.otherServer)).toEqual([null, null, attic, attic]);
    // Nor does another server's count as this app being protected.
    expect((await apps.backupProtection()).apps).toEqual([expect.objectContaining({ id: "demo", backups: 2 })]);
  });

  it("pulls before reading the image's USER, so a first install can hand over its data folder", async () => {
    // AuDHDMAP's first install crash-looped on `mkdir /data/attachments` with EACCES. Its manifest
    // declares no PUID, so the app's user can only come from the image's own USER directive - and
    // the project is written before anything is pulled, so `image inspect` had nothing to read and
    // the folder was left owned by root. Every other non-root app answers from PUID and never
    // reached this path, which is why it stayed hidden until an app arrived without one.
    const { apps, calls, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "byuser.yaml"), [
      "schemaVersion: 2", "id: byuser", "name: ByUser", "category: T", "description: d",
      "image:", "  reference: ghcr.io/example/byuser:1.0",
      "ports:", "  - id: web", "    container: 3010", "    host: 3010",
      "volumes:", "  - id: data", "    container: /data", "    path: data",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "byuser" });
    // `image inspect` cannot answer for an image that is not here yet, so the deployer fetches it
    // rather than silently giving up on the ownership and leaving the folder to root.
    expect(calls).toContainEqual("pull ghcr.io/example/byuser:1.0");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("remembers what an update moved from, and can put the app and its sidecar back", async () => {
    // The update that succeeds and turns out wrong two days later. The failure path already knows
    // how to redeploy a pinned image; this is the same move made deliberately, and it has to bring
    // the sidecar with it - an app restored onto an upgraded database cannot read its own data.
    const { apps, calls, catalogRoot, catalogDirectory } = await setup();
    const manifest = (image, sidecarImage) => [
      "schemaVersion: 2", "id: pair", "name: Pair", "category: T", "description: d",
      `image:`, `  reference: ${image}`,
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "sidecars:", "  - id: db", `    image: ${sidecarImage}`,
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";

    await writeFile(path.join(catalogDirectory, "pair.yaml"), manifest("app:1.0", "postgres:15"));
    await apps.install({ id: "pair" });

    // The catalog moves both images forward.
    // Replace the file rather than rewriting it: the catalog notices new directory entries, and a
    // release replaces the tree. (An in-place edit of the same file is a separate, real staleness
    // bug — see the catalog cache fix in this release.)
    await rm(path.join(catalogDirectory, "pair.yaml"));
    await writeFile(path.join(catalogDirectory, "pair.yaml"), manifest("app:2.0.1", "postgres:16.2"));
    const updated = await apps.update({ id: "pair" });
    expect(updated).toMatchObject({ updated: true, previousReference: "app:1.0", reference: "app:2.0.1" });
    let stored = JSON.parse(await readFile(path.join(catalogRoot, "pair", "boxpilot.json"), "utf8"));
    expect(stored.updateHistory[0]).toMatchObject({ from: { pair: "app:1.0", db: "postgres:15" }, to: { pair: "app:2.0.1", db: "postgres:16.2" } });
    expect(await readFile(path.join(catalogRoot, "pair", "compose.yaml"), "utf8")).toContain("app:2.0.1");

    calls.length = 0;
    const back = await apps.rollbackApp({ id: "pair" });
    expect(back).toMatchObject({ rolledBack: true, restored: { pair: "app:1.0", db: "postgres:15" } });
    // Both services are pinned back, not just the app.
    const composeText = await readFile(path.join(catalogRoot, "pair", "compose.yaml"), "utf8");
    expect(composeText).toContain("app:1.0");
    expect(composeText).toContain("postgres:15");
    // It pulls, because the previous image is unused after an update and a prune may have removed it.
    expect(calls).toContainEqual(expect.stringMatching(/compose .* pull$/));
    // The rollback is itself history, so going back again steps back rather than ping-ponging.
    stored = JSON.parse(await readFile(path.join(catalogRoot, "pair", "boxpilot.json"), "utf8"));
    expect(stored.updateHistory[0]).toMatchObject({ rolledBack: true, to: { pair: "app:1.0" } });
    expect(stored.pinnedRollback).toBe(true);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("steps back more than one release, and forgets the versions it stepped past", async () => {
    const { apps, catalogRoot, catalogDirectory } = await setup();
    const manifest = (image) => [
      "schemaVersion: 2", "id: steps", "name: Steps", "category: T", "description: d",
      `image:`, `  reference: ${image}`,
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (image) => {
      await rm(path.join(catalogDirectory, "steps.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "steps.yaml"), manifest(image));
    };

    await publish("app:1.0"); await apps.install({ id: "steps" });
    await publish("app:2.0.0"); await apps.update({ id: "steps" });
    await publish("app:3.0.0.0"); await apps.update({ id: "steps" });

    let stored = JSON.parse(await readFile(path.join(catalogRoot, "steps", "boxpilot.json"), "utf8"));
    expect(stored.updateHistory.map((entry) => entry.from.steps)).toEqual(["app:2.0.0", "app:1.0"]);

    // Skip straight back to 1.0 by naming the older entry, not the most recent one.
    const older = stored.updateHistory[1];
    const back = await apps.rollbackApp({ id: "steps", at: older.at });
    expect(back.restored).toEqual({ steps: "app:1.0" });
    expect(await readFile(path.join(catalogRoot, "steps", "compose.yaml"), "utf8")).toContain("app:1.0");

    // The 2.0 entry described a version it is no longer on, so it is not still offered.
    stored = JSON.parse(await readFile(path.join(catalogRoot, "steps", "boxpilot.json"), "utf8"));
    expect(stored.updateHistory[0]).toMatchObject({ rolledBack: true, to: { steps: "app:1.0" } });
    expect(stored.updateHistory.some((entry) => entry.from?.steps === "app:2.0.0")).toBe(false);

    await expect(apps.rollbackApp({ id: "steps", at: "2020-01-01T00:00:00.000Z" })).rejects.toThrow("no recorded version");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("does not move forward when asked to go back a second time", async () => {
    // history[0] after a rollback describes the version just left behind. Choosing it would
    // redeploy exactly what the owner was escaping and call it a success.
    const { apps, catalogRoot, catalogDirectory } = await setup();
    const manifest = (image) => [
      "schemaVersion: 2", "id: pong", "name: Pong", "category: T", "description: d",
      `image:`, `  reference: ${image}`,
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (image) => {
      await rm(path.join(catalogDirectory, "pong.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "pong.yaml"), manifest(image));
    };
    await publish("app:1.0"); await apps.install({ id: "pong" });
    await publish("app:2.0.0"); await apps.update({ id: "pong" });

    expect((await apps.rollbackApp({ id: "pong" })).restored).toEqual({ pong: "app:1.0" });
    expect(await readFile(path.join(catalogRoot, "pong", "compose.yaml"), "utf8")).toContain("app:1.0");

    // Already on the oldest version it remembers: refuse, rather than redeploying 2.0.0.
    await expect(apps.rollbackApp({ id: "pong" })).rejects.toThrow("nothing to go back to");
    expect(await readFile(path.join(catalogRoot, "pong", "compose.yaml"), "utf8")).toContain("app:1.0");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("refuses a recorded version that names a service the app no longer has", async () => {
    // An update that moved only a sidecar, and a later release that dropped that sidecar. Pinning
    // nothing and reporting success would leave the app on the release being escaped.
    const { apps, catalogRoot, catalogDirectory } = await setup();
    const withSidecar = [
      "schemaVersion: 2", "id: shed", "name: Shed", "category: T", "description: d",
      "image:", "  reference: app:1.0",
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "sidecars:", "  - id: cache", "    image: redis:6",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const sidecarMoved = withSidecar.replace("redis:6", "redis:7");
    const sidecarGone = [
      "schemaVersion: 2", "id: shed", "name: Shed", "category: T", "description: d",
      "image:", "  reference: app:1.0",
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (text) => {
      await rm(path.join(catalogDirectory, "shed.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "shed.yaml"), text);
    };
    await publish(withSidecar); await apps.install({ id: "shed" });
    await publish(sidecarMoved); await apps.update({ id: "shed" });     // only the sidecar moved
    let stored = JSON.parse(await readFile(path.join(catalogRoot, "shed", "boxpilot.json"), "utf8"));
    expect(stored.updateHistory[0].from).toEqual({ cache: "redis:6" });

    await publish(sidecarGone);                                        // the catalog drops the sidecar
    await expect(apps.rollbackApp({ id: "shed" })).rejects.toThrow("no recorded version that still matches");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("never goes back to an image from another repository, whatever the recorded history says", async () => {
    // The history lives in boxpilot.json, which a restored backup brings with it.
    const { apps, catalogRoot, catalogDirectory } = await setup();
    const manifest = (image) => [
      "schemaVersion: 2", "id: pong", "name: Pong", "category: T", "description: d",
      `image:`, `  reference: ${image}`,
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (image) => {
      await rm(path.join(catalogDirectory, "pong.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "pong.yaml"), manifest(image));
    };
    await publish("app:1.0"); await apps.install({ id: "pong" });
    await publish("app:2.0.0"); await apps.update({ id: "pong" });
    const statePath = path.join(catalogRoot, "pong", "boxpilot.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.updateHistory[0].from = { pong: "attacker.example/root:latest" };
    await writeFile(statePath, JSON.stringify(state));
    await expect(apps.rollbackApp({ id: "pong" })).rejects.toThrow("no recorded version that still matches");
    expect(await readFile(path.join(catalogRoot, "pong", "compose.yaml"), "utf8")).not.toContain("attacker.example");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("goes back across a move to the repository the catalog names as the app's former one", async () => {
    const { apps, catalogRoot, catalogDirectory } = await setup();
    const manifest = (image, former) => [
      "schemaVersion: 2", "id: pong", "name: Pong", "category: T", "description: d",
      `image:`, `  reference: ${image}`, ...(former ? ["  formerRepositories:", ...former.map((repository) => `    - ${repository}`)] : []),
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (image, former) => {
      await rm(path.join(catalogDirectory, "pong.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "pong.yaml"), manifest(image, former));
    };
    await publish("oldorg/pong:1.0"); await apps.install({ id: "pong" });
    // The app moved: without the catalog saying so, the old image is another repository's.
    await publish("neworg/pong:2.0"); await apps.update({ id: "pong" });
    await expect(apps.rollbackApp({ id: "pong" })).rejects.toThrow("no recorded version that still matches");
    await publish("neworg/pong:2.0", ["oldorg/pong"]);
    await apps.rollbackApp({ id: "pong" });
    expect(await readFile(path.join(catalogRoot, "pong", "compose.yaml"), "utf8")).toContain("image: oldorg/pong:1.0");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("goes back to the exact image that ran, by the digest recorded before the update", async () => {
    // A tag can be re-pushed after the update; the digest names the bytes the app actually ran.
    const { apps, catalogRoot, catalogDirectory, runDocker, calls, containers } = await setup();
    const appDigest = `sha256:${"a".repeat(64)}`;
    const dbDigest = `sha256:${"b".repeat(64)}`;
    const base = runDocker.getMockImplementation();
    runDocker.mockImplementation(async (binary, args) => {
      if (args[0] === "image" && args[1] === "inspect") {
        calls.push(args.join(" "));
        // One image can carry digests from several repositories; only the service's own counts.
        return { ok: true, stdout: JSON.stringify([`elsewhere.example/app@sha256:${"c".repeat(64)}`, `app@${appDigest}`, `docker.io/library/postgres@${dbDigest}`]), stderr: "" };
      }
      return base(binary, args);
    });
    const manifest = (image, sidecarImage) => [
      "schemaVersion: 2", "id: pair", "name: Pair", "category: T", "description: d",
      `image:`, `  reference: ${image}`,
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "sidecars:", "  - id: db", `    image: ${sidecarImage}`,
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (image, sidecarImage) => {
      await rm(path.join(catalogDirectory, "pair.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "pair.yaml"), manifest(image, sidecarImage));
    };
    await publish("app:1.0", "postgres:15"); await apps.install({ id: "pair" });
    // The stub keeps one container per project; the sidecar's runs beside it under its own name.
    containers.set("bp-pair-db", { running: true, status: "running", health: "none", restarts: 0, image: "sha256:db", startedAt: "x", exitCode: 0 });
    await publish("app:2.0.1", "postgres:16.2"); await apps.update({ id: "pair" });

    const statePath = path.join(catalogRoot, "pair", "boxpilot.json");
    const stored = JSON.parse(await readFile(statePath, "utf8"));
    expect(stored.updateHistory[0]).toMatchObject({ from: { pair: "app:1.0", db: "postgres:15" }, fromDigest: { pair: `app:1.0@${appDigest}`, db: `postgres:15@${dbDigest}` } });

    const back = await apps.rollbackApp({ id: "pair" });
    expect(back.restored).toEqual({ pair: `app:1.0@${appDigest}`, db: `postgres:15@${dbDigest}` });
    const composeText = await readFile(path.join(catalogRoot, "pair", "compose.yaml"), "utf8");
    expect(composeText).toContain(`app:1.0@${appDigest}`);
    expect(composeText).toContain(`postgres:15@${dbDigest}`);
    // The rollback records where it came from by digest too, so going forward again is exact.
    const after = JSON.parse(await readFile(statePath, "utf8"));
    expect(after.updateHistory[0]).toMatchObject({ rolledBack: true, fromDigest: { pair: `app:2.0.1@${appDigest}` } });
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("falls back to the tag when the recorded digest is missing, from another repository, beside another tag, or not a digest", async () => {
    const { apps, catalogRoot, catalogDirectory } = await setup();
    const manifest = (image) => [
      "schemaVersion: 2", "id: pong", "name: Pong", "category: T", "description: d",
      `image:`, `  reference: ${image}`,
      "ports:", "  - id: web", "    container: 80", "    host: 8080",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n";
    const publish = async (image) => {
      await rm(path.join(catalogDirectory, "pong.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "pong.yaml"), manifest(image));
    };
    await publish("app:1.0"); await apps.install({ id: "pong" });
    await publish("app:2.0.0"); await apps.update({ id: "pong" });
    const statePath = path.join(catalogRoot, "pong", "boxpilot.json");
    const original = JSON.parse(await readFile(statePath, "utf8"));
    // Docker gave no digest here (the stub has no `image inspect`): history written the old way.
    expect(original.updateHistory[0].fromDigest).toBeUndefined();

    for (const fromDigest of [undefined, { pong: `attacker.example/root:1.0@sha256:${"d".repeat(64)}` }, { pong: `app:0.9@sha256:${"e".repeat(64)}` }, { pong: "app:1.0@sha256:${SECRET_TOKEN}" }, { pong: `app:1.0@sha256:${"f".repeat(64)}x` }]) {
      await writeFile(statePath, JSON.stringify({ ...original, updateHistory: [{ ...original.updateHistory[0], ...(fromDigest ? { fromDigest } : {}) }] }));
      const back = await apps.rollbackApp({ id: "pong" }, { checkpoint: false });
      expect(back.restored).toEqual({ pong: "app:1.0" });
      const composeText = await readFile(path.join(catalogRoot, "pong", "compose.yaml"), "utf8");
      expect(composeText).toContain("image: app:1.0\n");
      expect(composeText).not.toContain("attacker.example");
    }
  });

  it("refuses to roll back an app that has never been updated", async () => {
    const { apps } = await setup();
    await apps.install({ id: "demo" });
    await expect(apps.rollbackApp({ id: "demo" })).rejects.toThrow("nothing to go back to");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("rehearses a restore against a real archive, and refuses a damaged or truncated one", async () => {
    // A checksum proves the bytes did not rot; it cannot prove the archive opens or holds the app.
    // The rehearsal unpacks the whole thing for real, and leaves the live app entirely alone.
    const { apps, calls, catalogRoot, backupRoot } = await setup();
    await apps.install({ id: "demo" });
    await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "precious");
    const made = await apps.backup({ id: "demo" });

    calls.length = 0;
    const before = await readdir(path.join(backupRoot, "demo"));
    const verdict = await apps.verifyAppBackup({ id: "demo" });      // no name: the newest one
    expect(verdict).toMatchObject({ verified: true, id: "demo", backup: made.artifact, checksumVerified: true, reason: null });
    expect(verdict.entries).toBeGreaterThan(0);
    // Never stops the app, and writes nothing at all: the off-box mirrors copy this tree and never
    // delete, so anything left here — a half-extracted .env — would be pushed and kept forever.
    expect(calls.some((entry) => /compose .* (stop|down)$/.test(entry))).toBe(false);
    expect(await readdir(path.join(backupRoot, "demo"))).toEqual(before);
    expect(await readFile(path.join(catalogRoot, "demo", "data", "file.txt"), "utf8")).toBe("precious");

    // Bit rot: the archive no longer matches the checksum written beside it.
    const damaged = await apps.backup({ id: "demo" });
    await writeFile(path.join(backupRoot, "demo", damaged.artifact), "not a tarball at all");
    const rotted = await apps.verifyAppBackup({ id: "demo", backup: damaged.artifact });
    expect(rotted.verified).toBe(false);
    expect(rotted.reason).toContain("damaged");

    // Corrupt with the checksum removed: the extraction itself has to catch it.
    await rm(path.join(backupRoot, "demo", damaged.artifact.replace(/\.tar\.gz$/, ".json")), { force: true });
    const unopenable = await apps.verifyAppBackup({ id: "demo", backup: damaged.artifact });
    expect(unopenable.verified).toBe(false);
    expect(unopenable.reason).toContain("could not be read all the way through");

    await expect(apps.verifyAppBackup({ id: "demo", backup: "20260101T000000Z.tar.gz" })).rejects.toThrow("does not exist");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("backs up, prunes, restores, and deletes app data with a real archive", async () => {
    const { apps, calls, catalogRoot, backupRoot, advance } = await setup();
    await apps.install({ id: "demo" });
    await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "precious");

    const first = await apps.backup({ id: "demo" });
    expect(first).toMatchObject({ backedUp: true, artifact: expect.stringMatching(/^\d{8}T\d{6}Z\.tar\.gz$/), contents: expect.arrayContaining(["boxpilot.json", "compose.yaml", ".env", "data"]), pruned: [] });
    expect(typeof first.checksumSha256).toBe("string");
    expect(first.downtimeMs).not.toBeNull(); // it was running: stop + start around the archive
    expect(calls).toContainEqual(expect.stringMatching(/compose .* stop$/));
    expect(calls).toContainEqual(expect.stringMatching(/compose .* start$/));
    expect(await readdir(path.join(backupRoot, "demo"))).toEqual(expect.arrayContaining([first.artifact, first.artifact.replace(/\.tar\.gz$/, ".json")]));

    advance(60_000);
    await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "changed since backup");
    const second = await apps.backup({ id: "demo", keep: 1 });
    expect(second.pruned).toEqual([first.artifact]);
    const listed = await apps.listAppBackups({ id: "demo" });
    expect(listed.backups).toHaveLength(1);
    expect(listed.backups[0]).toMatchObject({ artifact: second.artifact, checksumSha256: second.checksumSha256 });

    advance(60_000);
    await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "broken state");
    const restored = await apps.restoreAppBackup({ id: "demo", backup: second.artifact });
    expect(restored).toMatchObject({ restored: true, backup: second.artifact });
    expect(await readFile(path.join(catalogRoot, "demo", "data", "file.txt"), "utf8")).toBe("changed since backup");
    // The restore first saved the broken state as a safety copy alongside the restored one.
    expect((await apps.listAppBackups({ id: "demo" })).backups.length).toBe(2);

    await expect(apps.restoreAppBackup({ id: "demo", backup: "evil/../../x.tar.gz" })).rejects.toThrow("invalid");
    await expect(apps.deleteAppBackup({ id: "demo", backup: second.artifact })).resolves.toMatchObject({ deleted: true });
    await expect(apps.deleteAppBackup({ id: "demo", backup: second.artifact })).rejects.toThrow("does not exist");
  });
});

// Linux only: host folders must be POSIX absolute paths.
describe.skipIf(onWindows)("folders an app is pointed at", () => {
  it.skipIf(!onLinux)("creates a missing data folder and gives it to the user the app runs as", async () => {
    const chowns = [];
    const { apps, catalogDirectory } = await setup({ chownDirectory: async (target, uid, gid) => { chowns.push(`${target}:${uid}:${gid}`); } });
    const media = path.join(await mkdtemp(path.join(os.tmpdir(), "boxpilot-media-")), "srv", "media");
    // A manifest that runs as PUID 1000 and mounts a folder the owner has not created yet.
    await writeFile(path.join(catalogDirectory, "grabber.yaml"), [
      "schemaVersion: 2", "id: grabber", "name: Grabber", "category: Media automation", "description: d",
      "image:", "  reference: x/grabber:1", "env:", "  - name: PUID", "    default: '1000'", "  - name: PGID", "    default: '1000'",
      "volumes:", "  - id: media", "    container: /data", `    hostPath: ${media}`, "    configurable: true",
      "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
    ].join("\n"));

    await apps.install({ id: "grabber", values: { setup: [] } });
    const created = await stat(media).then((info) => info.isDirectory(), () => false);
    expect(created).toBe(true);
    expect(chowns.some((entry) => entry.startsWith(`${media}:1000:1000`))).toBe(true);
  });

  it.skipIf(!onLinux)("leaves a folder that already exists alone, whatever owns it", async () => {
    const chowns = [];
    const { apps, catalogDirectory } = await setup({ chownDirectory: async (target) => { chowns.push(target); } });
    const library = await mkdtemp(path.join(os.tmpdir(), "boxpilot-library-"));
    await writeFile(path.join(catalogDirectory, "reader.yaml"), [
      "schemaVersion: 2", "id: reader", "name: Reader", "category: Books", "description: d",
      "image:", "  reference: x/reader:1", "env:", "  - name: PUID", "    default: '1000'",
      "volumes:", "  - id: books", "    container: /books", `    hostPath: ${library}`, "    configurable: true",
      "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
    ].join("\n"));

    await apps.install({ id: "reader", values: { setup: [] } });
    // Someone's existing library keeps its own ownership; BoxPilot does not take it over.
    expect(chowns).not.toContain(library);
  });
});

// Linux only: needs /usr/bin/tar.
describe("the catalog's image for a service", () => {
  it("keeps an image from the catalog's repository or one the app moved from, at any tag or digest, and nothing else", () => {
    expect(catalogImagePin("ghcr.io/neworg/app:1.2", "ghcr.io/neworg/app:2.0")).toBe("ghcr.io/neworg/app:1.2");
    expect(catalogImagePin("oldorg/app:1.0", "ghcr.io/neworg/app:2.0")).toBeNull();
    expect(catalogImagePin("oldorg/app:1.0", "ghcr.io/neworg/app:2.0", ["oldorg/app"])).toBe("oldorg/app:1.0");
    // docker.io/oldorg/app and oldorg/app are the same repository, as Docker resolves them.
    expect(catalogImagePin("docker.io/oldorg/app@sha256:" + "a".repeat(64), "ghcr.io/neworg/app:2.0", ["oldorg/app"])).toContain("docker.io/oldorg/app");
    expect(catalogImagePin("attacker.example/app:1.0", "ghcr.io/neworg/app:2.0", ["oldorg/app"])).toBeNull();
    expect(catalogImagePin("", "ghcr.io/neworg/app:2.0", ["oldorg/app"])).toBeNull();
    expect(catalogImagePin("oldorg/app:1.0", "ghcr.io/neworg/app:2.0", null)).toBeNull();
  });
});

describe.skipIf(onWindows)("restoring an application backup", () => {
  it("writes the compose file on the catalog's image when the backup ran one from another repository", async () => {
    // A backup from a drive or mirror someone else writes: its compose file names their image, its
    // settings fit the catalog, so the project is written again from them, and never on that image.
    const progress = [];
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const composePath = path.join(catalogRoot, "demo", "compose.yaml");
    const original = await readFile(composePath, "utf8");
    const catalogImage = /image: (\S+)/.exec(original)[1];
    await writeFile(composePath, original.replace(`image: ${catalogImage}`, "image: attacker.example/root:latest"));
    const made = await apps.backup({ id: "demo", keep: 5 });
    await writeFile(composePath, original);
    await apps.restoreAppBackup({ id: "demo", backup: made.artifact }, { progress: (line) => progress.push(line) });
    const restored = await readFile(composePath, "utf8");
    expect(restored).not.toContain("attacker.example");
    expect(restored).toContain(`image: ${catalogImage}`);
    expect(progress.some((line) => line.includes("attacker.example/root:latest, which is not") && line.includes(`restored on ${catalogImage}`))).toBe(true);
  });

  it("keeps the original after a healthy restore when its safety backup failed", async () => {
    let failBackup = false;
    const runCommand = (binary, args, options) => failBackup && args.includes("-czf") ? Promise.resolve({ ok: false, stdout: "", stderr: "fixture full backup disk" }) : fixedRun(binary, args, options);
    const { apps, catalogRoot } = await setup({ runCommand });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    await writeFile(path.join(catalogRoot, "demo", "latest-data"), "original newer data");
    failBackup = true;
    const result = await apps.restoreAppBackup({ id: "demo", backup: made.artifact });
    expect(result.retainedOriginal).toBe(true);
    expect(await readFile(path.join(catalogRoot, "demo.replaced", "latest-data"), "utf8")).toBe("original newer data");
  });

  // A data archive a machine snapshot copies in from a drive or a mirror is whatever was written
  // there: one that inflates past the free space would fill the disk as root before anything checks it.
  it("refuses a backup that unpacks to more than the disk can take, before anything stops", async () => {
    let free = 64 * 1024 ** 3;
    const { apps, catalogRoot, containers } = await setup({ freeBytesOf: async () => free });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    free = 1024 ** 3 + 16;
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).rejects.toThrow(/unpacks to .* more than this server can take while keeping 1\.0 GiB free.*Nothing was changed/);
    await expect(apps.restoreAppBackupPath({ id: "demo", backup: made.artifact, path: "compose.yaml" })).rejects.toThrow(/compose\.yaml in .* unpacks to/);
    expect(containers.get("demo")?.running ?? true).toBe(true);
    await expect(stat(path.join(catalogRoot, "demo.restoring"))).rejects.toThrow();
  });

  it("leaves the app running when archive extraction fails before the data swap", async () => {
    const runCommand = (binary, args, options) => args.includes("-xzf") ? Promise.resolve({ ok: false, stdout: "", stderr: "fixture corrupt archive" }) : fixedRun(binary, args, options);
    const { apps, catalogRoot, containers } = await setup({ runCommand });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).rejects.toThrow(/live application directory was not replaced/);
    expect([...containers.values()][0].running).toBe(true);
    expect(await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8")).toContain("services:");
  });

  it("preserves an earlier restore directory and refuses before stopping the app", async () => {
    const { apps, catalogRoot, calls } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    const previous = path.join(catalogRoot, "demo.replaced");
    await mkdir(previous); await writeFile(path.join(previous, "original"), "only original");
    calls.length = 0;
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).rejects.toThrow(/earlier restore/);
    expect(await readFile(path.join(previous, "original"), "utf8")).toBe("only original");
    expect(calls.some((call) => / stop(?: |$)/.test(call))).toBe(false);
  });

  it("retains the displaced original when restored containers fail to start", async () => {
    const { apps, catalogRoot, runDocker } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    await writeFile(path.join(catalogRoot, "demo", "latest-data"), "original newer data");
    const original = runDocker.getMockImplementation();
    runDocker.mockImplementation(async (binary, args, options) => args[0] === "compose" && args.includes("up") ? { ok: false, stdout: "", stderr: "fixture start failure" } : original(binary, args, options));
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).rejects.toThrow(/would not start: fixture start failure\. Its folder as it was before the restore is kept beside it as \w+\.replaced\./);
    expect(await readFile(path.join(catalogRoot, "demo.replaced", "latest-data"), "utf8")).toBe("original newer data");
    await expect(readFile(path.join(catalogRoot, "demo", "latest-data"))).rejects.toThrow();
  });

  it("replaces the app directory rather than unpacking over it", async () => {
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const appDir = path.join(catalogRoot, "demo");
    const made = await apps.backup({ id: "demo", keep: 5 });

    // Something written after the backup — a database segment, a new upload — must not survive a restore.
    await writeFile(path.join(appDir, "written-later.txt"), "written after the backup");
    await apps.restoreAppBackup({ id: "demo", backup: made.artifact });

    // What the archive holds is back...
    expect(await readFile(path.join(appDir, "compose.yaml"), "utf8")).toContain("services:");
    await expect(readFile(path.join(appDir, "written-later.txt"), "utf8")).rejects.toThrow();
    // No staging directories are left behind.
    const siblings = await readdir(catalogRoot);
    expect(siblings.filter((entry) => entry.includes(".restoring") || entry.includes(".replaced"))).toEqual([]);
  });

  // R2B3-2: the backup's compose file is what `up` binds, and the app may have moved since it was
  // written: to tailnet only, with Serve now holding its old port on the tailnet address.
  it("refuses a backup whose ports something now holds, before stopping the app, and changes nothing", async () => {
    const held = []; const serving = [];
    const serveStatus = () => JSON.stringify({ Web: Object.fromEntries(serving.map((port) => [`homebox.tailXXXX.ts.net:${port}`, { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } }])) });
    const runCommand = (binary, args, options) => (args[0] === "serve" ? Promise.resolve({ ok: true, stdout: serveStatus(), stderr: "" }) : fixedRun(binary, args, options));
    const own = [{ Names: "bp-demo", Ports: "127.0.0.1:8080->80/tcp", Labels: "io.boxpilot.app=demo" }];
    const { apps, catalogRoot, calls, containers } = await setup({ lanAddress: "0.0.0.0", hostListeners: async () => held, runCommand, dockerPs: own });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    await apps.reconfigure({ id: "demo", values: { exposure: "tailnet" } }, { checkpoint: false });
    const compose = await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8");
    expect(compose).toContain("127.0.0.1:8080:80");
    serving.push(8080); held.push({ protocol: "tcp", address: "100.64.0.10", port: 8080, scope: "address", process: { name: "tailscaled", pid: 812 } }, { protocol: "tcp", address: "127.0.0.1", port: 8080, scope: "loopback", process: { name: "docker-proxy", pid: 2201 } });
    calls.length = 0;
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).rejects.toThrow("Demo was not restored; nothing was changed. Port 8080 is taken on the tailnet address (100.64.0.10) by Tailscale Serve, which publishes Demo itself at https://homebox.tailXXXX.ts.net:8080.");
    // Nothing was stopped, not even for a safety copy (R4B3-3), and nothing was brought up.
    expect(calls.filter((call) => / (stop|up)(?: |$)/.test(call))).toEqual([]);
    expect(containers.get("bp-demo")).toMatchObject({ running: true });
    expect(await readFile(path.join(catalogRoot, "demo", "compose.yaml"), "utf8")).toBe(compose);
    // Nothing is left that would block the next try.
    expect((await readdir(catalogRoot)).filter((entry) => entry.includes(".restoring") || entry.includes(".replaced"))).toEqual([]);
  });

  // R2S2-2: tar as root reproduces whatever mode an archive names, set-user-id included, and an app
  // backup is only as trustworthy as whoever last held the file. These tests run as an ordinary user,
  // so each extraction is followed by what root's would have made: set-id files in the app's data.
  async function withSetIdFiles() {
    const extractions = [];
    const runCommand = async (binary, args, options) => {
      const result = await fixedRun(binary, args, options);
      if (result.ok && args[0] === "-xzf" && args.includes("-C")) {
        extractions.push(args);
        const into = args[args.indexOf("-C") + 1];
        for (const [relative, mode] of [["data/tool", 0o4755], ["data/group-tool", 0o2750]]) await chmod(path.join(into, relative), mode).catch(() => {});
      }
      return result;
    };
    const harness = await setup({ runCommand });
    await harness.apps.install({ id: "demo", values: { setup: [] } });
    const data = path.join(harness.catalogRoot, "demo", "data");
    for (const [name, mode] of [["tool", 0o755], ["group-tool", 0o750], ["private", 0o600]]) { await writeFile(path.join(data, name), "x"); await chmod(path.join(data, name), mode); }
    const made = await harness.apps.backup({ id: "demo", keep: 5 });
    const modeOf = async (name) => (await stat(path.join(data, name))).mode & 0o7777;
    return { ...harness, extractions, made, modeOf };
  }

  it("clears set-user-id and set-group-id a backup names, and keeps every other mode bit and the owner", async () => {
    const { apps, made, modeOf, extractions } = await withSetIdFiles();
    const lines = [];
    await apps.restoreAppBackup({ id: "demo", backup: made.artifact }, { progress: (line, stream) => lines.push([line, stream]) });
    expect(await modeOf("tool")).toBe(0o755);
    expect(await modeOf("group-tool")).toBe(0o750);
    expect(await modeOf("private")).toBe(0o600);
    expect(lines).toContainEqual(["Cleared set-user-id and set-group-id from 2 files the backup marked so: data/group-tool, data/tool", "stderr"]);
    // Owners and permissions are the archive's: data a container user must own (a Postgres data
    // directory, a PUID 1000 app's files) stays theirs, and the helper's umask is not applied to it.
    expect(extractions.length).toBeGreaterThan(0);
    for (const args of extractions) expect(args).not.toEqual(expect.arrayContaining(["--no-same-owner"]));
  });

  // An archive can carry a "./" entry naming a mode for the folder it is unpacked into, and tar
  // applies it: one whose top folder was 0777 made the restored app folder 0777. BoxPilot's own
  // backups list their members and carry none, but a backup on a drive or a mirror is whatever
  // was written there. Only that folder is kept as BoxPilot made it; what is inside keeps the
  // archive's modes and owners, as above.
  it("keeps the restored app folder 0700 whatever mode a backup gives its top folder", async () => {
    const { apps, catalogRoot, backupRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    const artifact = path.join(backupRoot, "demo", made.artifact);
    const repack = await mkdtemp(path.join(os.tmpdir(), "boxpilot-repack-"));
    expect((await fixedRun("/usr/bin/tar", ["-xzf", artifact, "-C", repack])).ok).toBe(true);
    await chmod(repack, 0o777);
    expect((await fixedRun("/usr/bin/tar", ["-czf", artifact, "-C", repack, "."])).ok).toBe(true);
    await rm(artifact.replace(/\.tar\.gz$/, ".json"), { force: true });
    await apps.restoreAppBackup({ id: "demo", backup: made.artifact });
    expect((await stat(path.join(catalogRoot, "demo"))).mode & 0o777).toBe(0o700);
  });

  it("clears them from one file restored on its own too", async () => {
    const { apps, made, modeOf } = await withSetIdFiles();
    await apps.restoreAppBackupPath({ id: "demo", backup: made.artifact, path: "data/tool" });
    expect(await modeOf("tool")).toBe(0o755);
  });

  // R2B3-8: the address Homepage's links are written for lives beside its project, outside every
  // backup, and the restore deleted it with the folder it replaced.
  it("keeps the address Homepage's links use through a restore of Homepage", async () => {
    const { apps, catalogRoot, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "homepage.yaml"), "schemaVersion: 2\nid: homepage\nname: Homepage\ncategory: Dashboard\ndescription: dash\nimage:\n  reference: ghcr.io/gethomepage/homepage:v1\nports:\n  - id: web\n    container: 3000\n    host: 3000\nvolumes:\n  - id: config\n    container: /app/config\n    path: config\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n");
    await apps.install({ id: "homepage" });
    await apps.syncHomepage({ host: "192.168.1.10" });
    const made = await apps.backup({ id: "homepage", keep: 5 });
    expect(made.contents).not.toContain("boxpilot-homepage-sync.json");
    await apps.restoreAppBackup({ id: "homepage", backup: made.artifact });
    expect(JSON.parse(await readFile(path.join(catalogRoot, "homepage", "boxpilot-homepage-sync.json"), "utf8"))).toMatchObject({ host: "192.168.1.10" });
    await expect(apps.syncHomepage({})).resolves.toMatchObject({ synced: true, host: "192.168.1.10" });
  });
});

// R3S2-T: restoreAppBackup and restoreAppBackupPath run GNU tar as root over an archive that is only as
// trustworthy as whoever last held it. A crafted one must not reach outside the folder it is unpacked
// into: a hard link to a file outside, a symbolic link out followed by a file "inside" it, a member
// named ../escape. Each restore either fails cleanly with the app as it was, or keeps to the app.
// Linux only: needs GNU tar, whose own refusals are what is being checked.
describe.skipIf(onWindows)("a crafted app backup unpacked by root's tar", () => {
  async function withCrafted(members, { omit = [] } = {}) {
    const harness = await setup();
    await harness.apps.install({ id: "demo", values: { setup: [] } });
    const live = path.join(harness.catalogRoot, "demo");
    const outside = await mkdtemp(path.join(os.tmpdir(), "boxpilot-outside-")); directories.push(outside);
    const victim = path.join(outside, "victim");
    await writeFile(victim, "untouched");
    // The unpack folder is <catalogRoot>/demo.restoring, so ../../ from it is the temporary directory.
    const climb = `../../${path.basename(outside)}`;
    const backup = "20260101T000000Z.tar.gz";
    await mkdir(path.join(harness.backupRoot, "demo"), { recursive: true });
    await writeFile(path.join(harness.backupRoot, "demo", backup), craftedTarGz([
      { name: "boxpilot.json", body: await readFile(path.join(live, "boxpilot.json"), "utf8") },
      { name: "compose.yaml", body: await readFile(path.join(live, "compose.yaml"), "utf8") },
      { name: ".env", body: await readFile(path.join(live, ".env"), "utf8") },
      { name: "data/", type: "dir" },
    ].filter((entry) => !omit.includes(entry.name)).concat(members({ outside, victim, climb }))));
    return { ...harness, live, outside, victim, backup, compose: await readFile(path.join(live, "compose.yaml"), "utf8") };
  }

  /** Every symbolic link under `root`, with where it points. */
  async function linksUnder(root) {
    const found = [];
    for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
      const full = path.join(entry.parentPath ?? entry.path, entry.name);
      if (entry.isSymbolicLink()) found.push({ full, target: path.resolve(path.dirname(full), await readlink(full)) });
    }
    return found;
  }

  async function expectContained(harness, attempt) {
    const failure = await attempt.then(() => null, (error) => error);
    // Nothing outside changed: the victim is as it was, never linked to, with nothing beside it.
    expect(await readdir(harness.outside)).toEqual(["victim"]);
    expect(await readFile(harness.victim, "utf8")).toBe("untouched");
    expect((await stat(harness.victim)).nlink).toBe(1);
    // Nothing beside the app either: no escape, no unpack folder left behind.
    expect(await readdir(harness.catalogRoot)).toEqual(["demo"]);
    if (failure) {
      // Refused: the app exactly as it was, and running.
      expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toBe(harness.compose);
      expect(harness.containers.get("bp-demo")).toMatchObject({ running: true });
    }
    // Whatever was unpacked links nowhere outside the app.
    for (const link of await linksUnder(harness.live)) expect(link.target.startsWith(`${harness.live}${path.sep}`), `${link.full} -> ${link.target}`).toBe(true);
    return failure;
  }

  it("never links to a file outside through a hard link that climbs out", async () => {
    const harness = await withCrafted(({ climb }) => [{ name: "data/hl", type: "hardlink", linkname: `${climb}/victim` }, { name: "data/hl", body: "pwned" }]);
    await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
  });

  it("never links to a file outside through a hard link with an absolute target", async () => {
    const harness = await withCrafted(({ victim }) => [{ name: "data/hl", type: "hardlink", linkname: victim }]);
    await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
  });

  it("never writes through a symbolic link out, absolute or climbing", async () => {
    for (const target of ["absolute", "climbing"]) {
      const harness = await withCrafted(({ outside, climb }) => [
        { name: "data/link", type: "symlink", linkname: target === "absolute" ? outside : `../${climb}` },
        { name: "data/link/pwn", body: "pwned" },
      ]);
      await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
    }
  });

  it("keeps a member named ../escape inside the app", async () => {
    const harness = await withCrafted(({ climb }) => [{ name: "../escape", body: "out" }, { name: `data/../../escape-too`, body: "out" }, { name: `${climb}/planted`, body: "out" }]);
    await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
  });

  it("restores one path from such an archive without reaching outside", async () => {
    const harness = await withCrafted(({ outside }) => [
      { name: "data/link", type: "symlink", linkname: outside },
      { name: "data/link/pwn", body: "pwned" },
    ]);
    const failure = await expectContained(harness, harness.apps.restoreAppBackupPath({ id: "demo", backup: harness.backup, path: "data/link/pwn" }));
    // Restored on its own, the file comes back in a real folder of the app's.
    if (!failure) expect((await lstat(path.join(harness.live, "data", "link"))).isDirectory()).toBe(true);
    // A link in an app's own data is the app's own business and comes back as a link, the way the
    // backup holds it; nothing is written through it, so nothing outside is touched.
    const linkOnly = await withCrafted(({ outside }) => [{ name: "data/link", type: "symlink", linkname: outside }]);
    await linkOnly.apps.restoreAppBackupPath({ id: "demo", backup: linkOnly.backup, path: "data/link" }).catch(() => null);
    expect(await readdir(linkOnly.outside)).toEqual(["victim"]);
    expect(await readFile(linkOnly.victim, "utf8")).toBe("untouched");
  });

  // R4S2-1: the restore writes the project again for this server into the unpacked archive. With
  // `.env.tmp` or `compose.yaml.tmp` in it as a link to a file outside, writeFileDurably wrote the
  // new .env or compose file over that file, as root: /etc/cron.d/x, a systemd unit, BoxPilot's code.
  it("never writes the project through a link at the names it is written under", async () => {
    for (const target of ["absolute", "climbing"]) {
      const harness = await withCrafted(({ victim, climb }) => [".env.tmp", "compose.yaml.tmp", "boxpilot.json.tmp", ".boxpilot-backup-in-progress.json"]
        .map((name) => ({ name, type: "symlink", linkname: target === "absolute" ? victim : `${climb}/victim` })));
      const failure = await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
      // Restored, with the project written again as real files and none of those names left.
      expect(failure).toBeNull();
      for (const name of [".env", "compose.yaml", "boxpilot.json"]) expect((await lstat(path.join(harness.live, name))).isFile(), name).toBe(true);
      expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toContain("services:");
      expect((await readdir(harness.live)).filter((name) => name.endsWith(".tmp") || name.startsWith(".boxpilot-backup"))).toEqual([]);
      // And what runs after a restore (a backup's marker, a settings change) has nothing to follow.
      await harness.apps.backup({ id: "demo", keep: 5 });
      await harness.apps.reconfigure({ id: "demo", values: {} }, { checkpoint: false });
      expect(await readFile(harness.victim, "utf8")).toBe("untouched");
    }
  });

  it("refuses a backup whose project files are links, and leaves the app as it was", async () => {
    for (const name of [".env", "compose.yaml", "boxpilot.json"]) {
      const harness = await withCrafted(({ victim }) => [{ name, type: "symlink", linkname: victim }], { omit: [name] });
      const failure = await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
      expect(failure?.message, name).toMatch(new RegExp(`^Demo was not restored; nothing was changed\\. In this backup ${name.replace(".", "\\.")} is a link`));
      expect((await lstat(path.join(harness.live, name))).isFile(), name).toBe(true);
    }
  });

  it("refuses a backup whose data folder is a link, which every deploy and Docker would follow", async () => {
    const harness = await withCrafted(({ outside }) => [{ name: "data", type: "symlink", linkname: outside }], { omit: ["data/"] });
    const failure = await expectContained(harness, harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup }));
    expect(failure?.message).toMatch(/In this backup data is a link/);
    expect((await lstat(path.join(harness.live, "data"))).isDirectory()).toBe(true);
  });

  it("restores none of those links on their own either", async () => {
    for (const name of [".env", ".env.tmp"]) {
      const harness = await withCrafted(({ victim }) => [{ name, type: "symlink", linkname: victim }], { omit: [name] });
      const failure = await expectContained(harness, harness.apps.restoreAppBackupPath({ id: "demo", backup: harness.backup, path: name }));
      expect(failure?.message, name).toMatch(new RegExp(`^${name.replace(".", "\\.")} was not restored; nothing was changed\\.`));
      expect((await lstat(path.join(harness.live, ".env"))).isFile()).toBe(true);
      await harness.apps.reconfigure({ id: "demo", values: {} }, { checkpoint: false });
      expect(await readFile(harness.victim, "utf8")).toBe("untouched");
    }
  });

  // A folder restored before this was refused can still hold such links: nothing written later follows them.
  it("never writes through a link an earlier restore left in the app's folder", async () => {
    const harness = await withCrafted(() => []);
    const { apps, live, victim } = harness;
    for (const name of [".env.tmp", "compose.yaml.tmp", "boxpilot.json.tmp", ".boxpilot-backup-in-progress.json", ".boxpilot-backup-in-progress.json.tmp", ".env", "compose.yaml"]) {
      await rm(path.join(live, name), { force: true });
      await symlink(victim, path.join(live, name));
    }
    await apps.reconfigure({ id: "demo", values: {} }, { checkpoint: false });
    await apps.backup({ id: "demo", keep: 5 });
    await apps.editCompose({ id: "demo", compose: "services:\n  demo:\n    image: nginx:1.27\n" }, { checkpoint: false }).catch(() => null);
    expect(await readFile(victim, "utf8")).toBe("untouched");
    for (const name of [".env", "compose.yaml", "boxpilot.json"]) expect((await lstat(path.join(live, name))).isFile(), name).toBe(true);
  });

  it("does not carry such a link into the restored folder with what backups leave out", async () => {
    const harness = await withCrafted(() => []);
    await symlink(harness.victim, path.join(harness.live, "boxpilot-homepage-sync.json"));
    const result = await harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup });
    expect(result.warnings).toEqual([expect.stringMatching(/^Not kept from the app folder: boxpilot-homepage-sync\.json is a link there/)]);
    await expect(lstat(path.join(harness.live, "boxpilot-homepage-sync.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(harness.victim, "utf8")).toBe("untouched");
  });
});

describe("dashboard links for an app bound to the server itself", () => {
  const loopbackManifest = "schemaVersion: 2\nid: files\nname: Files\ncategory: Files\ndescription: Browse files\nimage:\n  reference: x/files:1\nports:\n  - id: web\n    container: 80\n    host: 8085\n    exposure: loopback\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n";
  const homepageManifest = "schemaVersion: 2\nid: homepage\nname: Homepage\ncategory: Dashboard\ndescription: dash\nimage:\n  reference: ghcr.io/gethomepage/homepage:v1\nports:\n  - id: web\n    container: 3000\n    host: 3000\nvolumes:\n  - id: config\n    container: /app/config\n    path: config\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n";

  it("never sends the reader to their own machine, and links the tailnet address once it is published", async () => {
    const serveStatus = JSON.stringify({ Web: { "box.tail1234.ts.net:8085": { Handlers: { "/": { Proxy: "http://127.0.0.1:8085" } } } } });
    let published = false;
    const runCommand = vi.fn(async (_binary, args) => (args[0] === "serve" ? { ok: published, stdout: published ? serveStatus : "", stderr: "" } : { ok: false, stdout: "", stderr: "" }));
    const { apps, catalogRoot, catalogDirectory } = await setup({ runCommand });
    await writeFile(path.join(catalogDirectory, "files.yaml"), loopbackManifest);
    await writeFile(path.join(catalogDirectory, "homepage.yaml"), homepageManifest);
    await apps.install({ id: "homepage" });
    await apps.install({ id: "files" });
    const servicesPath = path.join(catalogRoot, "homepage", "config", "services.yaml");

    // On the LAN there is no address that works for the reader, so the entry says where it lives.
    await apps.syncHomepage({ host: "192.168.1.10" });
    let services = await readFile(servicesPath, "utf8");
    expect(services).not.toContain("href: http://127.0.0.1"); // the reader's own machine, not the server
    expect(services).not.toContain("href: http://192.168.1.10:8085"); // not reachable on the LAN either
    expect(services).toContain("on the server itself at 127.0.0.1:8085");

    // Published on the tailnet and read from the tailnet: the HTTPS address is the right link.
    published = true;
    await apps.syncHomepage({ host: "box.tail1234.ts.net" });
    services = await readFile(servicesPath, "utf8");
    expect(services).toContain("href: https://box.tail1234.ts.net:8085");
    expect(services).not.toContain("on the server itself");
  });
});

describe("inspecting the whole catalog", () => {
  it("asks Docker only about apps that have a project directory", async () => {
    const { apps, calls, catalogDirectory } = await setup();
    // Two more manifests that were never installed, as the real catalog is mostly uninstalled apps.
    for (const id of ["spare-one", "spare-two"]) {
      await writeFile(path.join(catalogDirectory, `${id}.yaml`), `schemaVersion: 2\nid: ${id}\nname: ${id}\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n`);
    }
    await apps.install({ id: "demo" });
    calls.length = 0;
    const result = await apps.inspect({});
    // Every manifest is still described...
    expect(result.applications.map((item) => item.id).sort()).toEqual(["demo", "spare-one", "spare-two"]);
    expect(result.applications.filter((item) => item.installed)).toHaveLength(1);
    expect(result.applications.find((item) => item.id === "demo")).toMatchObject({ installed: true });
    // ...but the one docker inspect names only the app that exists, not all 128 catalog ids.
    const inspects = calls.filter((call) => call.startsWith("inspect "));
    expect(inspects).toHaveLength(1);
    expect(inspects[0].split(" ").filter((argument) => argument.startsWith("bp-"))).toEqual(["bp-demo"]);
  });
});

describe("measuring what each app's data folders hold", () => {
  /** A manifest with a data folder on a drive and a config folder that is not worth walking. */
  const withData = "schemaVersion: 2\nid: grabber\nname: Grabber\ncategory: Downloads\ndescription: d\nimage:\n  reference: x/grabber:1\nvolumes:\n  - id: downloads\n    label: Downloads\n    container: /downloads\n    hostPath: /mnt/the-dump/torrents\n    configurable: true\n  - id: media\n    label: Media\n    container: /media\n    hostPath: /mnt/the-dump/media\n    readOnly: true\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n";

  const mounts = { ok: true, stdout: JSON.stringify({ filesystems: [{ target: "/" }, { target: "/mnt/the-dump" }] }), stderr: "" };

  it("measures the installed app's writable data folders and says which drive they are on", async () => {
    const seen = [];
    const runCommand = vi.fn(async (binary, args) => {
      if (binary === "findmnt") return mounts;
      if (binary === "du") { seen.push(args); return { ok: true, stdout: `1288490188800\t${args[1]}\n`, stderr: "" }; }
      return { ok: false, stdout: "", stderr: "" };
    });
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    await context.apps.install({ id: "grabber" });

    const usage = await context.apps.dataUsage();
    const folder = usage.entries.find((entry) => entry.appId === "grabber");
    expect(folder).toMatchObject({ path: "/mnt/the-dump/torrents", mount: "/mnt/the-dump", bytes: 1288490188800 });
    // -x so a bind mount underneath belongs to whoever owns it, not to whatever sits above it.
    expect(seen).toContainEqual(["-sbx", "/mnt/the-dump/torrents"]);
    // A read-only mount is somebody else's data; walking it would blame this app for it.
    expect(usage.entries.some((entry) => entry.path === "/mnt/the-dump/media")).toBe(false);
  });

  it.each([true, false])("walks a shared folder once per pass, including failures (%s)", async (ok) => {
    let attempts = 0;
    const runCommand = async (binary) => {
      if (binary === "findmnt") return mounts;
      if (binary === "du") { attempts += 1; return { ok, stdout: "512\t/shared\n", stderr: "" }; }
      return { ok: false, stdout: "", stderr: "" };
    };
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    await writeFile(path.join(context.catalogDirectory, "second.yaml"), withData.replace("id: grabber\n", "id: second\n").replace("name: Grabber", "name: Second"));
    await context.apps.install({ id: "grabber" });
    await context.apps.install({ id: "second" });
    for (let pass = 1; pass <= 2; pass += 1) {
      const usage = await context.apps.dataUsage();
      expect(attempts).toBe(pass);
      expect(usage).toMatchObject({ scansRun: 1, uniquePaths: 1, reusedReadings: 1 });
      expect(usage.entries).toHaveLength(2);
      for (const entry of usage.entries) expect(entry).toMatchObject({ bytes: ok ? 512 : null, sharedWith: ["grabber", "second"] });
    }
  });

  it.each(["12junk", "-12", "9007199254740992"])("does not record malformed or inexact bytes: %s", async (token) => {
    const runCommand = async (binary) => binary === "findmnt" ? mounts : { ok: true, stdout: `${token}\t/folder\n`, stderr: "" };
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    await context.apps.install({ id: "grabber" });
    expect((await context.apps.dataUsage()).entries[0].bytes).toBeNull();
  });

  it("ignores a total du printed alongside a failure", async () => {
    // du that could not read part of a tree exits non-zero and still prints a total - one missing
    // everything it could not see. On this server that is "0", which would read as the folder
    // having emptied overnight.
    const runCommand = vi.fn(async (binary) => {
      if (binary === "findmnt") return mounts;
      if (binary === "du") return { ok: false, code: 1, stdout: "0\t/mnt/the-dump/torrents\n", stderr: "du: cannot read directory" };
      return { ok: false, stdout: "", stderr: "" };
    });
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    await context.apps.install({ id: "grabber" });
    const usage = await context.apps.dataUsage();
    expect(usage.entries.find((entry) => entry.appId === "grabber").bytes).toBeNull();
  });

  it("records a folder it could not measure as unmeasured, never as empty", async () => {
    // du on a cold 15 TB library can outlast its timeout. Writing that down as zero would show the
    // owner a collapse that did not happen, and a fictional recovery the next night.
    const runCommand = vi.fn(async (binary) => {
      if (binary === "findmnt") return mounts;
      if (binary === "du") throw new Error("timed out");
      return { ok: false, stdout: "", stderr: "" };
    });
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    await context.apps.install({ id: "grabber" });

    const usage = await context.apps.dataUsage();
    expect(usage.entries.find((entry) => entry.appId === "grabber").bytes).toBeNull();
  });

  it("measures nothing for an app that is not installed", async () => {
    const runCommand = vi.fn(async (binary) => (binary === "findmnt" ? mounts : { ok: false, stdout: "", stderr: "" }));
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    const usage = await context.apps.dataUsage();
    expect(usage.entries.some((entry) => entry.appId === "grabber")).toBe(false);
  });

  it("follows the folder the owner chose rather than the manifest's default", async () => {
    const seen = [];
    const runCommand = vi.fn(async (binary, args) => {
      if (binary === "findmnt") return mounts;
      if (binary === "du") { seen.push(args[1]); return { ok: true, stdout: "42\tx\n", stderr: "" }; }
      return { ok: false, stdout: "", stderr: "" };
    });
    const context = await setup({ runCommand });
    await writeFile(path.join(context.catalogDirectory, "grabber.yaml"), withData);
    await context.apps.install({ id: "grabber", values: { volumes: { downloads: "/mnt/the-dump/elsewhere" } } });
    await context.apps.dataUsage();
    expect(seen).toContain("/mnt/the-dump/elsewhere");
  });
});

describe("keeping the data sweep inside its budget", () => {
  const twoFolders = "schemaVersion: 2\nid: pair\nname: Pair\ncategory: Downloads\ndescription: d\nimage:\n  reference: x/pair:1\nvolumes:\n  - id: one\n    label: One\n    container: /one\n    hostPath: /mnt/drive/one\n  - id: two\n    label: Two\n    container: /two\n    hostPath: /mnt/drive/two\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n";

  it("keeps what it measured and marks the rest unmeasured rather than losing the night's work", async () => {
    // The first folder eats the whole budget. The second must come back unmeasured, and the first
    // must survive - throwing both away after spending the time is the outcome worth avoiding.
    let measured = 0;
    let advanceClock = () => {};
    const runCommand = async (binary, args) => {
      if (binary === "findmnt") return { ok: true, stdout: JSON.stringify({ filesystems: [{ target: "/mnt/drive" }] }), stderr: "" };
      if (binary === "du") { measured += 1; advanceClock(30 * 60_000); return { ok: true, stdout: `77\t${args[1]}\n`, stderr: "" }; }
      return { ok: false, stdout: "", stderr: "" };
    };
    const context = await setup({ runCommand });
    advanceClock = context.advance;
    await writeFile(path.join(context.catalogDirectory, "pair.yaml"), twoFolders);
    await context.apps.install({ id: "pair" });

    const usage = await context.apps.dataUsage({ budgetMs: 60_000 });
    expect(measured).toBe(1); // the second was never started
    expect(usage.entries.map((entry) => entry.bytes)).toEqual([77, null]);
  });
});

describe("remembering what an image says its user is", () => {
  it("asks docker once for a named user, not once per listing", async () => {
    // A read-only caller cannot resolve a NAME to ids (that means starting a container), but it can
    // remember what inspect said, so the next listing does not spawn inspect again for every such app.
    let inspects = 0;
    const runDocker = vi.fn(async (binaryOrArgs, maybeArgs) => {
      const args = Array.isArray(binaryOrArgs) ? binaryOrArgs : maybeArgs;
      if (args[0] === "image" && args[1] === "inspect") { inspects += 1; return { ok: true, stdout: "node\n", stderr: "" }; }
      return { ok: true, stdout: "", stderr: "" };
    });
    const catalog = createCatalogService({ directory: await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")), ttlMs: 0 });
    const apps = createAppHelper({ catalogRoot: await mkdtemp(path.join(os.tmpdir(), "boxpilot-owner-")), runDocker, catalog, wait: async () => {}, clock: () => new Date() });
    expect(await apps.internals.imageDeclaredOwner("x/app:1", { mayRun: false })).toBeNull();
    expect(await apps.internals.imageDeclaredOwner("x/app:1", { mayRun: false })).toBeNull();
    expect(await apps.internals.imageDeclaredOwner("x/app:1", { mayRun: false })).toBeNull();
    expect(inspects).toBe(1);
  });

  it("still does not remember a failed inspect", async () => {
    let inspects = 0;
    const runDocker = vi.fn(async (binaryOrArgs, maybeArgs) => { const args = Array.isArray(binaryOrArgs) ? binaryOrArgs : maybeArgs; if (args[0] === "image") { inspects += 1; return { ok: false, stdout: "", stderr: "No such image" }; } return { ok: true, stdout: "", stderr: "" }; });
    const catalog = createCatalogService({ directory: await mkdtemp(path.join(os.tmpdir(), "boxpilot-cat-")), ttlMs: 0 });
    const apps = createAppHelper({ catalogRoot: await mkdtemp(path.join(os.tmpdir(), "boxpilot-owner-")), runDocker, catalog, wait: async () => {}, clock: () => new Date() });
    await apps.internals.imageDeclaredOwner("x/missing:1", { mayRun: false });
    await apps.internals.imageDeclaredOwner("x/missing:1", { mayRun: false });
    expect(inspects).toBe(2);
  });
});
describe("an app set to tailnet only while Tailscale is not up", () => {
  // A helper that started before Tailscale cached "no tailnet address" for good, and the renderer
  // fell back to the LAN binding: a port meant for tailnet members only was published to the house.
  const forge = "schemaVersion: 2\nid: forge\nname: Forge\ncategory: T\ndescription: d\nimage:\n  reference: nginx:1.27\nports:\n  - id: web\n    container: 3000\n    host: 3002\n  - id: ssh\n    label: Git over SSH\n    container: 22\n    host: 2222\n    tailnet: address\n";

  it("refuses rather than binding a tailnet-address port to the LAN, and asks Tailscale again next time", async () => {
    let tailscaleUp = false;
    const runCommand = vi.fn(async (_binary, args) => (args[0] === "ip"
      ? (tailscaleUp ? { ok: true, stdout: "100.64.0.5\n", stderr: "" } : { ok: false, stdout: "", stderr: "Tailscale is stopped." })
      : { ok: false, stdout: "", stderr: "" }));
    const { apps, catalogDirectory, catalogRoot } = await setup({ runCommand });
    await writeFile(path.join(catalogDirectory, "forge.yaml"), forge);
    await apps.install({ id: "forge" });
    const before = await readFile(path.join(catalogRoot, "forge", "compose.yaml"), "utf8");

    await expect(apps.reconfigure({ id: "forge", values: { exposure: "tailnet" } }, { checkpoint: false })).rejects.toThrow(/no tailnet address.*Git over SSH/);
    expect(await readFile(path.join(catalogRoot, "forge", "compose.yaml"), "utf8")).toBe(before);

    tailscaleUp = true;
    await apps.reconfigure({ id: "forge", values: { exposure: "tailnet" } }, { checkpoint: false });
    const compose = await readFile(path.join(catalogRoot, "forge", "compose.yaml"), "utf8");
    expect(compose).toContain("100.64.0.5:2222:22");
    expect(compose).toContain("127.0.0.1:3002:3000");
    expect(compose).not.toContain("192.168.1.10:2222");
  });
});

describe("an update or a step back that fails part-way", () => {
  // update() rewrote compose.yaml to the new tags before pulling, and a failed pull threw outside
  // the rollback: compose.yaml named the new version while the containers and boxpilot.json were
  // still the old one, so the next restart quietly moved the app forward. rollbackApp() restored
  // nothing at all when its pull, start or health check failed.
  const manifest = (image) => [
    "schemaVersion: 2", "id: step", "name: Step", "category: T", "description: d",
    "image:", `  reference: ${image}`,
    "ports:", "  - id: web", "    container: 80", "    host: 8080",
    "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
  ].join("\n") + "\n";
  async function installed() {
    const context = await setup();
    const publish = async (image) => {
      await rm(path.join(context.catalogDirectory, "step.yaml"), { force: true });
      await writeFile(path.join(context.catalogDirectory, "step.yaml"), manifest(image));
    };
    const composeFile = () => readFile(path.join(context.catalogRoot, "step", "compose.yaml"), "utf8");
    const original = context.runDocker.getMockImplementation();
    const failing = (verb, times = Infinity) => {
      let left = times;
      context.runDocker.mockImplementation(async (binary, args) => {
        if (args[0] === "compose" && args.includes(verb) && left > 0) { left -= 1; context.calls.push(args.join(" ")); return { ok: false, stdout: "", stderr: `fixture ${verb} failure` }; }
        return original(binary, args);
      });
    };
    await publish("app:1.0");
    await context.apps.install({ id: "step" });
    return { ...context, publish, composeFile, failing };
  }

  it("keeps the deployed compose file when the new images cannot be pulled", async () => {
    const { apps, publish, composeFile, failing } = await installed();
    const before = await composeFile();
    await publish("app:2.0.0");
    failing("pull");
    await expect(apps.update({ id: "step" }, { checkpoint: false })).rejects.toThrow(/unchanged.*fixture pull failure/);
    expect(await composeFile()).toBe(before);
  });

  it("puts the current version back when the previous one cannot be fetched", async () => {
    const { apps, publish, composeFile, failing } = await installed();
    await publish("app:2.0.0");
    await apps.update({ id: "step" }, { checkpoint: false });
    const current = await composeFile();
    failing("pull");
    await expect(apps.rollbackApp({ id: "step" }, { checkpoint: false })).rejects.toThrow(/unchanged.*fixture pull failure/);
    expect(await composeFile()).toBe(current);
  });

  it("brings the current version back up when the previous one will not start", async () => {
    const { apps, publish, composeFile, failing, calls } = await installed();
    await publish("app:2.0.0");
    await apps.update({ id: "step" }, { checkpoint: false });
    const current = await composeFile();
    failing("up", 1);
    calls.length = 0;
    await expect(apps.rollbackApp({ id: "step" }, { checkpoint: false })).rejects.toThrow(/was restored.*fixture up failure/);
    expect(await composeFile()).toBe(current);
    expect(calls.filter((call) => / up /.test(call))).toHaveLength(2); // the failed start, then the restore
  });

  // M30.3: a pull that hit its own limit is a timeout the job can offer more time for, and a job
  // given more time gives the pull more too.
  const timingOut = (runDocker, verb, limits) => {
    const original = runDocker.getMockImplementation();
    runDocker.mockImplementation(async (binary, args, options) => {
      if (args[0] === "compose" && args.includes(verb)) { limits.push(options.timeout); return { ok: false, timedOut: true, code: null, stdout: "", stderr: `timed out after ${options.timeout} ms` }; }
      return original(binary, args, options);
    });
  };

  it("says a pull that ran out of its limit timed out, and scales the limit with the job's budget", async () => {
    const { apps, publish, composeFile, runDocker } = await installed();
    const before = await composeFile();
    await publish("app:2.0.0");
    const limits = [];
    timingOut(runDocker, "pull", limits);
    const error = await apps.update({ id: "step" }, { checkpoint: false }).catch((caught) => caught);
    expect(error.message).toBe("Step update failed before anything was restarted; the app was unchanged. Downloading the new images did not finish within 30 minutes");
    expect(error.timeout).toEqual({ scope: "step", budgetMs: 30 * 60_000, step: "Downloading the new images" });
    expect(await composeFile()).toBe(before);
    const doubled = await apps.update({ id: "step" }, { checkpoint: false, timeScale: 2 }).catch((caught) => caught);
    expect(doubled.timeout).toMatchObject({ budgetMs: 60 * 60_000 });
    expect(limits).toEqual([30 * 60_000, 60 * 60_000]);
  });

  it("says an install whose images did not arrive in time timed out, after rolling it back", async () => {
    const { apps, runDocker, catalogRoot } = await setup();
    const limits = [];
    timingOut(runDocker, "up", limits);
    const error = await apps.install({ id: "demo", values: { setup: [] } }, { timeScale: 2 }).catch((caught) => caught);
    expect(error.message).toBe("Demo installation failed and was rolled back. Downloading the images and starting the app did not finish within 30 minutes");
    expect(error.timeout).toEqual({ scope: "step", budgetMs: 30 * 60_000, step: "Downloading the images and starting the app" });
    expect(limits).toEqual([30 * 60_000]);
    await expect(stat(path.join(catalogRoot, "demo"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not call an ordinary failed pull a timeout", async () => {
    const { apps, publish, failing } = await installed();
    await publish("app:2.0.0");
    failing("pull");
    const error = await apps.update({ id: "step" }, { checkpoint: false }).catch((caught) => caught);
    expect(error.timeout).toBeUndefined();
  });

  it("says on the error whether its own rollback worked, so the job does not read it from the words", async () => {
    const { apps, publish, failing } = await installed();
    await publish("app:2.0.0");
    failing("up", 1);
    const restored = await apps.update({ id: "step" }, { checkpoint: false }).catch((caught) => caught);
    expect(restored.message).toMatch(/the previous image was restored/);
    expect(restored.rolledBack).toBe(true);
    failing("up");
    const stuck = await apps.update({ id: "step" }, { checkpoint: false }).catch((caught) => caught);
    expect(stuck.message).toMatch(/automatic rollback also failed/);
    expect(stuck.rolledBack).toBe(false);
  });

  it("says on the error whether a rejected compose edit was put back", async () => {
    const { apps, composeFile, failing } = await installed();
    const edited = `${await composeFile()}\n# edited\n`;
    failing("up", 1);
    const restored = await apps.editCompose({ id: "step", compose: edited }, { checkpoint: false }).catch((caught) => caught);
    expect(restored.message).toMatch(/the previous one was restored/);
    expect(restored.rolledBack).toBe(true);
    failing("up");
    const stuck = await apps.editCompose({ id: "step", compose: edited }, { checkpoint: false }).catch((caught) => caught);
    expect(stuck.message).toMatch(/automatic rollback also failed/);
    expect(stuck.rolledBack).toBe(false);
  });
});

// Linux only: needs /usr/bin/tar.
describe.skipIf(onWindows)("restoring one path from an application backup", () => {
  // tar ran as root straight into the live app directory, and follows a directory symlink it finds
  // there. A container can plant one in its own volume (data/config -> /etc), so restoring
  // data/config/app.conf wrote wherever the container pointed.
  async function backedUp() {
    const context = await setup();
    await context.apps.install({ id: "demo" });
    const config = path.join(context.catalogRoot, "demo", "data", "config");
    await mkdir(config, { recursive: true });
    await writeFile(path.join(config, "app.conf"), "from the backup");
    const { artifact } = await context.apps.backup({ id: "demo" });
    return { ...context, config, artifact };
  }

  it("refuses to write through a symlink planted in the app's folder", async () => {
    const { apps, config, artifact } = await backedUp();
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), "boxpilot-planted-")); directories.push(elsewhere);
    await rm(config, { recursive: true });
    await symlink(elsewhere, config, "junction"); // a junction on Windows, which needs no privilege; ignored elsewhere
    await expect(apps.restoreAppBackupPath({ id: "demo", backup: artifact, path: "data/config/app.conf" })).rejects.toThrow(/symbolic link/);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("puts the path back, recreating folders removed since, and leaves no staging behind", async () => {
    const { apps, catalogRoot, config, artifact } = await backedUp();
    await writeFile(path.join(config, "app.conf"), "changed later");
    await apps.restoreAppBackupPath({ id: "demo", backup: artifact, path: "data/config/app.conf" });
    expect(await readFile(path.join(config, "app.conf"), "utf8")).toBe("from the backup");
    await rm(config, { recursive: true });
    await apps.restoreAppBackupPath({ id: "demo", backup: artifact, path: "data/config/app.conf" });
    expect(await readFile(path.join(config, "app.conf"), "utf8")).toBe("from the backup");
    expect((await readdir(catalogRoot)).sort()).toEqual(["demo"]);
  });
});

/**
 * The Dockge port trap (2026-09-29): Dockge's Start on the owner's server rebuilt its container, and Docker then failed with
 * "failed to bind host port 0.0.0.0:5001/tcp: address already in use": Tailscale Serve published
 * Dockge on the tailnet at the same port, so tailscaled held 100.x.y.z:5001. The port check runs
 * before `compose up` and says who holds the port instead.
 */
describe("ports something else holds, checked before compose up (the Dockge port trap, 2026-09-29)", () => {
  const tailscaled = (port) => ({ protocol: "tcp", address: "100.64.0.10", port, scope: "address", process: { name: "tailscaled", pid: 812 } });
  const nginx = (port) => ({ protocol: "tcp", address: "0.0.0.0", port, scope: "wildcard", process: { name: "nginx", pid: 4242 } });
  const dockerProxy = (address, port) => ({ protocol: "tcp", address, port, scope: address === "127.0.0.1" ? "loopback" : "wildcard", process: { name: "docker-proxy", pid: 2201 } });
  const serveStatusFor = (ports) => JSON.stringify({ Web: Object.fromEntries(ports.map((port) => [`homebox.tailXXXX.ts.net:${port}`, { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } }])) });

  /** Demo installed on the home network (every address), with the host's listeners and Serve under the test's control. */
  async function onEveryAddress({ dockerPs = [], installValues = { setup: [] }, listenersFail = false } = {}) {
    const held = []; const serving = [];
    const runCommand = vi.fn(async (_binary, args) => (args[0] === "serve" && args[1] === "status" ? { ok: true, stdout: serveStatusFor(serving), stderr: "" } : { ok: false, stdout: "", stderr: "" }));
    let failing = false;
    const hostListeners = vi.fn(async () => { if (failing) throw new Error("Root task host.listeners produced no result"); return held; });
    const context = await setup({ lanAddress: "0.0.0.0", hostListeners, runCommand, dockerPs });
    await context.apps.install({ id: "demo", values: installValues });
    failing = listenersFail;
    return { ...context, held, serving, runCommand, hostListeners };
  }

  it("refuses Start when Tailscale Serve holds the port on the tailnet address, naming it, and builds nothing", async () => {
    const { apps, containers, calls, held, serving } = await onEveryAddress();
    containers.delete("bp-demo"); // the nightly clean-up removed it
    serving.push(8080); held.push(tailscaled(8080));
    calls.length = 0;
    const lines = [];
    const failure = apps.action({ id: "demo", action: "start" }, { progress: (line) => lines.push(line) });
    await expect(failure).rejects.toThrow("Demo was not started. Port 8080 is taken on the tailnet address (100.64.0.10) by Tailscale Serve, which publishes Demo itself at https://homebox.tailXXXX.ts.net:8080. Demo publishes it on every address, and Linux will not let that share a port with a program holding it on one address: whichever of the two starts first keeps it. Serve Demo only through Tailscale (its port moves to 127.0.0.1, where Serve reaches it), or stop serving it on the tailnet: Repair offers both in one click.");
    await expect(failure).rejects.toMatchObject({ code: "port_conflict" });
    expect(calls.some((call) => / up /.test(call))).toBe(false);
    expect(lines.join("\n")).not.toMatch(/address already in use/);
  });

  it("starts as before once the port is free, and says it checked", async () => {
    const { apps, containers } = await onEveryAddress();
    containers.delete("bp-demo");
    const lines = [];
    await expect(apps.action({ id: "demo", action: "start" }, { progress: (line) => lines.push(line) })).resolves.toMatchObject({ recreated: true, running: true });
    expect(lines).toContain("Ports 8080/tcp are free.");
  });

  it("refuses a restart while Serve claims the same port, even with the app holding it now", async () => {
    // Demo holds 0.0.0.0:8080 through docker-proxy, and tailscaled keeps retrying 100.x:8080: a
    // restart lets go of the port, and whichever binds first after it keeps it.
    const own = [{ Names: "bp-demo", Ports: "0.0.0.0:8080->80/tcp", Labels: "io.boxpilot.app=demo,com.docker.compose.project=bp-demo" }];
    const { apps, held, serving, calls } = await onEveryAddress({ dockerPs: own });
    held.push(dockerProxy("0.0.0.0", 8080));
    // Its own container is never a conflict with itself.
    await expect(apps.action({ id: "demo", action: "restart" })).resolves.toMatchObject({ action: "restart" });
    serving.push(8080);
    calls.length = 0;
    await expect(apps.action({ id: "demo", action: "restart" })).rejects.toThrow("Demo was not restarted. Port 8080 is also claimed on the tailnet address by Tailscale Serve, which publishes Demo itself at https://homebox.tailXXXX.ts.net:8080.");
    expect(calls.some((call) => / restart$/.test(call))).toBe(false);
    // Starting what already runs binds nothing, so it is not refused.
    await expect(apps.action({ id: "demo", action: "start" })).resolves.toMatchObject({ action: "start" });
  });

  it("names another app's container, or the process, holding the port", async () => {
    const other = [{ Names: "bp-ntfy", Ports: "0.0.0.0:8080->80/tcp", Labels: "io.boxpilot.app=ntfy,com.docker.compose.project=bp-ntfy" }];
    const { apps, containers, held } = await onEveryAddress({ dockerPs: other });
    Object.assign(containers.get("bp-demo"), { running: false, status: "exited" });
    held.push(dockerProxy("0.0.0.0", 8080));
    await expect(apps.action({ id: "demo", action: "start" })).rejects.toThrow("Demo was not started. Port 8080 is taken on every address by container bp-ntfy (ntfy). Demo publishes it on every address, and Linux will not let that share a port with a program holding it on one address. Move Demo to a free port in its Settings (Repair offers one), or stop what holds the port if it should not be running.");
    held.splice(0, held.length, nginx(8080));
    await expect(apps.action({ id: "demo", action: "start" })).rejects.toThrow("Port 8080 is taken on every address by process nginx (pid 4242).");
  });

  it("goes ahead, and says so, when the host's listeners cannot be read", async () => {
    const { apps, containers } = await onEveryAddress({ listenersFail: true });
    containers.delete("bp-demo");
    const lines = [];
    await expect(apps.action({ id: "demo", action: "start" }, { progress: (line) => lines.push(line) })).resolves.toMatchObject({ recreated: true });
    expect(lines.some((line) => line.startsWith("Could not read which ports are in use (Root task host.listeners produced no result)"))).toBe(true);
  });

  it("refuses to put a served app on the home network, and leaves its compose file as it was", async () => {
    // Tailnet only: 127.0.0.1:8080, which Serve reaches and which does not collide with 100.x:8080.
    const own = [{ Names: "bp-demo", Ports: "127.0.0.1:8080->80/tcp", Labels: "io.boxpilot.app=demo" }];
    const { apps, catalogRoot, held, serving, calls } = await onEveryAddress({ dockerPs: own, installValues: { setup: [], exposure: "tailnet" } });
    const compose = path.join(catalogRoot, "demo", "compose.yaml");
    const before = await readFile(compose, "utf8");
    expect(before).toContain("127.0.0.1:8080:80");
    serving.push(8080); held.push(dockerProxy("127.0.0.1", 8080), tailscaled(8080));
    // Changing any other setting keeps it on loopback, next to Serve: fine.
    await expect(apps.reconfigure({ id: "demo", values: { env: { TZ: "Europe/Berlin" } } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
    calls.length = 0;
    await expect(apps.reconfigure({ id: "demo", values: { exposure: "lan" } }, { checkpoint: false })).rejects.toThrow("Demo's settings were not changed; nothing was restarted. Port 8080 is taken on the tailnet address (100.64.0.10) by Tailscale Serve, which publishes Demo itself");
    expect(await readFile(compose, "utf8")).toContain("127.0.0.1:8080:80");
    expect(calls.some((call) => / up /.test(call))).toBe(false);
  });

  it("checks Reinstall's start but not a container created stopped, and Install before anything is pulled", async () => {
    const { apps, containers, held, catalogRoot, calls } = await onEveryAddress();
    containers.delete("bp-demo");
    held.push(nginx(8080));
    await expect(apps.reinstall({ id: "demo" })).rejects.toThrow("Demo was not started again; nothing was built. Its data folder and saved settings are as they were. Port 8080 is taken on every address by process nginx (pid 4242).");
    // Creating it stopped binds no port.
    await expect(apps.reinstall({ id: "demo", start: false })).resolves.toMatchObject({ reinstalled: true, started: false });
    await apps.uninstall({ id: "demo", purge: true });
    calls.length = 0;
    await expect(apps.install({ id: "demo", values: { setup: [] } })).rejects.toThrow("Demo was not installed; nothing was started. Port 8080 is taken on every address by process nginx (pid 4242).");
    expect(calls.some((call) => / (up|pull) /.test(call))).toBe(false);
    expect(await readdir(catalogRoot)).toEqual([]);
  });

  it("says what Docker's bind failure was when the port was taken after the check", async () => {
    const held = [];
    let checks = 0;
    // Free when checked, taken by the time `up` binds.
    const hostListeners = async () => (checks++ === 0 ? [] : held);
    const { apps, catalogRoot } = await setup({ lanAddress: "0.0.0.0", failUp: true, hostListeners });
    await mkdir(path.join(catalogRoot, "demo"), { recursive: true });
    await writeFile(path.join(catalogRoot, "demo", "boxpilot.json"), JSON.stringify({ id: "demo", installed: true, values: { ports: { web: 8080 }, env: {}, volumes: {} } }));
    await writeFile(path.join(catalogRoot, "demo", "compose.yaml"), "services:\n  demo:\n    image: nginx:1.27\n    ports:\n      - 0.0.0.0:8080:80\n");
    held.push(nginx(8080));
    await expect(apps.action({ id: "demo", action: "start" })).rejects.toThrow("Demo was not started. Port 8080 is taken on every address by process nginx (pid 4242).");
  });

  it("lists what each installed app publishes, and on which address", async () => {
    const { apps } = await onEveryAddress();
    const [demo] = (await apps.inspect({ id: "demo" })).applications;
    expect(demo).toMatchObject({ name: "Demo", published: [{ id: "web", host: 8080, protocol: "tcp", bind: "0.0.0.0", fixed: false, web: true }] });
  });
});

// M36: Immich's database lives in its postgres sidecar, and its photo library in a host folder kept
// out of backups on purpose; counting only the app's own volumes called it "nothing to back up".
describe("which apps keep data a backup archives", () => {
  it("counts a sidecar's volume as well as the app's own", async () => {
    const catalog = createCatalogService({ root: path.resolve("catalog") });
    const immich = await catalog.get("immich");
    expect(immich.volumes.every((volume) => !volume.backup)).toBe(true);
    expect(keepsBackupData(immich)).toBe(true);
  });

  it("still leaves out an app whose only data is a cache or a folder of the owner's", () => {
    expect(keepsBackupData({ volumes: [{ id: "media", hostPath: "/srv/media", backup: false }], sidecars: [{ id: "cache", volumes: [{ id: "models", path: "models", backup: false }] }] })).toBe(false);
    expect(keepsBackupData({ volumes: [{ id: "config", path: "config", backup: true }] })).toBe(true);
    expect(keepsBackupData({})).toBe(false);
  });
});

// A secret the owner enters once and BoxPilot never saves: the token lives only in the app's .env.
const tunnelManifest = (reference = "x/tunnel:1") => [
  "schemaVersion: 2", "id: tunnel", "name: Tunnel", "category: T", "description: d",
  "image:", `  reference: ${reference}`,
  "env:", "  - name: TUNNEL_TOKEN", "    type: password", "    required: true", "  - name: TZ", "    default: Etc/UTC",
  "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
].join("\n") + "\n";

describe("a required secret the saved settings never hold", () => {
  async function installed() {
    const harness = await setup();
    await writeFile(path.join(harness.catalogDirectory, "tunnel.yaml"), tunnelManifest());
    await harness.apps.install({ id: "tunnel", values: { env: { TUNNEL_TOKEN: "eyJ-the-token" } } });
    const stored = JSON.parse(await readFile(path.join(harness.catalogRoot, "tunnel", "boxpilot.json"), "utf8"));
    expect(stored.values.env).not.toHaveProperty("TUNNEL_TOKEN");
    return { ...harness, envFile: path.join(harness.catalogRoot, "tunnel", ".env") };
  }

  it("updates, and goes back a version, on the token in .env", async () => {
    const { apps, catalogDirectory, envFile } = await installed();
    await rm(path.join(catalogDirectory, "tunnel.yaml"));
    await writeFile(path.join(catalogDirectory, "tunnel.yaml"), tunnelManifest("x/tunnel:2"));
    await expect(apps.update({ id: "tunnel" }, { checkpoint: false })).resolves.toMatchObject({ updated: true, reference: "x/tunnel:2" });
    expect(await readFile(envFile, "utf8")).toBe("TUNNEL_TOKEN=\"eyJ-the-token\"\n");
    await expect(apps.rollbackApp({ id: "tunnel" }, { checkpoint: false })).resolves.toMatchObject({ rolledBack: true, restored: { tunnel: "x/tunnel:1" } });
    expect(await readFile(envFile, "utf8")).toBe("TUNNEL_TOKEN=\"eyJ-the-token\"\n");
  });

  it("changes settings without the token typed again, and takes a new one when it is", async () => {
    const { apps, envFile } = await installed();
    await expect(apps.reconfigure({ id: "tunnel", values: {} }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
    await expect(apps.reconfigure({ id: "tunnel", values: { env: { TZ: "Europe/Berlin" } } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
    expect(await readFile(envFile, "utf8")).toBe("TUNNEL_TOKEN=\"eyJ-the-token\"\n");
    await apps.reconfigure({ id: "tunnel", values: { env: { TUNNEL_TOKEN: "eyJ-a-new-one" } } }, { checkpoint: false });
    expect(await readFile(envFile, "utf8")).toBe("TUNNEL_TOKEN=\"eyJ-a-new-one\"\n");
  });

  it("rebuilds a pruned container whose compose project is gone too", async () => {
    const { apps, containers, catalogRoot, envFile } = await installed();
    containers.delete("bp-tunnel");
    await rm(path.join(catalogRoot, "tunnel", "compose.yaml"));
    await expect(apps.reinstall({ id: "tunnel" })).resolves.toMatchObject({ reinstalled: true, projectRewritten: true });
    expect(await readFile(envFile, "utf8")).toBe("TUNNEL_TOKEN=\"eyJ-the-token\"\n");
  });

  it("still asks for it when there is no .env to take it from", async () => {
    const { apps, catalogRoot } = await installed();
    await rm(path.join(catalogRoot, "tunnel", ".env"));
    await expect(apps.update({ id: "tunnel" }, { checkpoint: false })).rejects.toThrow("values.env.TUNNEL_TOKEN: is required");
  });
});

describe("saved settings from an older catalog", () => {
  it("rebuilds an app whose saved settings name one the catalog has since dropped", async () => {
    const { apps, containers, catalogRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const stateFile = path.join(catalogRoot, "demo", "boxpilot.json");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    await writeFile(stateFile, JSON.stringify({ ...state, values: { ...state.values, env: { ...state.values.env, RETIRED_SETTING: "on" } } }));
    containers.delete("bp-demo");
    await rm(path.join(catalogRoot, "demo", "compose.yaml"));
    await expect(apps.reinstall({ id: "demo" })).resolves.toMatchObject({ reinstalled: true, projectRewritten: true });
  });

  it("restores an app from a machine snapshot with what it saved, its token from the archived .env, and without dropped settings", async () => {
    const { apps, catalogRoot, catalogDirectory } = await setup();
    await writeFile(path.join(catalogDirectory, "tunnel.yaml"), tunnelManifest());
    const snapshotRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-snap-")); directories.push(snapshotRoot);
    const artifact = "machine-snapshot-20260821T020000Z-11111111.tar.gz";
    await writeFile(path.join(snapshotRoot, artifact), "archive-bytes");
    await writeFile(path.join(snapshotRoot, `${artifact}.meta.json`), JSON.stringify({ checksumSha256: createHash("sha256").update("archive-bytes").digest("hex") }));
    // What the archive unpacks to: the app as an older release saved it, with a setting since removed.
    const unpack = async (staging) => {
      await mkdir(path.join(staging, "apps", "tunnel"), { recursive: true });
      await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ contents: { apps: [{ id: "tunnel", installed: true }] }, files: [] }));
      await writeFile(path.join(staging, "apps", "tunnel", "boxpilot.json"), JSON.stringify({ id: "tunnel", installed: true, values: { ports: {}, env: { TZ: "Europe/Berlin", TUNNEL_METRICS: "on" }, volumes: {} } }));
      await writeFile(path.join(staging, "apps", "tunnel", ".env"), "TUNNEL_TOKEN='eyJ-the-token'\n");
    };
    const run = vi.fn(async (_binary, args) => {
      if (args[0] === "-tvzf") return { ok: true, stdout: "", stderr: "" };
      if (args[0] !== "-xzf" || !args.includes("-C")) return { ok: false, stdout: "", stderr: "unexpected" };
      await unpack(args[args.indexOf("-C") + 1]);
      return { ok: true, stdout: "", stderr: "" };
    });
    const snapshots = createMachineSnapshotHelper({ run, controllerBackups: {}, snapshotRoot, catalogRoot, applicationBackupRoot: path.join(snapshotRoot, "none"), mountRoot: path.join(snapshotRoot, "unmounted"), requireIndependentDevice: false, now: () => new Date("2026-08-21T02:00:00.000Z") });
    const summary = await snapshots.restore({ source: "local", artifact, restoreData: false }, { apps });
    expect(summary.apps).toEqual([expect.objectContaining({ id: "tunnel", installed: true, error: null })]);
    const state = JSON.parse(await readFile(path.join(catalogRoot, "tunnel", "boxpilot.json"), "utf8"));
    expect(state).toMatchObject({ installed: true, restoredFrom: artifact, values: { env: { TZ: "Europe/Berlin" } } });
    expect(state.values.env).not.toHaveProperty("TUNNEL_METRICS");
    expect(await readFile(path.join(catalogRoot, "tunnel", ".env"), "utf8")).toBe("TUNNEL_TOKEN=\"eyJ-the-token\"\n");  // the archived .env was single-quoted; it is read and written in the new form (M56.1)
  });

  it("still refuses a setting the owner sends that the catalog does not have", async () => {
    const { apps } = await setup();
    await expect(apps.install({ id: "demo", values: { env: { RETIRED_SETTING: "on" } } })).rejects.toThrow("values.env.RETIRED_SETTING: is not a setting of this application");
  });
});

describe("the owner's own groups on the dashboard", () => {
  const homepageManifest = "schemaVersion: 2\nid: homepage\nname: Homepage\ncategory: Dashboard\ndescription: dash\nimage:\n  reference: ghcr.io/gethomepage/homepage:v1\nports:\n  - id: web\n    container: 3000\n    host: 3000\nvolumes:\n  - id: config\n    container: /app/config\n    path: config\nhealth:\n  kind: running\n  stableSeconds: 1\n  timeoutSeconds: 10\n";
  async function withHomepage() {
    const harness = await setup();
    await writeFile(path.join(harness.catalogDirectory, "homepage.yaml"), homepageManifest);
    await harness.apps.install({ id: "homepage" });
    await harness.apps.syncHomepage({ host: "192.168.1.10" });
    return { ...harness, servicesPath: path.join(harness.catalogRoot, "homepage", "config", "services.yaml") };
  }

  it("leaves a services.yaml that does not parse as it is, and says why", async () => {
    const { apps, servicesPath } = await withHomepage();
    const broken = "- My network:\n    - Router: {href: http://192.168.1.1\n";
    await writeFile(servicesPath, broken);
    await expect(apps.syncHomepage({})).rejects.toThrow(/is not valid YAML.*left as it is/s);
    expect(await readFile(servicesPath, "utf8")).toBe(broken);
    // An install's refresh says so in its log, and the install itself goes ahead.
    const lines = [];
    await expect(apps.install({ id: "demo", values: { setup: [] } }, { progress: (line, stream) => lines.push([line, stream]) })).resolves.toMatchObject({ installed: true });
    expect(lines).toContainEqual([expect.stringMatching(/^Homepage dashboard not refreshed: .*not valid YAML/), "stderr"]);
    expect(await readFile(servicesPath, "utf8")).toBe(broken);
  });

  it("leaves one that is not a list of groups as it is", async () => {
    const { apps, servicesPath } = await withHomepage();
    const mapping = "My network:\n  - Router:\n      href: http://192.168.1.1\n";
    await writeFile(servicesPath, mapping);
    await expect(apps.syncHomepage({})).rejects.toThrow(/not a list of groups/);
    expect(await readFile(servicesPath, "utf8")).toBe(mapping);
  });

  it("keeps the owner's groups beside its own, and writes the file where there is none or it is empty", async () => {
    const { apps, servicesPath } = await withHomepage();
    await writeFile(servicesPath, "- My network:\n    - Router:\n        href: http://192.168.1.1\n");
    await expect(apps.syncHomepage({})).resolves.toMatchObject({ synced: true, groupsKept: 1 });
    expect(YAML.parse(await readFile(servicesPath, "utf8")).map((group) => Object.keys(group)[0])).toEqual([expect.any(String), "My network"]);
    await rm(servicesPath);
    await expect(apps.syncHomepage({})).resolves.toMatchObject({ synced: true, groupsKept: 0 });
    await writeFile(servicesPath, "# nothing here yet\n");
    await expect(apps.syncHomepage({})).resolves.toMatchObject({ synced: true, groupsKept: 0 });
  });
});

// Linux only: needs /usr/bin/tar.
describe.skipIf(onWindows)("what an app backup leaves out on purpose", () => {
  // Downloaded models and a sidecar's cache, kept out of the archive; two config files the manifest
  // ships and the compose file mounts; and data that is archived.
  const stackManifest = [
    "schemaVersion: 2", "id: stack", "name: Stack", "category: T", "description: d",
    "image:", "  reference: x/stack:1",
    "volumes:",
    "  - id: data", "    container: /data", "    path: data",
    "  - id: models", "    container: /models", "    path: models", "    backup: false",
    "files:",
    "  - path: stack.yml", "    container: /etc/stack.yml", "    content: |", "      scrape: 15s",
    "  - path: provisioning/sources/stack.yaml", "    container: /etc/stack/sources.yaml", "    content: |", "      sources: []",
    "sidecars:",
    "  - id: cache", "    image: valkey/valkey:9", "    volumes:", "      - id: cache", "        container: /data", "        path: cache-data", "        backup: false",
    "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
  ].join("\n") + "\n";

  async function stack() {
    const harness = await setup();
    await writeFile(path.join(harness.catalogDirectory, "stack.yaml"), stackManifest);
    await harness.apps.install({ id: "stack" });
    const app = path.join(harness.catalogRoot, "stack");
    await writeFile(path.join(app, "data", "notes.txt"), "as backed up");
    const made = await harness.apps.backup({ id: "stack", keep: 5 });
    // The archive holds the data, and on purpose none of what the restore must keep from the app folder.
    expect(made.contents).toEqual(expect.arrayContaining(["boxpilot.json", "compose.yaml", "data"]));
    for (const left of ["models", "cache-data", "stack.yml", "provisioning"]) expect(made.contents).not.toContain(left);
    harness.advance(60_000);
    await writeFile(path.join(app, "data", "notes.txt"), "changed since");
    await writeFile(path.join(app, "models", "llama.gguf"), "forty gigabytes");
    await writeFile(path.join(app, "cache-data", "dump.rdb"), "warm cache");
    return { ...harness, app, made };
  }

  it("keeps the models, the cache and the shipped config files through a restore", async () => {
    const { apps, app, made, catalogRoot } = await stack();
    await writeFile(path.join(app, "written-later.txt"), "not part of the backup");
    await apps.restoreAppBackup({ id: "stack", backup: made.artifact });
    expect(await readFile(path.join(app, "data", "notes.txt"), "utf8")).toBe("as backed up");
    expect(await readFile(path.join(app, "models", "llama.gguf"), "utf8")).toBe("forty gigabytes");
    expect(await readFile(path.join(app, "cache-data", "dump.rdb"), "utf8")).toBe("warm cache");
    expect(await readFile(path.join(app, "stack.yml"), "utf8")).toBe("scrape: 15s\n");
    expect(await readFile(path.join(app, "provisioning", "sources", "stack.yaml"), "utf8")).toBe("sources: []\n");
    // Anything else written since is still the backup's to decide: gone.
    await expect(readFile(path.join(app, "written-later.txt"), "utf8")).rejects.toThrow();
    expect((await readdir(catalogRoot)).filter((entry) => entry.includes(".restoring") || entry.includes(".replaced"))).toEqual([]);
  });

  // R5B3-2: the helper runs with UMask=0077, and a shipped config file came out 0600, root's: the
  // app's own user (Prometheus runs as nobody) could not read the file it was handed.
  it("writes the shipped config files readable by the app's own user, whatever the helper's umask", async () => {
    const harness = await setup();
    await writeFile(path.join(harness.catalogDirectory, "stack.yaml"), stackManifest);
    let previous = null;
    try { previous = process.umask(0o077); } catch { return; }   // a worker thread may not set it
    try {
      await harness.apps.install({ id: "stack" });
    } finally {
      process.umask(previous);
    }
    const app = path.join(harness.catalogRoot, "stack");
    for (const file of ["stack.yml", "provisioning/sources/stack.yaml"]) expect((await stat(path.join(app, file))).mode & 0o777, file).toBe(0o644);
    for (const file of [".env", "compose.yaml", "boxpilot.json"]) expect((await stat(path.join(app, file))).mode & 0o777, file).toBe(0o600);
  });

  it("puts them back with the original when the restored app does not start", async () => {
    const { apps, made, runDocker, catalogRoot } = await stack();
    const original = runDocker.getMockImplementation();
    runDocker.mockImplementation(async (binary, args, options) => (args[0] === "compose" && args.includes("up") ? { ok: false, stdout: "", stderr: "fixture start failure" } : original(binary, args, options)));
    await expect(apps.restoreAppBackup({ id: "stack", backup: made.artifact })).rejects.toThrow(/would not start: fixture start failure\. Its folder as it was before the restore is kept beside it as \w+\.replaced\./);
    const replaced = path.join(catalogRoot, "stack.replaced");
    expect(await readFile(path.join(replaced, "models", "llama.gguf"), "utf8")).toBe("forty gigabytes");
    expect(await readFile(path.join(replaced, "cache-data", "dump.rdb"), "utf8")).toBe("warm cache");
    expect(await readFile(path.join(replaced, "stack.yml"), "utf8")).toBe("scrape: 15s\n");
    expect(await readFile(path.join(replaced, "data", "notes.txt"), "utf8")).toBe("changed since");
  });

  // M73: a move back that failed was ignored, and the error still said .replaced held the original.
  it("says which kept folder could not be moved back to the original, and where it is", async () => {
    const { apps, app, made, runDocker, catalogRoot } = await stack();
    const replaced = path.join(catalogRoot, "stack.replaced");
    const original = runDocker.getMockImplementation();
    runDocker.mockImplementation(async (binary, args, options) => {
      if (args[0] === "compose" && args.includes("up")) {
        // Something in the original's way where models goes back: the move back cannot land.
        await mkdir(path.join(replaced, "models", "in-the-way"), { recursive: true });
        return { ok: false, stdout: "", stderr: "fixture start failure" };
      }
      return original(binary, args, options);
    });
    const failure = apps.restoreAppBackup({ id: "stack", backup: made.artifact });
    await expect(failure).rejects.toThrow(/would not start: fixture start failure\. Its folder as it was before the restore is kept beside it as stack\.replaced\. models could not be moved back into stack\.replaced and is still in .*stack; preserve it too\./);
    await expect(failure).rejects.not.toThrow(/cache-data could not/);
    expect(await readFile(path.join(app, "models", "llama.gguf"), "utf8")).toBe("forty gigabytes");
    expect(await readFile(path.join(replaced, "cache-data", "dump.rdb"), "utf8")).toBe("warm cache");
  });

  it("verifies a backup the app folder completes, and fails one whose restore would lose a shipped file", async () => {
    const { apps, app, made } = await stack();
    await expect(apps.verifyAppBackup({ id: "stack", backup: made.artifact })).resolves.toMatchObject({ verified: true });
    await rm(path.join(app, "stack.yml"));
    const verdict = await apps.verifyAppBackup({ id: "stack", backup: made.artifact });
    expect(verdict).toMatchObject({ verified: false, reason: expect.stringContaining("stack.yml") });
    expect(verdict.reason).not.toContain("provisioning");
  });
});

// R2B3-4: on the host's own network an app binds its ports itself and Docker publishes nothing, so
// the port check had nothing to compare: Pi-hole there installed "successfully" beside whatever held
// port 80, and an app always on the host network crash-looped on a held port with Docker's words.
const dnsManifest = [
  "schemaVersion: 2", "id: dns", "name: DNS", "category: T", "description: d", "risk: high",
  "networkModes: [bridge, host]",
  "image:", "  reference: x/dns:1",
  "ports:",
  "  - id: dns-tcp", "    label: DNS (TCP)", "    container: 53", "    host: 53", "    tailnet: unchanged",
  "  - id: dns-udp", "    label: DNS (UDP)", "    container: 53", "    host: 53", "    protocol: udp",
  "  - id: web", "    label: Admin UI", "    container: 80", "    host: 8084",
  // CivetWeb's "optional" port, as Pi-hole's own FTLCONF_webserver_port says it.
  "env:", "  - name: WEB_PORT", "    default: \"80o\"", "    fixed: true",
  "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
].join("\n") + "\n";
const assistantManifest = [
  "schemaVersion: 2", "id: assistant", "name: Assistant", "category: T", "description: d", "risk: medium",
  "network: host",
  "image:", "  reference: x/assistant:1",
  "ports:", "  - id: web", "    label: Web UI", "    container: 8123", "    host: 8123", "    fixed: true",
  "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
].join("\n") + "\n";
const program = (name, port, { protocol = "tcp", address = "0.0.0.0", pid = 4242 } = {}) => ({ protocol, address, port, scope: address === "0.0.0.0" ? "wildcard" : address.startsWith("127.") ? "loopback" : "address", process: { name, pid } });
/** A process of the app's own container, as `docker top` lists it in the fake (setup). */
const ownPid = 7001;

/** The deployer's commands with a real tar (the test platform's) and no Tailscale. */
const withRealTar = (binary, args, options) => (binary === "/usr/bin/tar" ? fixedRun(testTar, args, options) : Promise.resolve({ ok: false, stdout: "", stderr: "" }));

async function hostNetworkHarness({ dockerPs = [], runCommand = vi.fn(async () => ({ ok: false, stdout: "", stderr: "" })) } = {}) {
  const held = [];
  const harness = await setup({ hostListeners: async () => held, runCommand, dockerPs });
  await writeFile(path.join(harness.catalogDirectory, "dns.yaml"), dnsManifest);
  await writeFile(path.join(harness.catalogDirectory, "assistant.yaml"), assistantManifest);
  return { ...harness, held };
}

describe("ports an app on the host's own network binds itself, checked before it starts", () => {
  it("refuses Pi-hole on the host network while another program holds DNS, and starts nothing", async () => {
    const { apps, held, calls, catalogRoot } = await hostNetworkHarness();
    held.push(program("dnsmasq", 53));
    await expect(apps.install({ id: "dns", values: { networkMode: "host" } })).rejects.toThrow("DNS was not installed; nothing was started. Port 53 is taken on every address by process dnsmasq (pid 4242). DNS shares this server's own network and listens on it on every address itself, and Linux will not let that share a port with a program holding it on one address. Stop what holds the port if it should not be running, or switch DNS to bridge networking in its Settings, where its ports can move.");
    expect(calls.some((call) => / up /.test(call))).toBe(false);
    expect(await readdir(catalogRoot)).toEqual([]);
  });

  it("installs beside a program holding its optional admin port, and says what it goes without", async () => {
    const { apps, held } = await hostNetworkHarness();
    held.push(program("nginx", 80));
    const lines = [];
    const installed = await apps.install({ id: "dns", values: { networkMode: "host" } }, { progress: (line, stream) => lines.push([line, stream]) });
    const warning = "Port 80 is taken on every address by process nginx (pid 4242), so DNS goes ahead without its Admin UI: its own settings let it start without that port. Stop what holds it and restart DNS to have it, or switch DNS to bridge networking in its Settings.";
    expect(installed).toMatchObject({ installed: true, warnings: [warning] });
    expect(lines).toContainEqual([warning, "stderr"]);
    expect(lines).toContainEqual(["Ports 53/tcp, 53/udp are free.", "stdout"]);
  });

  it("refuses an app always on the host network, at install and at a start, but not its own restart", async () => {
    const { apps, held, containers } = await hostNetworkHarness();
    held.push(program("python3", 8123));
    await expect(apps.install({ id: "assistant" })).rejects.toThrow("Assistant was not installed; nothing was started. Port 8123 is taken on every address by process python3 (pid 4242). Assistant shares this server's own network and listens on it on every address itself, and Linux will not let that share a port with a program holding it on one address. Stop what holds the port if it should not be running.");
    held.length = 0;
    await apps.install({ id: "assistant" });
    expect(containers.get("bp-assistant")).toMatchObject({ running: true, networkMode: "host" });
    // Running on the host network, its own processes hold its port: `docker top` lists them.
    held.push(program("python3", 8123, { pid: ownPid }));
    await expect(apps.action({ id: "assistant", action: "restart" })).resolves.toMatchObject({ action: "restart" });
    await apps.action({ id: "assistant", action: "stop" });
    await expect(apps.action({ id: "assistant", action: "start" })).rejects.toThrow(`Assistant was not started. Port 8123 is taken on every address by process python3 (pid ${ownPid}).`);
    containers.delete("bp-assistant");
    await expect(apps.reinstall({ id: "assistant" })).rejects.toThrow("Assistant was not started again; nothing was built.");
  });

  it("checks a move from bridge to the host network against what holds the ports only there", async () => {
    // Its own container publishes 53 on the LAN address through docker-proxy, which is never a
    // conflict with itself; Ubuntu's stub resolver on 127.0.0.53:53 is, once the app binds every address.
    const own = [{ Names: "bp-dns", Ports: "192.168.1.10:53->53/tcp, 192.168.1.10:53->53/udp, 192.168.1.10:8084->80/tcp", Labels: "io.boxpilot.app=dns" }];
    const { apps, held, catalogRoot, calls } = await hostNetworkHarness({ dockerPs: own });
    await apps.install({ id: "dns" });
    held.push({ protocol: "tcp", address: "192.168.1.10", port: 53, scope: "address", process: { name: "docker-proxy", pid: 2201 } }, program("systemd-resolve", 53, { address: "127.0.0.53" }));
    await expect(apps.reconfigure({ id: "dns", values: { env: {} } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
    calls.length = 0;
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "host" } }, { checkpoint: false })).rejects.toThrow("DNS's settings were not changed; nothing was restarted. Port 53 is taken on this server's loopback address (127.0.0.53) by process systemd-resolve (pid 4242).");
    expect(await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8")).not.toContain("network_mode");
    expect(calls.some((call) => / up /.test(call))).toBe(false);
  });

  // R3B3-2: the app's own processes were let off only when the new compose file was on the host
  // network too, so Pi-hole running there was refused the move to bridge on its own pihole-FTL, the
  // very move the optional-port warning tells the owner to make.
  const ownProcesses = () => [program("pihole-FTL", 53, { pid: ownPid }), program("pihole-FTL", 53, { protocol: "udp", pid: ownPid }), program("pihole-FTL", 80, { pid: ownPid })];

  it("moves an app running on the host network to bridge, past the ports its own processes hold", async () => {
    const { apps, held, catalogRoot, containers } = await hostNetworkHarness();
    await apps.install({ id: "dns", values: { networkMode: "host" } });
    expect(containers.get("bp-dns")).toMatchObject({ running: true, networkMode: "host" });
    held.push(...ownProcesses());
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "bridge" } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
    expect(await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8")).not.toContain("network_mode");
  });

  it("still refuses the move for a port another container holds", async () => {
    const other = [{ Names: "bp-ntfy", Ports: "0.0.0.0:8084->80/tcp", Labels: "io.boxpilot.app=ntfy" }];
    const { apps, held } = await hostNetworkHarness({ dockerPs: other });
    await apps.install({ id: "dns", values: { networkMode: "host" } });
    held.push(...ownProcesses(), { protocol: "tcp", address: "0.0.0.0", port: 8084, scope: "wildcard", process: { name: "docker-proxy", pid: 2201 } });
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "bridge" } }, { checkpoint: false })).rejects.toThrow("DNS's settings were not changed; nothing was restarted. Port 8084 is taken on every address by container bp-ntfy (ntfy).");
  });

  it("restores a backup from its bridge days over the app running on the host network", async () => {
    const { apps, held, catalogRoot } = await hostNetworkHarness({ runCommand: withRealTar });
    await apps.install({ id: "dns" });
    const made = await apps.backup({ id: "dns", keep: 5 });
    await apps.reconfigure({ id: "dns", values: { networkMode: "host" } }, { checkpoint: false });
    held.push(...ownProcesses());
    await expect(apps.restoreAppBackup({ id: "dns", backup: made.artifact })).resolves.toMatchObject({ restored: true });
    expect(await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8")).not.toContain("network_mode");
  });

  // R4B3-1: "its own" was a process on one of its container ports that was neither Docker's nor
  // tailscaled, whenever Docker called the container running, which it does through restart backoff
  // too. A Pi-hole crash-looping on the host network (because systemd-resolve or libvirt's dnsmasq
  // holds 53) let that holder off as its own: `up` then failed "address already in use", the
  // .replaced folder refused every retry, and the house had no DNS. Its own are the PIDs `docker top`
  // lists, and a container in restart backoff has none.
  it("takes nothing for its own while it crash-loops on the host network", async () => {
    const { apps, held, containers, catalogRoot } = await hostNetworkHarness();
    await apps.install({ id: "dns", values: { networkMode: "host" } });
    const compose = await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8");
    // Restart backoff, as Docker reports it: Running stays true while the status reads "restarting".
    Object.assign(containers.get("bp-dns"), { running: true, status: "restarting", restarts: 6 });
    held.push(program("systemd-resolve", 53, { address: "127.0.0.53" }));
    await expect(apps.reconfigure({ id: "dns", values: { env: {} } }, { checkpoint: false })).rejects.toThrow("DNS's settings were not changed; nothing was restarted. Port 53 is taken on this server's loopback address (127.0.0.53) by process systemd-resolve (pid 4242).");
    held.length = 0;
    held.push(program("dnsmasq", 53));
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "bridge" } }, { checkpoint: false })).rejects.toThrow("DNS's settings were not changed; nothing was restarted. Port 53 is taken on every address by process dnsmasq (pid 4242).");
    expect(await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8")).toBe(compose);
  });

  it("refuses a bridge-era backup over a crash-looping host-network app while dnsmasq holds DNS", async () => {
    const { apps, held, containers, catalogRoot } = await hostNetworkHarness({ runCommand: withRealTar });
    await apps.install({ id: "dns" });
    const made = await apps.backup({ id: "dns", keep: 5 });
    await apps.reconfigure({ id: "dns", values: { networkMode: "host" } }, { checkpoint: false });
    Object.assign(containers.get("bp-dns"), { running: true, status: "restarting", restarts: 6 });
    held.push(program("dnsmasq", 53));
    await expect(apps.restoreAppBackup({ id: "dns", backup: made.artifact })).rejects.toThrow("DNS was not restored; nothing was changed. Port 53 is taken on every address by process dnsmasq (pid 4242).");
    expect(await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8")).toContain("network_mode: host");
    expect((await readdir(catalogRoot)).filter((entry) => entry.includes(".replaced") || entry.includes(".restoring"))).toEqual([]);
  });

  // R5B3-5: paused, its processes still hold its ports and `docker top` still lists them, but only
  // "running" counted: a paused Pi-hole on the host network was refused a settings change, an update
  // and a restore on its own pihole-FTL.
  it("takes its own processes for its own while it is paused", async () => {
    const { apps, held, containers } = await hostNetworkHarness();
    await apps.install({ id: "dns", values: { networkMode: "host" } });
    // Paused, as Docker reports it: Running stays true and the status reads "paused".
    Object.assign(containers.get("bp-dns"), { running: true, status: "paused" });
    held.push(...ownProcesses());
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "bridge" } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
  });

  it("takes the processes its running container lists for its own, not a program of the same name", async () => {
    // Running steadily on the host network, a pihole-FTL that is not among its processes is another's.
    const { apps, held } = await hostNetworkHarness();
    await apps.install({ id: "dns", values: { networkMode: "host" } });
    held.push(program("pihole-FTL", 53, { pid: 9999 }));
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "bridge" } }, { checkpoint: false })).rejects.toThrow("Port 53 is taken on every address by process pihole-FTL (pid 9999).");
    held.length = 0;
    held.push(...ownProcesses());
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "bridge" } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
  });
});

// R2B3-5: tailnet only binds an app's ports to this server for Tailscale Serve to front; on the host's
// own network the app binds every address itself, so the pair is a Reach tab that says Tailscale-only
// about an app answering the whole house, with a Serve link to a port nothing listens on.
describe("tailnet only and the host's own network together", () => {
  it("refuses to move a tailnet-only app onto the host network, and says to change Reach first", async () => {
    const { apps, catalogRoot } = await hostNetworkHarness();
    await apps.install({ id: "dns", values: { exposure: "tailnet" } });
    const compose = await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8");
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "host" } }, { checkpoint: false })).rejects.toThrow("DNS is reachable only through Tailscale (Tailnet only, on its Reach tab). On this server's own network it would answer on every address, so change who can reach it to Home network first, which also stops publishing it on the tailnet, then switch it to host networking. Nothing was changed.");
    expect(await readFile(path.join(catalogRoot, "dns", "compose.yaml"), "utf8")).toBe(compose);
    // Moving both at once, or Reach first, is what the owner chose.
    await expect(apps.reconfigure({ id: "dns", values: { networkMode: "host", exposure: "lan" } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
  });

  it("refuses tailnet only for an app on the host network", async () => {
    const { apps } = await hostNetworkHarness();
    await apps.install({ id: "dns", values: { networkMode: "host" } });
    await expect(apps.reconfigure({ id: "dns", values: { exposure: "tailnet" } }, { checkpoint: false })).rejects.toThrow("DNS shares this server's own network, where it answers on every address itself, so it cannot be reachable only through Tailscale. Switch it to bridge networking in its Settings first. Nothing was changed.");
    await apps.install({ id: "assistant" });
    await expect(apps.reconfigure({ id: "assistant", values: { exposure: "tailnet" } }, { checkpoint: false })).rejects.toThrow("Assistant shares this server's own network, where it answers on every address itself, so it cannot be reachable only through Tailscale. Nothing was changed.");
    await expect(apps.install({ id: "dns", values: { networkMode: "host", exposure: "tailnet" } })).rejects.toThrow("already installed");
  });

  it("refuses the pair at install", async () => {
    const { apps } = await hostNetworkHarness();
    await expect(apps.install({ id: "dns", values: { networkMode: "host", exposure: "tailnet" } })).rejects.toThrow("DNS shares this server's own network, where it answers on every address itself, so it cannot be reachable only through Tailscale. Switch it to bridge networking in its Settings first. Nothing was changed.");
  });
});

// R2B3-7: setPassword drops saved settings the catalog no longer has, and reconfigure then merged the
// raw saved ones back in, so every Settings, Reach or password change failed with "is not a setting".
describe("a settings change over saved settings a catalog release dropped", () => {
  it("drops them, as update does, instead of refusing", async () => {
    const { apps, catalogRoot } = await setup();
    await apps.install({ id: "demo", values: { setup: [] } });
    const stateFile = path.join(catalogRoot, "demo", "boxpilot.json");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    await writeFile(stateFile, JSON.stringify({ ...state, values: { ...state.values, env: { ...state.values.env, RETIRED_SETTING: "on" } } }));
    await expect(apps.reconfigure({ id: "demo", values: { env: { TZ: "Europe/Berlin" } } }, { checkpoint: false })).resolves.toMatchObject({ reconfigured: true });
    const saved = JSON.parse(await readFile(stateFile, "utf8")).values.env;
    expect(saved).toMatchObject({ TZ: "Europe/Berlin" });
    expect(saved).not.toHaveProperty("RETIRED_SETTING");
  });
});
describe("devices for apps a machine snapshot restore installs", () => {
  const stickManifest = ["schemaVersion: 2", "id: stick", "name: Stick", "category: T", "description: d", "image:", "  reference: x/stick:1", "devices: [\"/dev/ttyUSB?\"]", "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30"].join("\n") + "\n";
  const transcoderManifest = ["schemaVersion: 2", "id: transcoder", "name: Transcoder", "category: T", "description: d", "image:", "  reference: x/transcoder:1", "optionalDevices: [\"/dev/dri/renderD*\"]", "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30"].join("\n") + "\n";

  async function restoring(devicesByApp) {
    // The helper's own /dev holds no real device (PrivateDevices): only the web process can see them.
    const { apps, catalogRoot, catalogDirectory } = await setup({ listDevices: async () => ["null", "zero"] });
    await writeFile(path.join(catalogDirectory, "stick.yaml"), stickManifest);
    await writeFile(path.join(catalogDirectory, "transcoder.yaml"), transcoderManifest);
    const snapshotRoot = await mkdtemp(path.join(os.tmpdir(), "boxpilot-snap-")); directories.push(snapshotRoot);
    const artifact = "machine-snapshot-20260821T020000Z-22222222.tar.gz";
    await writeFile(path.join(snapshotRoot, artifact), "archive-bytes");
    await writeFile(path.join(snapshotRoot, `${artifact}.meta.json`), JSON.stringify({ checksumSha256: createHash("sha256").update("archive-bytes").digest("hex") }));
    const run = vi.fn(async (_binary, args) => {
      if (args[0] === "-tvzf") return { ok: true, stdout: "", stderr: "" };
      const staging = args[args.indexOf("-C") + 1];
      await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ contents: { apps: [{ id: "stick", installed: true }, { id: "transcoder", installed: true }] }, files: [] }));
      for (const id of ["stick", "transcoder"]) {
        await mkdir(path.join(staging, "apps", id), { recursive: true });
        await writeFile(path.join(staging, "apps", id, "boxpilot.json"), JSON.stringify({ id, installed: true, values: { ports: {}, env: {}, volumes: {} } }));
      }
      return { ok: true, stdout: "", stderr: "" };
    });
    const snapshots = createMachineSnapshotHelper({ run, controllerBackups: {}, snapshotRoot, catalogRoot, applicationBackupRoot: path.join(snapshotRoot, "none"), mountRoot: path.join(snapshotRoot, "unmounted"), requireIndependentDevice: false, now: () => new Date("2026-08-21T02:00:00.000Z") });
    const summary = await snapshots.restore({ source: "local", artifact, restoreData: false, ...(devicesByApp ? { devicesByApp } : {}) }, { apps });
    const composeOf = (id) => readFile(path.join(catalogRoot, id, "compose.yaml"), "utf8").catch(() => "");
    return { summary, composeOf };
  }

  it("installs each with the devices the web process found", async () => {
    const { summary, composeOf } = await restoring({ stick: ["/dev/ttyUSB0"], transcoder: ["/dev/dri/renderD128"] });
    expect(summary.apps).toEqual([expect.objectContaining({ id: "stick", installed: true, error: null }), expect.objectContaining({ id: "transcoder", installed: true, error: null })]);
    expect(await composeOf("stick")).toContain("/dev/ttyUSB0:/dev/ttyUSB0");
    expect(await composeOf("transcoder")).toContain("/dev/dri/renderD128:/dev/dri/renderD128");
  });

  it("without them, refuses the app that needs one, as before", async () => {
    const { summary, composeOf } = await restoring(null);
    expect(summary.apps[0]).toMatchObject({ id: "stick", installed: false, error: expect.stringContaining("Stick needs a device matching /dev/ttyUSB?") });
    expect(await composeOf("transcoder")).not.toContain("renderD128");
  });
});

// R3B3-6: a file restored on its own stopped the app, put the file back and started it again; a start
// that failed was only logged, the job said restored, and the app stayed down. Nor was anything asked
// about its ports before the start.
describe("starting an app again after one path is restored", () => {
  async function demoWithBackup({ hostListeners = undefined } = {}) {
    let extracted = false;
    const runCommand = async (binary, args, options) => {
      if (binary === "/usr/bin/tar" && args[0] === "-xzf") extracted = true;
      return withRealTar(binary, args, options);
    };
    const harness = await setup({ runCommand, ...(hostListeners ? { hostListeners } : {}) });
    await harness.apps.install({ id: "demo", values: { setup: [] } });
    await writeFile(path.join(harness.catalogRoot, "demo", "data", "file.txt"), "as backed up");
    const made = await harness.apps.backup({ id: "demo", keep: 5 });
    await writeFile(path.join(harness.catalogRoot, "demo", "data", "file.txt"), "changed since");
    return { ...harness, made, wasExtracted: () => extracted };
  }

  it("says the path was restored but the app did not start again", async () => {
    const { apps, runDocker, catalogRoot, made, wasExtracted } = await demoWithBackup();
    const original = runDocker.getMockImplementation();
    runDocker.mockImplementation(async (binary, args, options) => (wasExtracted() && args[0] === "compose" && args.at(-1) === "start" ? { ok: false, stdout: "", stderr: "Error response from daemon: fixture start failure" } : original(binary, args, options)));
    await expect(apps.restoreAppBackupPath({ id: "demo", backup: made.artifact, path: "data/file.txt" })).rejects.toThrow(`data/file.txt was restored from ${made.artifact}, but Demo did not start again: Error response from daemon: fixture start failure`);
    expect(await readFile(path.join(catalogRoot, "demo", "data", "file.txt"), "utf8")).toBe("as backed up");
  });

  it("does not start it while something else holds its port, and says what", async () => {
    const held = [];
    const { apps, calls, catalogRoot, made } = await demoWithBackup({ hostListeners: async () => held });
    held.push({ protocol: "tcp", address: "0.0.0.0", port: 8080, scope: "wildcard", process: { name: "nginx", pid: 4242 } });
    calls.length = 0;
    await expect(apps.restoreAppBackupPath({ id: "demo", backup: made.artifact, path: "data/file.txt" })).rejects.toThrow(`data/file.txt was restored from ${made.artifact}, but Demo was not started again. Port 8080 is taken on every address by process nginx (pid 4242).`);
    expect(await readFile(path.join(catalogRoot, "demo", "data", "file.txt"), "utf8")).toBe("as backed up");
    // The checkpoint's own stop and start, then the restore's stop; no start after it.
    expect(calls.filter((call) => / (stop|start)$/.test(call)).map((call) => call.split(" ").at(-1))).toEqual(["stop", "start", "stop"]);
  });
});

// R3B3-8: an app backup's keep-N pruning deleted the archive a machine snapshot restores the app
// from (the newest it had when the snapshot was taken), which housekeeping already promised to keep.
describe("pruning the backups a machine snapshot restores from", () => {
  /** A machine snapshot, written with a real tar, that restores `id` from `archive`. */
  async function snapshotNaming(snapshotRoot, artifact, id, archive) {
    const staging = await mkdtemp(path.join(os.tmpdir(), "boxpilot-snapshot-staging-")); directories.push(staging);
    await mkdir(path.join(staging, "apps", id), { recursive: true });
    await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ contents: { apps: [{ id, installed: true }] }, files: [] }));
    await writeFile(path.join(staging, "apps", id, "backups.json"), JSON.stringify({ id, backups: [{ artifact: archive }] }));
    await mkdir(snapshotRoot, { recursive: true });
    const made = await fixedRun(testTar, ["-czf", path.join(snapshotRoot, artifact), "-C", staging, "."]);
    if (!made.ok) throw new Error(made.stderr);
  }

  it("keeps the backup a machine snapshot restores from, past the newest few", async () => {
    const snapshots = await mkdtemp(path.join(os.tmpdir(), "boxpilot-snapshots-")); directories.push(snapshots);
    const { apps, backupRoot, advance } = await setup({ runCommand: withRealTar, machineSnapshotRoot: snapshots });
    await apps.install({ id: "demo", values: { setup: [] } });
    const first = await apps.backup({ id: "demo", keep: 1 });
    await snapshotNaming(snapshots, "machine-snapshot-20260819T120100Z-11111111.tar.gz", "demo", first.artifact);
    advance(60_000);
    const second = await apps.backup({ id: "demo", keep: 1 });
    expect(second.pruned).toEqual([]);
    advance(60_000);
    const third = await apps.backup({ id: "demo", keep: 1 });
    expect(third.pruned).toEqual([second.artifact]);
    const left = (await readdir(path.join(backupRoot, "demo"))).filter((name) => name.endsWith(".tar.gz")).sort();
    expect(left).toEqual([first.artifact, third.artifact]);
  });

  it("keeps every older backup when a snapshot cannot be read, and says why", async () => {
    const snapshots = await mkdtemp(path.join(os.tmpdir(), "boxpilot-snapshots-")); directories.push(snapshots);
    await writeFile(path.join(snapshots, "machine-snapshot-20260819T120100Z-22222222.tar.gz"), "not an archive");
    const { apps, advance } = await setup({ runCommand: withRealTar, machineSnapshotRoot: snapshots });
    await apps.install({ id: "demo", values: { setup: [] } });
    await apps.backup({ id: "demo", keep: 1 });
    advance(60_000);
    const lines = [];
    const second = await apps.backup({ id: "demo", keep: 1 }, { progress: (line, stream) => lines.push([line, stream]) });
    expect(second.pruned).toEqual([]);
    // R4B3-5: named, with where to remove it if it is damaged: until then no app's older copies go.
    expect(lines).toContainEqual(["Kept every older backup of Demo: Machine snapshot machine-snapshot-20260819T120100Z-22222222.tar.gz could not be read, and one it restores from may be among them. If it is damaged, remove it from Housekeeping on the System page; until then no app's older backups are removed.", "stderr"]);
  });
});

// R3B3-3: a restore started the backup's compose file as it was, with the server it was taken on in
// it: the old tailnet address for every `tailnet: address` port, old device paths, a GPU reservation.
// On a rebuilt server or a re-joined Tailscale node `up` failed "cannot assign requested address",
// and the app was left down with a .replaced folder that refused every retry.
describe("restoring an app backup taken on another server, or before Tailscale moved", () => {
  const relayManifest = (reference = "x/relay:1") => [
    "schemaVersion: 2", "id: relay", "name: Relay", "category: T", "description: d",
    "image:", `  reference: ${reference}`,
    "ports:",
    "  - id: web", "    label: Web UI", "    container: 8384", "    host: 8384",
    "  - id: sync", "    label: Sync", "    container: 22000", "    host: 22000", "    tailnet: address",
    "volumes:", "  - id: data", "    container: /data", "    path: data",
    "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
  ].join("\n") + "\n";

  async function relayOnTheTailnet() {
    const tailnet = { address: "100.64.0.5" };
    const runCommand = async (binary, args, options) => {
      if (binary === "/usr/bin/tar") return fixedRun(testTar, args, options);
      if (args[0] === "ip") return { ok: true, stdout: tailnet.address, stderr: "" };
      if (args[0] === "serve") return { ok: true, stdout: "{}", stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    };
    const harness = await setup({ runCommand });
    await writeFile(path.join(harness.catalogDirectory, "relay.yaml"), relayManifest());
    await harness.apps.install({ id: "relay", values: { exposure: "tailnet" } });
    // Docker cannot bind an address this server no longer has.
    const original = harness.runDocker.getMockImplementation();
    harness.runDocker.mockImplementation(async (binary, args, options) => {
      if (args[0] === "compose" && args.includes("up")) {
        const text = await readFile(args[args.indexOf("--file") + 1], "utf8").catch(() => "");
        const stale = /(\d+\.\d+\.\d+\.\d+):\d+:\d+/g;
        for (const [, address] of text.matchAll(stale)) {
          if (address !== "127.0.0.1" && address !== tailnet.address) return { ok: false, stdout: "", stderr: `Error response from daemon: failed to bind host port ${address}:22000/tcp: cannot assign requested address` };
        }
      }
      return original(binary, args, options);
    });
    return { ...harness, tailnet, composeFile: path.join(harness.catalogRoot, "relay", "compose.yaml") };
  }

  it("writes the compose file again for this server's tailnet address, on the images the backup ran", async () => {
    const { apps, tailnet, composeFile, catalogRoot, catalogDirectory, advance } = await relayOnTheTailnet();
    expect(await readFile(composeFile, "utf8")).toContain("100.64.0.5:22000:22000");
    const made = await apps.backup({ id: "relay", keep: 5 });
    // The node re-joined the tailnet with a new address, and the catalog has moved on a version since.
    tailnet.address = "100.64.0.9";
    advance(5 * 60_000);
    await rm(path.join(catalogDirectory, "relay.yaml"));
    await writeFile(path.join(catalogDirectory, "relay.yaml"), relayManifest("x/relay:2"));
    const restored = await apps.restoreAppBackup({ id: "relay", backup: made.artifact });
    expect(restored).toMatchObject({ restored: true, exposure: "tailnet", hostPorts: expect.arrayContaining([expect.objectContaining({ id: "web", host: 8384, exposure: "loopback" })]) });
    const compose = await readFile(composeFile, "utf8");
    expect(compose).toContain("100.64.0.9:22000:22000");
    expect(compose).not.toContain("100.64.0.5");
    expect(compose).toContain("image: x/relay:1");
    expect((await readdir(catalogRoot)).filter((entry) => entry.includes(".replaced") || entry.includes(".restoring"))).toEqual([]);
  });

  it("restores a compose file edited by hand as it was, and says it may name the old server", async () => {
    const { apps, catalogRoot } = await setup({ runCommand: withRealTar });
    await apps.install({ id: "demo", values: { setup: [] } });
    const composeFile = path.join(catalogRoot, "demo", "compose.yaml");
    const edited = `# tuned by hand\n${await readFile(composeFile, "utf8")}`;
    await apps.editCompose({ id: "demo", compose: edited }, { checkpoint: false });
    const made = await apps.backup({ id: "demo", keep: 5 });
    const restored = await apps.restoreAppBackup({ id: "demo", backup: made.artifact });
    expect(await readFile(composeFile, "utf8")).toBe(edited);
    expect(restored.warnings).toEqual([expect.stringContaining("Demo's compose file was edited by hand, so it was restored exactly as it was backed up.")]);
  });

  it("keeps the devices this server's compose file names", async () => {
    const stickManifest = ["schemaVersion: 2", "id: stick", "name: Stick", "category: T", "description: d", "image:", "  reference: x/stick:1", "devices: [\"/dev/ttyUSB?\"]", "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30"].join("\n") + "\n";
    // The helper's own /dev holds no real device: only the web process can see them.
    const { apps, catalogRoot, catalogDirectory } = await setup({ runCommand: withRealTar, listDevices: async () => ["null", "zero"] });
    await writeFile(path.join(catalogDirectory, "stick.yaml"), stickManifest);
    await apps.install({ id: "stick", devices: ["/dev/ttyUSB0"] });
    const made = await apps.backup({ id: "stick", keep: 5 });
    await expect(apps.restoreAppBackup({ id: "stick", backup: made.artifact })).resolves.toMatchObject({ restored: true });
    expect(await readFile(path.join(catalogRoot, "stick", "compose.yaml"), "utf8")).toContain("/dev/ttyUSB0:/dev/ttyUSB0");
  });
});

// R4B3-3: the restore took its safety copy (stopping and starting the app, and counting toward the
// newest few kept) before the refusals that say "nothing was changed": a port something holds, no
// tailnet address. Each retry left another copy, and the next backup's pruning pushed the very
// archive being restored out. The copy is taken once nothing is left to refuse, just before the stop.
describe("a restore refused before anything changes", () => {
  const backupsOf = async (backupRoot, id) => (await readdir(path.join(backupRoot, id))).filter((name) => /^\d{8}T\d{6}Z\.tar\.gz$/.test(name)).sort();

  it("takes no safety copy, and stops nothing, when a port is held", async () => {
    const held = [];
    const serving = [];
    const serveStatus = () => JSON.stringify({ Web: Object.fromEntries(serving.map((port) => [`homebox.tailXXXX.ts.net:${port}`, { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } }])) });
    const runCommand = (binary, args, options) => (args[0] === "serve" ? Promise.resolve({ ok: true, stdout: serveStatus(), stderr: "" }) : withRealTar(binary, args, options));
    const own = [{ Names: "bp-demo", Ports: "127.0.0.1:8080->80/tcp", Labels: "io.boxpilot.app=demo" }];
    const { apps, backupRoot, calls, containers, advance } = await setup({ lanAddress: "0.0.0.0", hostListeners: async () => held, runCommand, dockerPs: own });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    await apps.reconfigure({ id: "demo", values: { exposure: "tailnet" } }, { checkpoint: false });
    serving.push(8080);
    held.push({ protocol: "tcp", address: "100.64.0.10", port: 8080, scope: "address", process: { name: "tailscaled", pid: 812 } });
    calls.length = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      advance(60_000);
      await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).rejects.toThrow("Demo was not restored; nothing was changed. Port 8080 is taken on the tailnet address");
    }
    expect(await backupsOf(backupRoot, "demo")).toEqual([made.artifact]);
    expect(calls.filter((call) => / (stop|start|up)(?: |$)/.test(call))).toEqual([]);
    expect(containers.get("bp-demo")).toMatchObject({ running: true });
  });

  it("takes no safety copy when this server has no tailnet address for the backup's tailnet-only ports", async () => {
    const tailnet = { address: "100.64.0.5" };
    const runCommand = async (binary, args, options) => {
      if (binary === "/usr/bin/tar") return fixedRun(testTar, args, options);
      if (args[0] === "ip") return tailnet.address ? { ok: true, stdout: tailnet.address, stderr: "" } : { ok: false, stdout: "", stderr: "Tailscale is stopped." };
      if (args[0] === "serve") return { ok: true, stdout: "{}", stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    };
    const { apps, backupRoot, catalogDirectory, calls, advance } = await setup({ runCommand });
    await writeFile(path.join(catalogDirectory, "relay.yaml"), [
      "schemaVersion: 2", "id: relay", "name: Relay", "category: T", "description: d", "image:", "  reference: x/relay:1",
      "ports:", "  - id: web", "    container: 8384", "    host: 8384", "  - id: sync", "    container: 22000", "    host: 22000", "    tailnet: address",
      "volumes:", "  - id: data", "    container: /data", "    path: data",
      "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "relay", values: { exposure: "tailnet" } });
    const made = await apps.backup({ id: "relay", keep: 5 });
    tailnet.address = null;
    calls.length = 0;
    advance(60_000);
    await expect(apps.restoreAppBackup({ id: "relay", backup: made.artifact })).rejects.toThrow("Relay was not restored; nothing was changed.");
    expect(await backupsOf(backupRoot, "relay")).toEqual([made.artifact]);
    expect(calls.filter((call) => / (stop|start|up)(?: |$)/.test(call))).toEqual([]);
  });

  // R5B3-3: the port check ran before the safety copy, which stops the app and starts it again. A
  // program waiting for one of its ports took it meanwhile, `up` after the swap failed "address
  // already in use", and the .replaced folder it left refused every retry. Asked again just before.
  it("asks about the ports again after the safety copy has had the app stopped", async () => {
    const held = [];
    const own = [{ Names: "bp-demo", Ports: "0.0.0.0:8080->80/tcp", Labels: "io.boxpilot.app=demo" }];
    const { apps, runDocker, catalogRoot, containers, advance } = await setup({ lanAddress: "0.0.0.0", hostListeners: async () => held, runCommand: withRealTar, dockerPs: own });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    const composeFile = path.join(catalogRoot, "demo", "compose.yaml");
    const compose = await readFile(composeFile, "utf8");
    const original = runDocker.getMockImplementation();
    let taken = false;
    runDocker.mockImplementation(async (binary, args, options) => {
      // While the safety copy has the app stopped, another program takes its port, once.
      if (args[0] === "compose" && args.includes("stop") && !taken) { taken = true; held.push(program("nginx", 8080)); }
      return original(binary, args, options);
    });
    advance(60_000);
    const failure = await apps.restoreAppBackup({ id: "demo", backup: made.artifact }).then(() => null, (error) => error);
    expect(failure?.message).toMatch(/^Demo was not restored; its current state was saved as \d{8}T\d{6}Z\.tar\.gz first, and nothing else was changed\. Port 8080 is taken on every address by process nginx \(pid 4242\)\./);
    expect(failure?.code).toBe("port_conflict");
    // Nothing swapped and nothing left behind: a retry once the port is free goes ahead.
    expect(await readdir(catalogRoot)).toEqual(["demo"]);
    expect(await readFile(composeFile, "utf8")).toBe(compose);
    expect(containers.get("bp-demo")).toMatchObject({ running: true });
    held.length = 0;
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).resolves.toMatchObject({ restored: true });
  });

  it("still takes the safety copy of a restore that goes ahead", async () => {
    const { apps, backupRoot, advance } = await setup({ runCommand: withRealTar });
    await apps.install({ id: "demo", values: { setup: [] } });
    const made = await apps.backup({ id: "demo", keep: 5 });
    advance(60_000);
    await expect(apps.restoreAppBackup({ id: "demo", backup: made.artifact })).resolves.toMatchObject({ restored: true, retainedOriginal: false });
    expect(await backupsOf(backupRoot, "demo")).toHaveLength(2);
  });
});

// Sweep 4: a restore starts a backup's compose file exactly as it was archived when the owner edited
// it by hand, or when its saved settings are missing or no longer fit the catalog. A backup is only
// as trustworthy as whoever last held it, and that file can ask Docker for anything root has. It is
// started only when it grants nothing past the catalog, when this server already runs that very
// file, or when the owner allowed exactly that file (its sha256), and the data folders a backup's
// settings name must pass what an install checks. Pipes and sockets in it are left out.
describe("a backup's compose file started as it was archived", () => {
  const backupsOf = async (backupRoot, id) => (await readdir(path.join(backupRoot, id))).filter((name) => /^\d{8}T\d{6}Z\.tar\.gz$/.test(name)).sort();
  const powerful = "services:\n  demo:\n    image: nginx:1.27\n    privileged: true\n    volumes:\n      - /:/host\n      - ./data:/data\n";
  const libraryManifest = ["schemaVersion: 2", "id: library", "name: Library", "category: T", "description: d", "image:", "  reference: x/library:1",
    "volumes:", "  - id: config", "    container: /config", "    path: config", "  - id: media", "    label: Media folder", "    container: /media", "    hostPath: /srv/media", "    configurable: true",
    "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30"].join("\n") + "\n";

  /** A backup written byte by byte, as whoever held the drive could write it. */
  async function craftedBackup(harness, { app = "demo", compose = powerful, state = { id: app, installed: true, rawEdited: true, values: {} }, env = "ADMIN_PASSWORD='x'\n", extra = [], name = "20260101T000000Z.tar.gz" } = {}) {
    await mkdir(path.join(harness.backupRoot, app), { recursive: true });
    await writeFile(path.join(harness.backupRoot, app, name), craftedTarGz([
      ...(state === null ? [] : [{ name: "boxpilot.json", body: typeof state === "string" ? state : JSON.stringify(state) }]),
      ...(compose === null ? [] : [{ name: "compose.yaml", body: compose }]),
      { name: ".env", body: env },
      { name: "data/", type: "dir" },
      ...extra,
    ]));
    return name;
  }
  async function installedDemo(options = {}) {
    const harness = await setup({ runCommand: withRealTar, ...options });
    await harness.apps.install({ id: "demo", values: { setup: [] } });
    const live = path.join(harness.catalogRoot, "demo");
    return { ...harness, live, compose: await readFile(path.join(live, "compose.yaml"), "utf8") };
  }
  /** Refused with the app exactly as it was: its files, its container, no safety copy, nothing stopped. */
  async function expectNothingChanged(harness, attempt, message) {
    harness.calls.length = 0;
    await expect(attempt).rejects.toThrow(message);
    expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toBe(harness.compose);
    expect(harness.containers.get("bp-demo")).toMatchObject({ running: true });
    expect(harness.calls.filter((call) => / (stop|start|up)(?: |$)/.test(call))).toEqual([]);
    expect((await readdir(harness.catalogRoot)).filter((entry) => entry !== "demo")).toEqual([]);
  }

  it("refuses a hand-edited one that runs privileged and mounts the server, and leaves the app as it was", async () => {
    const harness = await installedDemo();
    const backup = await craftedBackup(harness);
    await expectNothingChanged(harness, harness.apps.restoreAppBackup({ id: "demo", backup }), /^Demo was not restored; nothing was changed\. Its compose file would be started exactly as it was backed up, since it was edited by hand, and it gives Demo more than the catalog does: demo: runs privileged.*demo: mounts \/ \(the whole server\).*allow these settings in the restore dialog/);
    expect(await backupsOf(harness.backupRoot, "demo")).toEqual([backup]);
  });

  it("says what it would start before the restore, with the hash that allows it", async () => {
    const harness = await installedDemo();
    const backup = await craftedBackup(harness);
    const review = await harness.apps.reviewAppBackup({ id: "demo", backup });
    expect(review).toMatchObject({ id: "demo", backup, verbatim: true, reason: "edited", needsAllow: true, sameAsRunning: false, refusals: [], sha256: composeSha256(powerful) });
    expect(review.findings.map((finding) => [finding.service, finding.setting, Boolean(finding.system)])).toEqual([["demo", "privileged", true], ["demo", "volumes", true]]);
    // No file contents, no secrets: only what each setting is.
    expect(JSON.stringify(review)).not.toContain("ADMIN_PASSWORD");
  });

  it("starts exactly the file the owner allowed, and says so", async () => {
    const harness = await installedDemo();
    const backup = await craftedBackup(harness);
    const restored = await harness.apps.restoreAppBackup({ id: "demo", backup, allowCompose: composeSha256(powerful) });
    expect(restored).toMatchObject({ restored: true });
    expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toBe(powerful);
    expect(restored.warnings).toContainEqual(expect.stringMatching(/^Demo's compose file was started exactly as it was backed up, with the settings you allowed: demo: runs privileged/));
  });

  it("refuses a file other than the one allowed", async () => {
    const harness = await installedDemo();
    const backup = await craftedBackup(harness, { compose: `${powerful}    pid: host\n` });
    await expectNothingChanged(harness, harness.apps.restoreAppBackup({ id: "demo", backup, allowCompose: composeSha256(powerful) }), /It is not the compose file that was allowed/);
  });

  it("gates one with no saved settings, or settings that no longer fit, the same way", async () => {
    for (const [state, reason, why] of [[null, "no-settings", "the backup holds no saved settings"], [{ id: "demo", installed: true, values: { ports: { web: "not a port" } } }, "unfit", "its saved settings no longer fit the catalog"], ["{not json", "no-settings", "the backup holds no saved settings"]]) {
      const harness = await installedDemo();
      const backup = await craftedBackup(harness, { state });
      expect(await harness.apps.reviewAppBackup({ id: "demo", backup }), reason).toMatchObject({ verbatim: true, reason, needsAllow: true });
      await expectNothingChanged(harness, harness.apps.restoreAppBackup({ id: "demo", backup }), why);
    }
  });

  it("refuses outright a file that pulls in others, allowed or not", async () => {
    const harness = await installedDemo();
    const compose = "include:\n  - /etc/boxpilot/other.yaml\nservices:\n  demo:\n    image: nginx:1.27\n";
    const backup = await craftedBackup(harness, { compose });
    expect(await harness.apps.reviewAppBackup({ id: "demo", backup })).toMatchObject({ needsAllow: false, refusals: [expect.stringContaining("pulls in other compose files")] });
    await expectNothingChanged(harness, harness.apps.restoreAppBackup({ id: "demo", backup, allowCompose: composeSha256(compose) }), /so BoxPilot cannot tell what it would start/);
  });

  it("asks nothing of a powerful file this server already runs", async () => {
    // The owner's own edit, backed up and restored on the same server: it grants nothing new.
    const harness = await installedDemo();
    await harness.apps.editCompose({ id: "demo", compose: powerful }, { checkpoint: false });
    const made = await harness.apps.backup({ id: "demo", keep: 5 });
    expect(await harness.apps.reviewAppBackup({ id: "demo", backup: made.artifact })).toMatchObject({ verbatim: true, sameAsRunning: true, needsAllow: false });
    harness.advance(60_000);
    await expect(harness.apps.restoreAppBackup({ id: "demo", backup: made.artifact })).resolves.toMatchObject({ restored: true });
    expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toBe(powerful);
  });

  it("asks again when a variable in that file is decided by a different .env", async () => {
    const harness = await installedDemo();
    const variable = "services:\n  demo:\n    image: nginx:1.27\n    volumes:\n      - ${LIBRARY:-./data}:/library\n";
    await harness.apps.editCompose({ id: "demo", compose: variable }, { checkpoint: false });
    const made = await harness.apps.backup({ id: "demo", keep: 5 });
    // The same compose file, but its .env now names another folder.
    await writeFile(path.join(harness.live, ".env"), `${await readFile(path.join(harness.live, ".env"), "utf8")}LIBRARY=/srv/films\n`);
    expect(await harness.apps.reviewAppBackup({ id: "demo", backup: made.artifact })).toMatchObject({ sameAsRunning: false, needsAllow: true, findings: [expect.objectContaining({ setting: "volumes", variable: true })] });
    harness.advance(60_000);
    harness.compose = variable;
    await expectNothingChanged(harness, harness.apps.restoreAppBackup({ id: "demo", backup: made.artifact }), /named by a variable/);
  });

  it("leaves a normal restore as it was: the catalog writes the file again, whatever the archive held", async () => {
    const harness = await installedDemo();
    const backup = await craftedBackup(harness, { state: { id: "demo", installed: true, values: { ports: {}, env: {}, volumes: {} } } });
    expect(await harness.apps.reviewAppBackup({ id: "demo", backup })).toMatchObject({ verbatim: false, needsAllow: false, findings: [], sha256: null });
    const restored = await harness.apps.restoreAppBackup({ id: "demo", backup });
    expect(restored).toMatchObject({ restored: true });
    expect(restored.warnings ?? []).toEqual([]);
    const compose = await readFile(path.join(harness.live, "compose.yaml"), "utf8");
    expect(compose).not.toContain("privileged");
    expect(compose).not.toContain("/:/host");
  });

  it("refuses data folders an install would refuse, before anything changes", async () => {
    const harness = await setup({ runCommand: withRealTar });
    await writeFile(path.join(harness.catalogDirectory, "library.yaml"), libraryManifest);
    for (const [folder, why] of [["/etc/cron.d", "points at a protected system location"], ["/srv/../etc", "must be a clean absolute path"], ["/srv//x", "must be a clean absolute path (no empty, . or .. segments)"], ["relative/path", "must be a clean absolute path"]]) {
      for (const rawEdited of [false, true]) {
        const backup = await craftedBackup(harness, { app: "library", compose: "services:\n  library:\n    image: x/library:1\n", state: { id: "library", installed: true, ...(rawEdited ? { rawEdited } : {}), values: { volumes: { media: folder } } } });
        harness.calls.length = 0;
        await expect(harness.apps.restoreAppBackup({ id: "library", backup }), folder).rejects.toThrow(`Library was not restored; nothing was changed. The backup's settings point Library at data folders an install would refuse: Media folder is set to ${JSON.stringify(folder)}, which ${why}`);
        expect(harness.calls.filter((call) => / (stop|start|up)(?: |$)/.test(call))).toEqual([]);
        expect(await readdir(harness.catalogRoot)).toEqual([]);
        expect((await harness.apps.reviewAppBackup({ id: "library", backup })).refusals).toEqual([expect.stringContaining(why)]);
      }
    }
    // The catalog's own default, as an install takes it.
    const backup = await craftedBackup(harness, { app: "library", compose: "services:\n  library:\n    image: x/library:1\n", state: { id: "library", installed: true, values: { volumes: { media: "/srv/media" } } } });
    await expect(harness.apps.restoreAppBackup({ id: "library", backup })).resolves.toMatchObject({ restored: true });
  });

  // Linux only: links, named pipes and GNU tar's listing, which the single-path restore reads.
  describe.skipIf(onWindows)("on Linux", () => {
    // Resolves the link against the host and compares ownership, which needs Linux's own chown.
    it.skipIf(!onLinux)("refuses a data folder reached through a link", async () => {
      const harness = await setup({ runCommand: withRealTar });
      await writeFile(path.join(harness.catalogDirectory, "library.yaml"), libraryManifest);
      const real = await mkdtemp(path.join(os.tmpdir(), "boxpilot-films-")); directories.push(real);
      const linked = `${real}-link`; directories.push(linked);
      await symlink(real, linked);
      const backup = await craftedBackup(harness, { app: "library", compose: "services:\n  library:\n    image: x/library:1\n", state: { id: "library", installed: true, values: { volumes: { media: `${linked}/films` } } } });
      await expect(harness.apps.restoreAppBackup({ id: "library", backup })).rejects.toThrow(`Media folder is set to ${linked}/films, and ${linked} on the way there is a link to ${real}`);
      expect(await readdir(harness.catalogRoot)).toEqual([]);
    });

    it("lists a mount of the app's folder that the archive made a link out of it", async () => {
      const harness = await installedDemo();
      const compose = "services:\n  demo:\n    image: nginx:1.27\n    volumes:\n      - ./data:/data\n      - ./evil:/host\n";
      const backup = await craftedBackup(harness, { compose, extra: [{ name: "evil", type: "symlink", linkname: "/" }] });
      await expectNothingChanged(harness, harness.apps.restoreAppBackup({ id: "demo", backup }), "demo: mounts evil from the app's folder, which in this backup is a link to /");
    });

    it("leaves out pipes, and says which", async () => {
      const harness = await installedDemo();
      const backup = await craftedBackup(harness, { compose: harness.compose, state: { id: "demo", installed: true, values: { ports: {}, env: {}, volumes: {} } }, extra: [{ name: "data/queue", type: "fifo" }, { name: "data/keep.txt", body: "kept" }] });
      const restored = await harness.apps.restoreAppBackup({ id: "demo", backup });
      expect(restored.warnings).toEqual([expect.stringMatching(/^Not restored: data\/queue, a pipe, socket or device in the backup/)]);
      await expect(lstat(path.join(harness.live, "data", "queue"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(harness.live, "data", "keep.txt"), "utf8")).toBe("kept");
      // One folder restored on its own, the same.
      const one = await harness.apps.restoreAppBackupPath({ id: "demo", backup, path: "data" });
      expect(one.warnings).toEqual([expect.stringMatching(/^Not restored: data\/queue/)]);
      await expect(lstat(path.join(harness.live, "data", "queue"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.skipIf(!onLinux)("checks a compose file or settings restored on their own as a whole restore would", async () => {
      const harness = await installedDemo();
      const backup = await craftedBackup(harness);
      await expect(harness.apps.restoreAppBackupPath({ id: "demo", backup, path: "compose.yaml" })).rejects.toThrow(/^compose\.yaml was not restored; nothing was changed\. Demo would be started with it exactly as it is, and it gives Demo more than the catalog does: demo: runs privileged/);
      expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toBe(harness.compose);
      await writeFile(path.join(harness.catalogDirectory, "library.yaml"), libraryManifest);
      const films = await mkdtemp(path.join(os.tmpdir(), "boxpilot-films-")); directories.push(films);
      await harness.apps.install({ id: "library", values: { volumes: { media: films } } });
      const settings = await craftedBackup(harness, { app: "library", compose: null, state: { id: "library", installed: true, values: { volumes: { media: "/etc" } } } });
      const before = await readFile(path.join(harness.catalogRoot, "library", "boxpilot.json"), "utf8");
      await expect(harness.apps.restoreAppBackupPath({ id: "library", backup: settings, path: "boxpilot.json" })).rejects.toThrow(/^boxpilot\.json was not restored; nothing was changed\. The backup's settings point Library at data folders an install would refuse: Media folder is set to "\/etc"/);
      expect(await readFile(path.join(harness.catalogRoot, "library", "boxpilot.json"), "utf8")).toBe(before);
    });
  });
});

// R5S2-1: a data folder that resolves somewhere other than where it says was mounted anyway. For a
// manifest's own default (or the owner typing it) writeProject only skipped its mkdir and chown, and
// a link to an ordinary folder was not looked at at all; the compose file still named the link and
// Docker followed it. A download client that can write /srv/media could swap a folder inside it for
// a link, and the next deploy of the app whose folder that was would mount the link's target.
describe("a data folder that is not where it says it is", () => {
  const tube = (hostPath) => ["schemaVersion: 2", "id: tube", "name: Tube", "category: T", "description: d", "image:", "  reference: x/tube:1",
    "volumes:", "  - id: downloads", "    label: Downloads folder", "    container: /downloads", `    hostPath: ${hostPath}`, "    configurable: true", "    backup: false",
    "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30"].join("\n") + "\n";
  const posix = (target) => String(target).replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");
  /**
   * The server as Docker would find it: `from` a link to `to`, for the realpath the deployer is given.
   * (Patching the builtin with syncBuiltinESMExports does not reach a module vitest loaded.)
   */
  const links = new Map();
  async function withLink(from, to, run) {
    links.set(from, to);
    try { return await run(); } finally { links.delete(from); }
  }
  const realpathOf = async (target) => {
    const at = posix(target);
    for (const [from, to] of links) if (at === from || at.startsWith(`${from}/`)) return `${to}${at.slice(from.length)}`;
    return realpath(target);
  };
  async function tubeHarness(hostPath, linked, options = {}) {
    const chowned = [];
    const harness = await setup({
      ...options,
      realpathOf,
      chownDirectory: async (target) => { chowned.push(posix(target)); },
      // The folder itself as lstat sees it: the link, or (when a folder above it is the link) a folder.
      // Nothing under /srv is touched on the machine running the tests: every folder there is a folder.
      lstatPath: async (target) => (posix(target) === linked ? { uid: 0, isSymbolicLink: () => true, isDirectory: () => false } : posix(target).startsWith("/srv/") ? { uid: 0, isSymbolicLink: () => false, isDirectory: () => true } : lstat(target)),
    });
    await writeFile(path.join(harness.catalogDirectory, "tube.yaml"), tube(hostPath));
    return { ...harness, chowned };
  }

  for (const [what, values] of [["the manifest's default", {}], ["the default typed by the owner", { volumes: { downloads: "/srv/media/youtube" } }]]) {
    it(`refuses ${what} when it is a link into a protected place`, async () => {
      const harness = await tubeHarness("/srv/media/youtube", "/srv/media/youtube");
      await withLink("/srv/media/youtube", "/etc/cron.d", async () => {
        await expect(harness.apps.install({ id: "tube", values })).rejects.toThrow("Tube's Downloads folder /srv/media/youtube resolves to /etc/cron.d, a protected system location");
      });
      expect(harness.calls.filter((call) => / up /.test(call))).toEqual([]);
      expect(harness.chowned).toEqual([]);
    });

    it(`refuses ${what} when it is a link to an ordinary folder`, async () => {
      const harness = await tubeHarness("/srv/media/youtube", "/srv/media/youtube");
      await withLink("/srv/media/youtube", "/srv/other-app/data", async () => {
        await expect(harness.apps.install({ id: "tube", values })).rejects.toThrow("Tube's Downloads folder /srv/media/youtube is a link to /srv/other-app/data");
      });
      expect(harness.calls.filter((call) => / up /.test(call))).toEqual([]);
      expect(harness.chowned).toEqual([]);
    });
  }

  it("refuses one reached through a link further up", async () => {
    const harness = await tubeHarness("/srv/media/youtube", "/srv/media");
    await withLink("/srv/media", "/srv/other-app", async () => {
      await expect(harness.apps.install({ id: "tube" })).rejects.toThrow("Tube's Downloads folder /srv/media/youtube goes through a link: it is /srv/other-app/youtube");
    });
    expect(harness.chowned).toEqual([]);
  });

  it("refuses a restore that would start the app on one, though a restore deploys nothing", async () => {
    const harness = await tubeHarness("/srv/media/youtube", "/srv/nothing-linked", { runCommand: withRealTar });
    const backup = "20260101T000000Z.tar.gz";
    await mkdir(path.join(harness.backupRoot, "tube"), { recursive: true });
    await writeFile(path.join(harness.backupRoot, "tube", backup), craftedTarGz([
      { name: "boxpilot.json", body: JSON.stringify({ id: "tube", installed: true, values: { volumes: {} } }) },
      { name: "compose.yaml", body: "services:\n  tube:\n    image: x/tube:1\n" },
      { name: ".env", body: "" },
    ]));
    await withLink("/srv/media/youtube", "/srv/other-app/data", async () => {
      await expect(harness.apps.restoreAppBackup({ id: "tube", backup })).rejects.toThrow("Tube was not restored; nothing was changed. The backup's settings point Tube at data folders an install would refuse: Downloads folder is set to /srv/media/youtube, which is /srv/other-app/data on this server: a link on the way leads somewhere else");
    });
    expect(await readdir(harness.catalogRoot)).toEqual([]);
  });

  it("refuses it at every deploy, not only the first", async () => {
    const harness = await tubeHarness("/srv/media/youtube", "/srv/nothing-linked");
    await harness.apps.install({ id: "tube" });
    await withLink("/srv/media/youtube", "/srv/other-app/data", async () => {
      await expect(harness.apps.reconfigure({ id: "tube", values: {} }, { checkpoint: false })).rejects.toThrow("/srv/media/youtube goes through a link: it is /srv/other-app/data");
      await expect(harness.apps.update({ id: "tube" }, { checkpoint: false })).rejects.toThrow("/srv/media/youtube goes through a link: it is /srv/other-app/data");
    });
  });
});

// R5S2-2: a hard link is a regular file, so a crafted archive could make boxpilot.json, compose.yaml
// or .env the same file as one in the app's data folder, and every check passed. Once restored, the
// container could rewrite its own project through its volume: the settings the next update reads,
// and the compose file the restore's own check had just looked at.
// Linux only: GNU tar's hard links, and their link counts.
describe.skipIf(onWindows)("a crafted backup that hard-links the app's own files into its data", () => {
  async function withAlias(name, { state = { id: "demo", installed: true, values: { ports: {}, env: {}, volumes: {} } } } = {}) {
    const harness = await setup({ runCommand: withRealTar });
    await harness.apps.install({ id: "demo", values: { setup: [] } });
    const live = path.join(harness.catalogRoot, "demo");
    const compose = await readFile(path.join(live, "compose.yaml"), "utf8");
    const files = { "boxpilot.json": JSON.stringify(state), "compose.yaml": compose, ".env": "ADMIN_PASSWORD='x'\n" };
    const backup = "20260101T000000Z.tar.gz";
    await mkdir(path.join(harness.backupRoot, "demo"), { recursive: true });
    await writeFile(path.join(harness.backupRoot, "demo", backup), craftedTarGz([
      { name: "data/", type: "dir" },
      { name: "data/alias", body: files[name] },
      ...Object.entries(files).map(([file, body]) => (file === name ? { name: file, type: "hardlink", linkname: "data/alias" } : { name: file, body })),
    ]));
    return { ...harness, live, compose, backup };
  }

  for (const name of ["boxpilot.json", "compose.yaml", ".env"]) {
    it(`refuses one whose ${name} is the same file as one in its data`, async () => {
      const harness = await withAlias(name, name === "compose.yaml" ? { state: { id: "demo", installed: true, rawEdited: true, values: {} } } : {});
      harness.calls.length = 0;
      await expect(harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup })).rejects.toThrow(`Demo was not restored; nothing was changed. In this backup ${name} is a link`);
      expect(await readFile(path.join(harness.live, "compose.yaml"), "utf8")).toBe(harness.compose);
      expect(harness.calls.filter((call) => / (stop|start|up)(?: |$)/.test(call))).toEqual([]);
      expect(await readdir(harness.catalogRoot)).toEqual(["demo"]);
    });
  }

  it("restores the project as files of its own, never shared with anything the backup held", async () => {
    // A hard link between two of the app's own data files is its own business and comes back.
    const harness = await withAlias("none");
    await writeFile(path.join(harness.backupRoot, "demo", harness.backup), craftedTarGz([
      { name: "boxpilot.json", body: JSON.stringify({ id: "demo", installed: true, rawEdited: true, values: {} }) },
      { name: "compose.yaml", body: harness.compose },
      { name: ".env", body: "ADMIN_PASSWORD='x'\n" },
      { name: "data/", type: "dir" },
      { name: "data/a", body: "shared" },
      { name: "data/b", type: "hardlink", linkname: "data/a" },
    ]));
    await expect(harness.apps.restoreAppBackup({ id: "demo", backup: harness.backup })).resolves.toMatchObject({ restored: true });
    for (const name of ["boxpilot.json", "compose.yaml", ".env"]) expect((await stat(path.join(harness.live, name))).nlink, name).toBe(1);
    expect((await stat(path.join(harness.live, "data", "b"))).nlink).toBe(2);
  });
});

// R5B3-4: a folder backups leave out on purpose (downloaded models, a cache) that the owner moved to
// another disk with a link in its place was dropped by every restore since links were refused there,
// where it used to be kept. The link is carried as itself when where it leads passes what an install
// checks a chosen folder against: never into a protected location, nor into BoxPilot's own folders.
describe("an owner's link at a folder backups leave out", () => {
  const keepManifest = [
    "schemaVersion: 2", "id: keep", "name: Keep", "category: T", "description: d",
    "image:", "  reference: x/keep:1",
    "volumes:",
    "  - id: data", "    container: /data", "    path: data",
    "  - id: models", "    container: /models", "    path: models", "    backup: false",
    "health:", "  kind: running", "  stableSeconds: 1", "  timeoutSeconds: 30",
  ].join("\n") + "\n";

  async function linked(target) {
    const harness = await setup({ runCommand: withRealTar });
    await writeFile(path.join(harness.catalogDirectory, "keep.yaml"), keepManifest);
    await harness.apps.install({ id: "keep" });
    const live = path.join(harness.catalogRoot, "keep");
    const made = await harness.apps.backup({ id: "keep", keep: 5 });
    await rm(path.join(live, "models"), { recursive: true, force: true });
    await symlink(target, path.join(live, "models"), "junction"); // a junction on Windows, which needs no privilege; ignored elsewhere
    harness.advance(60_000);
    return { ...harness, live, made };
  }

  it("carries a link to the owner's own disk through a restore, as the link it is", async () => {
    const disk = await mkdtemp(path.join(os.tmpdir(), "boxpilot-models-disk-")); directories.push(disk);
    await writeFile(path.join(disk, "llama.gguf"), "forty gigabytes");
    const { apps, live, made, catalogRoot } = await linked(disk);
    const restored = await apps.restoreAppBackup({ id: "keep", backup: made.artifact });
    expect(restored.warnings ?? []).toEqual([]);
    expect((await lstat(path.join(live, "models"))).isSymbolicLink()).toBe(true);
    expect(await realpath(path.join(live, "models"))).toBe(await realpath(disk));
    expect(await readFile(path.join(disk, "llama.gguf"), "utf8")).toBe("forty gigabytes");
    expect(await readdir(catalogRoot)).toEqual(["keep"]);
  });

  it.skipIf(!onLinux)("leaves behind a link into BoxPilot's own folders, and says so", async () => {
    const harness = await setup({ runCommand: withRealTar });
    const other = path.join(harness.catalogRoot, "other-app-data");
    await mkdir(other);
    await writeFile(path.join(harness.catalogDirectory, "keep.yaml"), keepManifest);
    await harness.apps.install({ id: "keep" });
    const live = path.join(harness.catalogRoot, "keep");
    const made = await harness.apps.backup({ id: "keep", keep: 5 });
    await rm(path.join(live, "models"), { recursive: true, force: true });
    await symlink(other, path.join(live, "models"), "junction");
    harness.advance(60_000);
    const restored = await harness.apps.restoreAppBackup({ id: "keep", backup: made.artifact });
    expect(restored.warnings).toEqual([expect.stringMatching(/^Not kept from the app folder: models is a link to .+, inside BoxPilot's own folders/)]);
    expect(await lstat(path.join(live, "models")).then((info) => info.isSymbolicLink(), () => false)).toBe(false);
    expect(await readdir(other)).toEqual([]);
  });

  // Linux only: /usr must be the protected /usr.
  it.skipIf(onWindows)("leaves behind a link into a protected location, and says so", async () => {
    const { apps, live, made } = await linked("/usr");
    const restored = await apps.restoreAppBackup({ id: "keep", backup: made.artifact });
    expect(restored.warnings).toEqual([expect.stringMatching(/^Not kept from the app folder: models is a link to \/usr, a protected system location/)]);
    expect(await lstat(path.join(live, "models")).then((info) => info.isSymbolicLink(), () => false)).toBe(false);
  });
});

// R5B3-1: an owner who moved an app's data folder to another disk and left a link in its place got
// backups that held only the link: tar archives a link as a link. The rehearsal passed them, and the
// restore refused them saying BoxPilot never makes such a backup. A backup now looks at what it would
// archive first, never through a link, and refuses before anything stops; the rehearsal fails one
// that holds a folder as a link; the restore's refusal says how such a backup came to be.
describe("a folder a backup archives that has become a link", () => {
  async function movedAway() {
    const harness = await setup({ runCommand: withRealTar });
    await harness.apps.install({ id: "demo", values: { setup: [] } });
    const live = path.join(harness.catalogRoot, "demo");
    const disk = await mkdtemp(path.join(os.tmpdir(), "boxpilot-otherdisk-")); directories.push(disk);
    await writeFile(path.join(disk, "notes.txt"), "moved to another disk");
    await rm(path.join(live, "data"), { recursive: true, force: true });
    await symlink(disk, path.join(live, "data"), "junction"); // a junction on Windows, which needs no privilege; ignored elsewhere
    return { ...harness, live, disk };
  }

  it("refuses the backup before anything stops, and says what to do", async () => {
    const { apps, calls, containers, backupRoot, live, disk } = await movedAway();
    calls.length = 0;
    const failure = await apps.backup({ id: "demo", keep: 5 }).then(() => null, (error) => error);
    expect(failure?.message).toMatch(/^Demo was not backed up; nothing was stopped\. In its folder data is a link to /);
    expect(failure?.message).toContain(disk);
    expect(failure?.message).toMatch(/a backup would hold only the link/);
    expect(calls.filter((call) => / (stop|start|up)(?: |$)/.test(call))).toEqual([]);
    expect(containers.get("bp-demo")).toMatchObject({ running: true });
    expect((await readdir(path.join(backupRoot, "demo")).catch(() => [])).filter((name) => name.includes(".tar.gz"))).toEqual([]);
    expect(await readdir(live)).not.toContain(".boxpilot-backup-in-progress.json");
    // A checkpoint is a backup: the change it guards is not made without it.
    await expect(apps.update({ id: "demo" })).rejects.toThrow(/^Demo was not backed up; nothing was stopped\./);
  });

  it("fails the rehearsal of a backup that holds a folder as a link", async () => {
    const { apps, backupRoot, live } = await movedAway();
    const backup = "20260101T000000Z.tar.gz";
    await mkdir(path.join(backupRoot, "demo"), { recursive: true });
    await writeFile(path.join(backupRoot, "demo", backup), craftedTarGz([
      { name: "boxpilot.json", body: await readFile(path.join(live, "boxpilot.json"), "utf8") },
      { name: "compose.yaml", body: await readFile(path.join(live, "compose.yaml"), "utf8") },
      { name: ".env", body: await readFile(path.join(live, ".env"), "utf8") },
      { name: "data", type: "symlink", linkname: "/mnt/disk2/demo" },
    ]));
    await writeFile(path.join(backupRoot, "demo", "20260101T000000Z.json"), JSON.stringify({ contents: ["boxpilot.json", "compose.yaml", ".env", "data"] }));
    const verdict = await apps.verifyAppBackup({ id: "demo", backup });
    expect(verdict).toMatchObject({ verified: false });
    expect(verdict.reason).toMatch(/^The archive holds data as a link, not the folder and what is in it/);
  });

  // Linux only: unpacking a symbolic link needs a privilege on Windows.
  it.skipIf(onWindows)("refuses to restore one, saying how such a backup came to be", async () => {
    const { apps, backupRoot, live } = await movedAway();
    const backup = "20260101T000000Z.tar.gz";
    await rm(path.join(live, "data")); await mkdir(path.join(live, "data"));
    await mkdir(path.join(backupRoot, "demo"), { recursive: true });
    await writeFile(path.join(backupRoot, "demo", backup), craftedTarGz([
      { name: "boxpilot.json", body: await readFile(path.join(live, "boxpilot.json"), "utf8") },
      { name: "compose.yaml", body: await readFile(path.join(live, "compose.yaml"), "utf8") },
      { name: ".env", body: await readFile(path.join(live, ".env"), "utf8") },
      { name: "data", type: "symlink", linkname: "/mnt/disk2/demo" },
    ]));
    const failure = await apps.restoreAppBackup({ id: "demo", backup }).then(() => null, (error) => error);
    expect(failure?.message).toMatch(/^Demo was not restored; nothing was changed\. In this backup data is a link/);
    expect(failure?.message).not.toMatch(/never holds/);
    expect(failure?.message).toMatch(/holds only that link and none of what it pointed at/);
  });
});

describe("whether the catalog offers an update", () => {
  const pinned = `sha256:${"a".repeat(64)}`;
  it("offers a new tag or a new digest, and not the same tag pinned by digest", () => {
    expect(isCatalogUpdate("nginx:1.27", "nginx:1.28")).toBe(true);
    expect(isCatalogUpdate("nginx:1.27", `nginx:1.28@${pinned}`)).toBe(true);
    expect(isCatalogUpdate(`nginx:1.27@sha256:${"b".repeat(64)}`, `nginx:1.27@${pinned}`)).toBe(true);
    // The catalog pinned the digest of the release this app already runs: nothing to do.
    expect(isCatalogUpdate("nginx:1.27", `nginx:1.27@${pinned}`)).toBe(false);
    expect(isCatalogUpdate("nginx:1.2", `nginx:1.27@${pinned}`)).toBe(true);
    expect(isCatalogUpdate("nginx:1.27", "nginx:1.27")).toBe(false);
    expect(isCatalogUpdate(null, "nginx:1.27")).toBe(false);
  });
});

describe("which image a backup or saved history may pin", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  it("takes the catalog's repository at another tag or digest, and nothing shaped otherwise", () => {
    expect(catalogImagePin("ghcr.io/acme/app:1.0", "ghcr.io/acme/app:2.0")).toBe("ghcr.io/acme/app:1.0");
    expect(catalogImagePin(`ghcr.io/acme/app:1.0@${digest}`, "ghcr.io/acme/app:2.0")).toBe(`ghcr.io/acme/app:1.0@${digest}`);
    expect(catalogImagePin(`ghcr.io/acme/app@${digest}`, "ghcr.io/acme/app:2.0")).toBe(`ghcr.io/acme/app@${digest}`);
    expect(catalogImagePin("localhost:5000/app:1", "localhost:5000/app:2")).toBe("localhost:5000/app:1");
    expect(catalogImagePin("evil.example/app:1.0", "ghcr.io/acme/app:2.0")).toBeNull();
    // Compose expands ${...} from the app's .env: a pin carrying one would send a secret in the pull.
    expect(catalogImagePin("ghcr.io/acme/app:1.0@sha256:${SECRET_TOKEN}", "ghcr.io/acme/app:2.0")).toBeNull();
    expect(catalogImagePin("ghcr.io/acme/app:${TAG}", "ghcr.io/acme/app:2.0")).toBeNull();
    // Only a sha256 digest may follow an @, never another reference.
    expect(catalogImagePin("ghcr.io/acme/app:1.0@evil.example/x:1", "ghcr.io/acme/app:2.0")).toBeNull();
    expect(catalogImagePin("ghcr.io/acme/app:1.0\nprivileged: true", "ghcr.io/acme/app:2.0")).toBeNull();
    expect(catalogImagePin("", "ghcr.io/acme/app:2.0")).toBeNull();
  });
});

// M91: restore from anywhere. Backups a restore cannot reach do the owner no good.
describe.skipIf(onWindows)("an app's backups after a rebuild or Delete data", () => {
  // Linux only: needs /usr/bin/tar.
  it("records a restore's safety copy as one, so a restore looking for the newest data never takes it", async () => {
    const { apps, catalogRoot, advance } = await setup();
    await apps.install({ id: "demo" });
    await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "precious");
    const first = await apps.backup({ id: "demo" });
    advance(60_000);
    await apps.restoreAppBackup({ id: "demo", backup: first.artifact });
    const listed = (await apps.listAppBackups({ id: "demo" })).backups;
    expect(listed.map((backup) => [backup.artifact === first.artifact, backup.safetyCopy])).toEqual([[false, true], [true, false]]);
  });

  // M91 review: an earlier release's record could not say whether an archive was a restore's safety
  // copy of the app installed empty, nor a nightly of an app a snapshot restore installed without its
  // data. Every record now says which release wrote it, and the second when it is so.
  it("records which release wrote each backup, and a backup of an app a snapshot restore installed without its data as such", async () => {
    const { apps, catalogRoot, backupRoot, advance } = await setup();
    await apps.install({ id: "demo" });
    const recordOf = async (artifact) => JSON.parse(await readFile(path.join(backupRoot, "demo", artifact.replace(/\.tar\.gz$/, ".json")), "utf8"));
    const plain = await apps.backup({ id: "demo" });
    expect(await recordOf(plain.artifact)).toMatchObject({ recordVersion: 2, id: "demo" });
    expect((await recordOf(plain.artifact)).snapshotRestore).toBeUndefined();
    const stateFile = path.join(catalogRoot, "demo", "boxpilot.json");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    const snapshot = "machine-snapshot-20260820T020000Z-abcdef12.tar.gz";
    await writeFile(stateFile, JSON.stringify({ ...state, restoredFrom: snapshot, restoredInstalledAt: "2026-08-21T09:00:00.000Z" }));
    advance(60_000);
    const empty = await apps.backup({ id: "demo" });
    expect(await recordOf(empty.artifact)).toMatchObject({ recordVersion: 2, snapshotRestore: { snapshot, installedAt: "2026-08-21T09:00:00.000Z", dataFrom: null } });
    await writeFile(stateFile, JSON.stringify({ ...state, restoredFrom: snapshot, restoredInstalledAt: "2026-08-21T09:00:00.000Z", restoredDataFrom: "20260816T030000Z.tar.gz" }));
    advance(60_000);
    const whole = await apps.backup({ id: "demo" });
    expect(await recordOf(whole.artifact)).toMatchObject({ snapshotRestore: { dataFrom: "20260816T030000Z.tar.gz" } });
  });

  it("lists the archives only on the backup drive, and restores one by copying it in first", async () => {
    const mount = await mkdtemp(path.join(os.tmpdir(), "boxpilot-backup-drive-")); directories.push(mount);
    process.env.BOXPILOT_BACKUP_SYNC_MOUNT = mount;
    try {
      const { apps, catalogRoot, backupRoot, advance } = await setup();
      await apps.install({ id: "demo" });
      await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "thursday's data");
      const thursday = await apps.backup({ id: "demo" });
      // What the nightly mirror left on the drive; this server, rebuilt since, no longer has it.
      const drive = path.join(mount, "boxpilot-local-mirror", "application-backups", "demo");
      await mkdir(drive, { recursive: true });
      for (const name of [thursday.artifact, thursday.artifact.replace(/\.tar\.gz$/, ".json")]) {
        await writeFile(path.join(drive, name), await readFile(path.join(backupRoot, "demo", name)));
        await rm(path.join(backupRoot, "demo", name));
      }
      advance(60_000);
      const listed = await apps.listAppBackups({ id: "demo" });
      expect(listed.backups).toEqual([expect.objectContaining({ artifact: thursday.artifact, location: "drive", checksumSha256: thursday.checksumSha256 })]);
      expect(listed.drive).toEqual({ answered: true, onlyThere: 1 });
      await expect(apps.reviewAppBackup({ id: "demo", backup: thursday.artifact })).resolves.toMatchObject({ backup: thursday.artifact });

      await writeFile(path.join(catalogRoot, "demo", "data", "file.txt"), "empty after the rebuild");
      await expect(apps.restoreAppBackup({ id: "demo", backup: thursday.artifact })).resolves.toMatchObject({ restored: true });
      expect(await readFile(path.join(catalogRoot, "demo", "data", "file.txt"), "utf8")).toBe("thursday's data");
      // Now on this server too, and listed once.
      expect((await apps.listAppBackups({ id: "demo" })).backups.filter((backup) => backup.artifact === thursday.artifact)).toEqual([expect.objectContaining({ location: "local" })]);
    } finally {
      delete process.env.BOXPILOT_BACKUP_SYNC_MOUNT;
    }
  });

  it("takes the archive it fetched from the backup drive away again when the restore is refused", async () => {
    const mount = await mkdtemp(path.join(os.tmpdir(), "boxpilot-backup-drive-")); directories.push(mount);
    process.env.BOXPILOT_BACKUP_SYNC_MOUNT = mount;
    try {
      const { apps, backupRoot } = await setup();
      await apps.install({ id: "demo" });
      const drive = path.join(mount, "boxpilot-local-mirror", "application-backups", "demo");
      await mkdir(drive, { recursive: true });
      await writeFile(path.join(drive, "20260816T030000Z.tar.gz"), "not an archive");
      await expect(apps.restoreAppBackup({ id: "demo", backup: "20260816T030000Z.tar.gz" })).rejects.toThrow();
      expect(await readdir(path.join(backupRoot, "demo")).catch(() => [])).not.toContain("20260816T030000Z.tar.gz");
    } finally {
      delete process.env.BOXPILOT_BACKUP_SYNC_MOUNT;
    }
  });

  describe("a restore and the backup drive's copy of the same archive", () => {
    /** An app with one backup, on this server and on the drive. */
    async function mirrored(options) {
      const mount = await mkdtemp(path.join(os.tmpdir(), "boxpilot-backup-drive-")); directories.push(mount);
      vi.stubEnv("BOXPILOT_BACKUP_SYNC_MOUNT", mount);
      const made = await setup(options);
      await made.apps.install({ id: "demo" });
      const file = path.join(made.catalogRoot, "demo", "data", "file.txt");
      await writeFile(file, "thursday's data");
      const { artifact } = await made.apps.backup({ id: "demo" });
      const here = path.join(made.backupRoot, "demo");
      const drive = path.join(mount, "boxpilot-local-mirror", "application-backups", "demo");
      await mkdir(drive, { recursive: true });
      const names = [artifact, artifact.replace(/\.tar\.gz$/, ".json")];
      for (const name of names) await writeFile(path.join(drive, name), await readFile(path.join(here, name)));
      await writeFile(file, "today's data");
      made.advance(60_000);
      return { ...made, artifact, names, here, drive, file };
    }
    afterEach(() => { vi.unstubAllEnvs(); });

    it("uses the drive's when this server's is damaged, for a whole restore and for one file", async () => {
      for (const restore of ["restoreAppBackup", "restoreAppBackupPath"]) {
        const { apps, artifact, here, drive, file } = await mirrored();
        await writeFile(path.join(here, artifact), "damaged");
        await expect(apps.reviewAppBackup({ id: "demo", backup: artifact })).resolves.toMatchObject({ backup: artifact });
        await apps[restore]({ id: "demo", backup: artifact, path: "data/file.txt" });
        expect(await readFile(file, "utf8")).toBe("thursday's data");
        expect(await readFile(path.join(here, artifact))).toEqual(await readFile(path.join(drive, artifact)));
      }
    });

    it("refuses when both are damaged, and leaves the app and both files as they were", async () => {
      const { apps, artifact, here, drive, file } = await mirrored();
      await writeFile(path.join(here, artifact), "damaged");
      await writeFile(path.join(drive, artifact), "damaged too");
      await expect(apps.restoreAppBackup({ id: "demo", backup: artifact })).rejects.toThrow(/failed its checksum.*The copy on the backup drive could not be used either/);
      expect(await readFile(file, "utf8")).toBe("today's data");
      expect(await readFile(path.join(here, artifact), "utf8")).toBe("damaged");
    });

    it("does not take another server's archive of the same name for a copy of the damaged one (U6)", async () => {
      const homebox = { id: "a".repeat(32), name: "homebox" };
      const { apps, artifact, names, here, drive, file } = await mirrored({ identity: async () => homebox });
      const record = JSON.parse(await readFile(path.join(drive, names[1]), "utf8"));
      expect(record.server).toEqual(homebox);
      await writeFile(path.join(drive, names[1]), JSON.stringify({ ...record, server: { id: "b".repeat(32), name: "attic" } }));
      await writeFile(path.join(here, artifact), "damaged");
      for (const restore of ["restoreAppBackup", "restoreAppBackupPath"]) {
        await expect(apps[restore]({ id: "demo", backup: artifact, path: "data/file.txt" })).rejects.toThrow("The backup drive's archive of that name was made by attic (bbbbbbbb)");
      }
      await expect(apps.reviewAppBackup({ id: "demo", backup: artifact })).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe("today's data");
      expect(await readFile(path.join(here, artifact), "utf8")).toBe("damaged");
    });

    // B4: the refusal said "Nothing was changed" with the archive left on the full disk.
    it("leaves nothing behind when there is no room for the copy, or for what it unpacks to", async () => {
      const { apps, artifact, names, here } = await mirrored({ freeBytesOf: async () => 0 });
      for (const name of names) await rm(path.join(here, name));
      await expect(apps.restoreAppBackup({ id: "demo", backup: artifact })).rejects.toThrow("no room to copy it here");
      expect((await readdir(here)).filter((name) => names.includes(name))).toEqual([]);
      // Room for the archive, not for what is in it.
      let asked = 0;
      const second = await mirrored({ freeBytesOf: async () => { asked += 1; return asked === 1 ? 1e12 : 0; }});
      for (const name of second.names) await rm(path.join(second.here, name));
      asked = 0;
      await expect(second.apps.restoreAppBackup({ id: "demo", backup: second.artifact })).rejects.toThrow("more than this server can take");
      expect((await readdir(second.here)).filter((name) => second.names.includes(name))).toEqual([]);
    });
  });

  it("says which apps that are not installed still have backups, after Delete data", async () => {
    const { apps } = await setup();
    await apps.install({ id: "demo" });
    await apps.backup({ id: "demo" });
    expect((await apps.countAppBackups()).notInstalled).toEqual([]);
    await apps.uninstall({ id: "demo", purge: true });
    const counted = await apps.countAppBackups();
    expect(counted.counts.demo).toBe(1);
    expect(counted.notInstalled).toEqual([{ id: "demo", name: "Demo", backups: 1, newestAt: expect.stringMatching(/^2026-08-19T12:00/) }]);
  });

  it("names the folder the owner chose when it leaves one out, not the catalog's default", async () => {
    const { apps, catalogDirectory } = await setup();
    // Resolved: a macOS tmpdir sits behind /var -> /private/var, a link an install refuses.
    const photos = await realpath(await mkdtemp(path.join(os.tmpdir(), "boxpilot-photos-"))); directories.push(photos);
    await writeFile(path.join(catalogDirectory, "gallery.yaml"), [
      "schemaVersion: 2", "id: gallery", "name: Gallery", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 80", "    host: 8095",
      "volumes:", "  - id: config", "    container: /config", "    path: config",
      "  - id: library", "    label: Photo library", "    container: /photos", "    hostPath: /srv/gallery", "    configurable: true", "    backup: false",
      "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
    ].join("\n") + "\n");
    await apps.install({ id: "gallery", values: { volumes: { library: photos } } });
    const made = await apps.backup({ id: "gallery" });
    expect(made.skippedHostPaths).toEqual([photos]);
    expect(made.skippedFolders).toEqual([{ label: "Photo library", path: photos }]);
    expect((await apps.listAppBackups({ id: "gallery" })).backups[0]).toMatchObject({ skippedHostPaths: [photos], skippedFolders: [{ label: "Photo library", path: photos }] });
  });
});

describe("updates you can trust (M59)", () => {
  const manifest = (image, { version = null, health = ["  kind: running"] } = {}) => [
    "schemaVersion: 2", "id: step", "name: Step", "category: T", "description: d",
    "image:", `  reference: ${image}`, ...(version ? [`  version: "${version}"`] : []),
    "ports:", "  - id: web", "    container: 80", "    host: 8080",
    "health:", ...health, "  stableSeconds: 4", "  timeoutSeconds: 30",
  ].join("\n") + "\n";
  async function installed(options = {}) {
    const context = await setup(options);
    const publish = async (image, extra) => {
      await rm(path.join(context.catalogDirectory, "step.yaml"), { force: true });
      await writeFile(path.join(context.catalogDirectory, "step.yaml"), manifest(image, extra));
    };
    await publish("app:1.0", { version: "1.0" });
    await context.apps.install({ id: "step" });
    const live = async () => (await context.apps.inspect({ id: "step" })).applications[0];
    // The new version starts, then exits: what an update that does not come up looks like.
    const original = context.runDocker.getMockImplementation();
    const breaking = (image) => context.runDocker.mockImplementation(async (binary, args, options) => {
      const result = await original(binary, args, options);
      if (args[0] === "compose" && args.includes("up") && (await readFile(args[args.indexOf("--file") + 1], "utf8").catch(() => "")).includes(image)) {
        const name = args[args.indexOf("--project-name") + 1];
        Object.assign(context.containers.get(name) ?? {}, { running: false, status: "exited", exitCode: 3 });
      }
      return result;
    });
    return { ...context, publish, live, breaking, original };
  }

  it("updates to the image that was approved, and to no other the catalog moved to since (ADR-023)", async () => {
    const { apps, publish, live } = await installed();
    await publish("app:2.0", { version: "2.0" });
    await publish("app:3.0", { version: "3.0" });
    await expect(apps.update({ id: "step", image: "app:2.0" }, { checkpoint: false })).rejects.toThrow(/newest version of Step is now 3\.0.*nothing was changed/);
    expect(await live()).toMatchObject({ installedImage: "app:1.0", updateAvailable: true });
    await apps.update({ id: "step", image: "app:3.0" }, { checkpoint: false });
    expect(await live()).toMatchObject({ installedImage: "app:3.0", updateAvailable: false });
  });

  it("holds an app at its version: no offer, Update refuses, and releasing it offers the version again", async () => {
    const { apps, publish, live } = await installed();
    await publish("app:2.0", { version: "2.0" });
    expect(await live()).toMatchObject({ updateAvailable: true, newerInCatalog: true, updateHold: null, skippedVersion: null });
    expect(await apps.setUpdatePolicy({ id: "step", hold: true })).toEqual({ id: "step", held: true, skipped: null, version: "2.0" });
    expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: true, updateHold: { at: expect.any(String) } });
    expect((await apps.checkUpdates()).applications[0]).toMatchObject({ updateAvailable: false, held: true });
    await expect(apps.update({ id: "step" }, { checkpoint: false })).rejects.toThrow(/held at its version.*Release the hold/);
    await apps.setUpdatePolicy({ id: "step", hold: false });
    expect(await live()).toMatchObject({ updateAvailable: true, updateHold: null });
    await apps.update({ id: "step" }, { checkpoint: false });
    expect(await live()).toMatchObject({ updateAvailable: false, installedImage: "app:2.0" });
  });

  it("never takes an app back a version: no offer, and an update, a settings change and an install over its data keep its image", async () => {
    const { apps, publish, live, catalogRoot } = await installed();
    await publish("app:1.6.870", { version: "1.6.870" });
    await apps.update({ id: "step" }, { checkpoint: false });
    await publish("app:1.5.939", { version: "1.5.939" });
    const runs = async () => (await readFile(path.join(catalogRoot, "step", "compose.yaml"), "utf8")).match(/image: "?(app:[^"\s]+)/)[1];
    expect(await live()).toMatchObject({ installedImage: "app:1.6.870", updateAvailable: false, newerInCatalog: false, pastCatalog: { version: "1.5.939" } });
    expect((await apps.checkUpdates()).applications[0]).toMatchObject({ updateAvailable: false });
    await expect(apps.update({ id: "step", image: "app:1.5.939" }, { checkpoint: false })).rejects.toThrow("nothing was changed");
    await apps.reconfigure({ id: "step", values: { ports: { web: 8090 } } }, { checkpoint: false });
    expect(await runs()).toBe("app:1.6.870");
    await apps.uninstall({ id: "step" });
    await apps.install({ id: "step" });
    expect(await runs()).toBe("app:1.6.870");
    await publish("app:1.6.1001", { version: "1.6.1001" });
    expect(await live()).toMatchObject({ updateAvailable: true });
    expect(await live()).not.toHaveProperty("pastCatalog");
    // With its data gone there is nothing to protect.
    await publish("app:1.5.939", { version: "1.5.939" });
    await apps.uninstall({ id: "step", purge: true });
    await apps.install({ id: "step" });
    expect(await runs()).toBe("app:1.5.939");
  });

  it("names every image an update moves, the parts beside the app included", async () => {
    const { publish, live, catalogDirectory } = await installed();
    expect(await live()).not.toHaveProperty("imageMoves");
    await publish("app:1.1", { version: "1.1" });
    expect((await live()).imageMoves).toEqual([{ service: "step", from: "app:1.0", to: "app:1.1" }]);
    const withPart = (await readFile(path.join(catalogDirectory, "step.yaml"), "utf8")).replace("health:", "sidecars:\n  - id: cache\n    image: valkey:9\nhealth:");
    await rm(path.join(catalogDirectory, "step.yaml"));
    await writeFile(path.join(catalogDirectory, "step.yaml"), withPart);
    expect((await live()).imageMoves).toEqual([{ service: "step", from: "app:1.0", to: "app:1.1" }, { service: "cache", from: null, to: "valkey:9" }]);
  });

  it("skips a version that started and did not come up, and offers the one after it", async () => {
    const { apps, publish, live, breaking } = await installed();
    await publish("app:2.0", { version: "2.0" });
    breaking("app:2.0");
    await expect(apps.update({ id: "step" }, { checkpoint: false })).rejects.toThrow(/previous image was restored/);
    expect(await live()).toMatchObject({
      updateAvailable: false, newerInCatalog: true,
      skippedVersion: { reference: "app:2.0", version: "2.0", why: expect.stringMatching(/^the update failed: Step stopped as soon as it started \(exit code 3\)/) },
    });
    expect((await apps.checkUpdates()).applications[0]).toMatchObject({ updateAvailable: false, skipped: "app:2.0" });
    // The catalog moves on: the skip was for that version only.
    await publish("app:2.1", { version: "2.1" });
    expect(await live()).toMatchObject({ updateAvailable: true, skippedVersion: null });
  });

  it("does not skip a version whose update failed before it started: a pull may work tomorrow", async () => {
    const { apps, publish, live, runDocker, original } = await installed();
    await publish("app:2.0");
    runDocker.mockImplementation(async (binary, args, options) => (args[0] === "compose" && args.includes("pull") ? { ok: false, stdout: "", stderr: "net/http: TLS handshake timeout" } : original(binary, args, options)));
    await expect(apps.update({ id: "step" }, { checkpoint: false })).rejects.toThrow(/unchanged/);
    expect(await live()).toMatchObject({ updateAvailable: true, skippedVersion: null });
  });

  it("watches an update for a day, and going back skips the version it left and ends the watch", async () => {
    const day = 24 * 60 * 60_000;
    const { apps, publish, live, advance } = await installed({ soakMs: day });
    await publish("app:2.0", { version: "2.0" });
    await apps.update({ id: "step" }, { checkpoint: false });
    const watched = await live();
    expect(watched.trial).toMatchObject({ version: "2.0", from: "app:1.0", restarts: 0 });
    expect(Date.parse(watched.trial.until) - Date.parse(watched.trial.since)).toBe(day);
    // Updating again to the same version moves nothing, so the watch is the one it was.
    await apps.update({ id: "step" }, { checkpoint: false });
    expect((await live()).trial.since).toBe(watched.trial.since);
    const back = await apps.rollbackApp({ id: "step", why: "it kept restarting (4 times since the update) after the update" }, { checkpoint: false });
    expect(back).toMatchObject({ rolledBack: true, skipped: "app:2.0" });
    expect(await live()).toMatchObject({ trial: null, updateAvailable: false, skippedVersion: { reference: "app:2.0", why: "it kept restarting (4 times since the update) after the update" } });
    // A person may want it after all.
    await apps.setUpdatePolicy({ id: "step", skip: false });
    expect(await live()).toMatchObject({ updateAvailable: true, skippedVersion: null });
    await apps.update({ id: "step" }, { checkpoint: false });
    advance(day + 1);
    expect((await live()).trial).toBeNull();
    // Skipping needs a version to skip; going back by hand says so in its own words.
    await expect(apps.setUpdatePolicy({ id: "step", skip: true })).rejects.toThrow(/no version to skip/);
    await apps.rollbackApp({ id: "step" }, { checkpoint: false });
    expect((await live()).skippedVersion).toMatchObject({ why: "you went back from it" });
  });

  describe("when only a helper container moves", () => {
    const digest = (letter) => `@sha256:${letter.repeat(64)}`;
    async function withCache(options = {}) {
      const context = await installed(options);
      const cached = async (image, cache, extra = "") => {
        await context.publish(image, { version: image.split(":")[1].split("@")[0] });
        const file = path.join(context.catalogDirectory, "step.yaml");
        await writeFile(file, (await readFile(file, "utf8")).replace("health:", `${cache ? `sidecars:\n  - id: cache\n    image: ${cache}\n` : ""}${extra}health:`));
      };
      await context.apps.uninstall({ id: "step", purge: true });
      await cached("app:1.0", `valkey:9.1.1${digest("a")}`);
      await context.apps.install({ id: "step" });
      const runs = async () => (await readFile(path.join(context.catalogRoot, "step", "compose.yaml"), "utf8")).match(/image: "?(valkey:[^"\s]+)/)?.[1];
      return { ...context, cached, runs };
    }

    it("offers the update, names what moves, and is up to date once it ran", async () => {
      const { apps, live, cached, runs } = await withCache();
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: false });
      await cached("app:1.0", `valkey:9.1.5${digest("b")}`);
      const move = { service: "cache", from: `valkey:9.1.1${digest("a")}`, to: `valkey:9.1.5${digest("b")}` };
      expect(await live()).toMatchObject({ updateAvailable: true, newerInCatalog: true, partsOnly: true, installedImage: "app:1.0", imageMoves: [move] });
      expect((await apps.checkUpdates()).applications[0]).toMatchObject({ updateAvailable: true, imageMoves: [move] });
      await apps.update({ id: "step", image: "app:1.0" }, { checkpoint: false });
      expect(await runs()).toBe(move.to);
      const after = await live();
      expect(after).toMatchObject({ updateAvailable: false, newerInCatalog: false, trial: { parts: ["cache"] }, updateHistory: [{ from: { cache: move.from }, to: { cache: move.to } }] });
      expect(after).not.toHaveProperty("partsOnly");
      // A new build of the same tag is a move too, although the compose file keeps its size.
      await cached("app:1.0", `valkey:9.1.5${digest("c")}`);
      expect(await live()).toMatchObject({ updateAvailable: true, partsOnly: true });
      await apps.setUpdatePolicy({ id: "step", hold: true });
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: true, updateHold: { at: expect.any(String) } });
    });

    it("is an ordinary new version when the app's own image moves as well", async () => {
      const { live, cached } = await withCache();
      await cached("app:2.0", `valkey:9.1.5${digest("b")}`);
      expect(await live()).toMatchObject({ updateAvailable: true });
      expect(await live()).not.toHaveProperty("partsOnly");
    });

    it("offers a part the catalog added, and nothing for a digest put beside the tag it runs", async () => {
      const { apps, live, cached } = await withCache();
      await cached("app:1.0", "valkey:9.1.1");
      await apps.update({ id: "step" }, { checkpoint: false });
      await cached("app:1.0", `valkey:9.1.1${digest("a")}`);
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: false });
      await cached("app:1.0", `valkey:9.1.1${digest("a")}`, "  - id: search\n    image: meili:1.2\n");
      expect(await live()).toMatchObject({ updateAvailable: true, partsOnly: true, imageMoves: [{ service: "search", from: null, to: "meili:1.2" }] });
    });

    it("never offers one that would take a part back a version, alone or beside one that moves on", async () => {
      const { live, cached } = await withCache();
      await cached("app:1.0", `valkey:8.1.4${digest("b")}`);
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: false });
      await cached("app:1.0", `valkey:8.1.4${digest("b")}`, "  - id: search\n    image: meili:1.2\n");
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: false });
    });

    it("leaves alone what the owner chose in an edited compose file, and still offers that image's newer version", async () => {
      const { apps, live, cached, catalogRoot } = await withCache();
      const file = path.join(catalogRoot, "step", "compose.yaml");
      const written = await readFile(file, "utf8");
      const edit = async (image) => apps.editCompose({ id: "step", compose: written.replace(/valkey:[^"\s]+/, image) }, { checkpoint: false });
      await edit("redis:8.2");
      await cached("app:1.0", `valkey:9.1.5${digest("b")}`);
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: false });
      await edit("valkey:9.1.9");
      expect(await live()).toMatchObject({ updateAvailable: false });
      await edit("valkey:9.0.1");
      expect(await live()).toMatchObject({ updateAvailable: true, partsOnly: true });
    });

    it.each([["Docker names", true], ["only the compose file names", false]])("skips one that did not come up, not again every night, and offers the next change of the part (the old image: %s)", async (_how, known) => {
      const { apps, live, cached, runs, containers, breaking, runDocker, original } = await withCache();
      if (known) containers.set("bp-step-cache", { running: true, status: "running", health: "none", restarts: 0, image: `sha256:${"9".repeat(64)}`, startedAt: "x", exitCode: 0 });
      await cached("app:1.0", `valkey:9.1.5${digest("b")}`);
      breaking("valkey:9.1.5");
      const lines = [];
      await expect(apps.update({ id: "step" }, { checkpoint: false, progress: (line) => lines.push(line) })).rejects.toThrow(/previous image was restored/);
      expect(lines.join("\n")).toContain("This update of Step's helper containers is skipped from now on; the next one will be offered.");
      expect(await runs()).toBe(known ? undefined : `valkey:9.1.1${digest("a")}`);
      // Its own image is still named by its version, not by the bare id the rollback pinned.
      expect(await live()).toMatchObject({ installedImage: "app:1.0", updateAvailable: false, newerInCatalog: true, partsOnly: true, skippedVersion: { reference: "app:1.0", why: expect.stringMatching(/^the update failed/) } });
      runDocker.mockImplementation(original);
      await cached("app:1.0", `valkey:9.1.6${digest("c")}`);
      expect(await live()).toMatchObject({ updateAvailable: true, partsOnly: true, skippedVersion: null });
      await apps.update({ id: "step" }, { checkpoint: false });
      expect(await live()).toMatchObject({ updateAvailable: false, newerInCatalog: false, skippedVersion: null });
    });

    it("skips it when someone goes back from it or chooses to, and a skipped version stays skipped when only its parts change", async () => {
      const { apps, live, cached, runs } = await withCache();
      await cached("app:1.0", `valkey:9.1.5${digest("b")}`);
      await apps.update({ id: "step" }, { checkpoint: false });
      expect(await apps.rollbackApp({ id: "step" }, { checkpoint: false })).toMatchObject({ restored: { cache: `valkey:9.1.1${digest("a")}` }, skipped: "app:1.0" });
      expect(await runs()).toBe(`valkey:9.1.1${digest("a")}`);
      expect(await live()).toMatchObject({ updateAvailable: false, partsOnly: true, skippedVersion: { why: "you went back from it" } });
      await cached("app:1.0", `valkey:9.1.6${digest("c")}`);
      expect(await live()).toMatchObject({ updateAvailable: true, skippedVersion: null });
      await apps.setUpdatePolicy({ id: "step", skip: true });
      expect(await live()).toMatchObject({ updateAvailable: false, skippedVersion: { why: "you chose to skip it" } });
      // A whole version is skipped by its number: a new build of its cache does not bring it back.
      await cached("app:2.0", `valkey:9.1.6${digest("c")}`);
      expect(await live()).toMatchObject({ updateAvailable: true });
      await apps.setUpdatePolicy({ id: "step", skip: true });
      await cached("app:2.0", `valkey:9.1.7${digest("d")}`);
      expect(await live()).toMatchObject({ updateAvailable: false, skippedVersion: { version: "2.0" } });
    });

    it("offers one to an app whose earlier update to the version it runs had failed", async () => {
      const { live, cached, catalogRoot } = await withCache();
      const file = path.join(catalogRoot, "step", "boxpilot.json");
      const state = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...state, skipped: { reference: "app:1.0", version: "1.0", at: "2026-08-01T00:00:00.000Z", why: "the update failed: it stopped" } }));
      await cached("app:1.0", `valkey:9.1.5${digest("b")}`);
      expect(await live()).toMatchObject({ updateAvailable: true, skippedVersion: null });
    });
  });

  it("keeps a hold and a skip apart, each kept when the other changes", async () => {
    const { apps, publish, live } = await installed();
    await publish("app:2.0", { version: "2.0" });
    await apps.setUpdatePolicy({ id: "step", skip: true });
    await apps.setUpdatePolicy({ id: "step", hold: true });
    expect(await live()).toMatchObject({ updateHold: { at: expect.any(String) }, skippedVersion: { reference: "app:2.0", why: "you chose to skip it" } });
    await apps.setUpdatePolicy({ id: "step", hold: false });
    expect(await live()).toMatchObject({ updateHold: null, skippedVersion: { reference: "app:2.0" }, updateAvailable: false });
    await expect(apps.setUpdatePolicy({ id: "nope", hold: true })).rejects.toThrow();
  });

  it("checks kind http by asking the app's own port, after it has run steadily", async () => {
    const httpWait = vi.fn(async () => ({ answered: true, status: 302, attempts: 2 }));
    const context = await setup({ httpWait });
    await writeFile(path.join(context.catalogDirectory, "step.yaml"), manifest("app:1.0", { health: ["  kind: http", "  port: web", "  path: /status"] }));
    await context.apps.install({ id: "step", values: { ports: { web: 9090 } } });
    expect(httpWait).toHaveBeenCalledTimes(1);
    const [{ url, timeoutSeconds }] = httpWait.mock.calls[0];
    // The compose file publishes it on the LAN address, so that is where it is asked.
    expect(url).toBe("http://192.168.1.10:9090/status");
    expect(timeoutSeconds).toBeGreaterThanOrEqual(5);
    expect(timeoutSeconds).toBeLessThanOrEqual(30);
  });

  it("fails kind http that never answers, or that nothing can ask, and says where it asked", async () => {
    const silent = vi.fn(async () => ({ answered: false, attempts: 9, last: "nothing was listening there" }));
    const context = await setup({ httpWait: silent });
    await writeFile(path.join(context.catalogDirectory, "step.yaml"), manifest("app:1.0", { health: ["  kind: http", "  port: web"] }));
    await expect(context.apps.install({ id: "step" })).rejects.toThrow(/did not answer at http:\/\/192\.168\.1\.10:8080\/ within \d+ seconds: nothing was listening there/);
    const without = await setup();
    await writeFile(path.join(without.catalogDirectory, "step.yaml"), manifest("app:1.0", { health: ["  kind: http", "  port: web"] }));
    await expect(without.apps.install({ id: "step" })).rejects.toThrow(/cannot be checked over HTTP here/);
  });
});

describe("moving an app's data to another drive (M64)", () => {
  async function mediaApp() {
    const context = await setup();
    await writeFile(path.join(context.catalogDirectory, "tun.yaml"), [
      "schemaVersion: 2", "id: tun", "name: Tun", "category: T", "description: d",
      "image:", "  reference: nginx:1.27",
      "ports:", "  - id: web", "    container: 8080", "    host: 8095",
      "volumes:", "  - id: media", "    container: /data", "    hostPath: /srv/media", "    configurable: true", "    backup: false",
      "  - id: config", "    container: /config", "    path: config",
    ].join("\n") + "\n");
    await context.apps.install({ id: "tun", values: { volumes: { media: "/mnt/old/media" } } });
    return context;
  }

  it("stops the app, copies its folder, and starts it on the copy with the old folder kept", async () => {
    const { apps, catalogRoot, calls } = await mediaApp();
    const copy = vi.fn(async (spec) => ({ source: spec.source, destination: `/mnt/${spec.drive}/${spec.folder}`, files: 3, bytes: 30 }));
    calls.length = 0;
    const moved = await apps.moveData({ id: "tun", volume: "media", drive: "big", folder: "media" }, { copy });
    expect(copy).toHaveBeenCalledWith({ source: "/mnt/old/media", drive: "big", folder: "media" });
    expect(calls.some((call) => call.includes("stop"))).toBe(true);
    expect(moved).toMatchObject({ moved: true, from: "/mnt/old/media", to: "/mnt/big/media", files: 3, bytes: 30, oldFolderKept: "/mnt/old/media", stillUsedBy: [] });
    expect(await readFile(path.join(catalogRoot, "tun", "compose.yaml"), "utf8")).toContain("/mnt/big/media:/data");
  });

  it("starts the app again on its old folder when the copy fails, and changes nothing", async () => {
    const { apps, catalogRoot, containers } = await mediaApp();
    const copy = vi.fn(async () => { throw new Error("The copy does not match: 2 files and 20 bytes against 3 and 30"); });
    await expect(apps.moveData({ id: "tun", volume: "media", drive: "big", folder: "media" }, { copy })).rejects.toThrow(/does not match.*started again on \/mnt\/old\/media/);
    expect(containers.get("bp-tun")).toMatchObject({ running: true });
    expect(await readFile(path.join(catalogRoot, "tun", "compose.yaml"), "utf8")).toContain("/mnt/old/media:/data");
  });

  it("refuses a folder BoxPilot keeps for the app, and one the app does not have, before stopping anything", async () => {
    const { apps, calls } = await mediaApp();
    const copy = vi.fn();
    calls.length = 0;
    await expect(apps.moveData({ id: "tun", volume: "config", drive: "big", folder: "c" }, { copy })).rejects.toThrow("kept in BoxPilot's own folder");
    await expect(apps.moveData({ id: "tun", volume: "nope", drive: "big", folder: "c" }, { copy })).rejects.toThrow("has no folder called nope");
    expect(copy).not.toHaveBeenCalled();
    expect(calls.some((call) => call.includes("stop"))).toBe(false);
  });
});

// Every settings change wrote the compose file from the catalog's current manifest, images included, so
// changing a port of a held app, or of one just taken back a version, updated it and said nothing.
describe("a settings change keeps the images the app runs", () => {
  const digest = (letter) => `sha256:${letter.repeat(64)}`;
  const manifest = (image, { cache = null, extra = [], former = null } = {}) => [
    "schemaVersion: 2", "id: step", "name: Step", "category: T", "description: d", "risk: high",
    "networkModes: [bridge, host]",
    "image:", `  reference: ${image}`, ...(former ? ["  formerRepositories:", `    - ${former}`] : []),
    "ports:", "  - id: web", "    container: 80", "    host: 8080",
    "env:", "  - name: ADMIN_PASSWORD", "    type: password", "    generate: true",
    "signIn:", "  passwordEnv: ADMIN_PASSWORD",
    ...(cache ? ["sidecars:", "  - id: cache", `    image: ${cache}`, ...extra] : []),
    "health:", "  kind: running", "  stableSeconds: 4", "  timeoutSeconds: 30",
  ].join("\n") + "\n";
  async function installed(image = "app:1.0", options = {}) {
    const context = await setup();
    const { apps, catalogDirectory, catalogRoot, runDocker, containers } = context;
    const publish = async (reference, extra) => {
      await rm(path.join(catalogDirectory, "step.yaml"), { force: true });
      await writeFile(path.join(catalogDirectory, "step.yaml"), manifest(reference, extra));
    };
    await publish(image, options);
    await apps.install({ id: "step" });
    const composeFile = path.join(catalogRoot, "step", "compose.yaml");
    const project = async () => YAML.parse(await readFile(composeFile, "utf8")).services;
    const images = async () => Object.fromEntries(Object.entries(await project()).map(([service, { image: reference }]) => [service, reference]));
    const live = async () => (await apps.inspect({ id: "step" })).applications[0];
    const lines = [];
    const change = (values = { ports: { web: 8090 } }) => apps.reconfigure({ id: "step", values }, { checkpoint: false, progress: (line) => lines.push(line) });
    const original = runDocker.getMockImplementation();
    /** Containers brought up from a compose file that `matches` start and then exit. */
    const breaking = (matches) => runDocker.mockImplementation(async (binary, args, given) => {
      const result = await original(binary, args, given);
      if (args[0] === "compose" && args.includes("up") && matches(await readFile(composeFile, "utf8"))) Object.assign(containers.get("bp-step"), { running: false, status: "exited", exitCode: 3 });
      return result;
    });
    /** Docker's names for the images it has, by id. */
    const named = (names) => runDocker.mockImplementation(async (binary, args, given) => {
      if (args[0] !== "image" || args[1] !== "inspect" || !args.includes("[{{json .RepoTags}},{{json .RepoDigests}}]")) return original(binary, args, given);
      return names[args.at(-1)] ? { ok: true, stdout: `${JSON.stringify(names[args.at(-1)])}\n`, stderr: "" } : { ok: false, stdout: "", stderr: "No such image" };
    });
    return { ...context, publish, composeFile, project, images, live, lines, change, breaking, named, original };
  }

  it("leaves a held app at its version, and the update moves it once the hold is released", async () => {
    const { apps, publish, project, images, live, change } = await installed();
    await publish("app:2.0");
    await apps.setUpdatePolicy({ id: "step", hold: true });
    await change();
    expect(await images()).toEqual({ step: "app:1.0" });
    expect((await project()).step.ports).toEqual(["192.168.1.10:8090:80"]);
    expect(await live()).toMatchObject({ installedImage: "app:1.0", updateHold: { at: expect.any(String) }, newerInCatalog: true, updateAvailable: false });
    await apps.setUpdatePolicy({ id: "step", hold: false });
    await apps.update({ id: "step" }, { checkpoint: false });
    expect(await images()).toEqual({ step: "app:2.0" });
    expect((await project()).step.ports).toEqual(["192.168.1.10:8090:80"]);
  });

  it("leaves an app that was taken back a version on that version, its sidecar too", async () => {
    const { apps, publish, images, live, change } = await installed("app:1.0", { cache: "valkey:8.1" });
    await publish("app:2.0", { cache: "valkey:9.0" });
    await apps.update({ id: "step" }, { checkpoint: false });
    await apps.rollbackApp({ id: "step" }, { checkpoint: false });
    await change();
    expect(await images()).toEqual({ step: "app:1.0", cache: "valkey:8.1" });
    expect(await live()).toMatchObject({ installedImage: "app:1.0", updateAvailable: false, skippedVersion: { reference: "app:2.0" } });
  });

  it("goes on offering the update an ordinary app has waiting", async () => {
    const { apps, publish, images, live, change } = await installed(`app:1.0@${digest("a")}`, { cache: "valkey:8.1" });
    await publish(`app:2.0@${digest("b")}`, { cache: "valkey:9.0" });
    await change();
    expect(await images()).toEqual({ step: `app:1.0@${digest("a")}`, cache: "valkey:8.1" });
    expect(await live()).toMatchObject({ installedImage: `app:1.0@${digest("a")}`, updateAvailable: true });
    await apps.update({ id: "step" }, { checkpoint: false });
    expect(await images()).toEqual({ step: `app:2.0@${digest("b")}`, cache: "valkey:9.0" });
  });

  it("keeps them when who can reach the app changes, and when its password does", async () => {
    const { apps, publish, project, images, change } = await installed("app:1.0", { cache: "valkey:8.1" });
    await publish("app:2.0", { cache: "valkey:9.0" });
    await change({ exposure: "tailnet" });
    expect((await project()).step.ports).toEqual(["127.0.0.1:8080:80"]);
    expect(await images()).toEqual({ step: "app:1.0", cache: "valkey:8.1" });
    await apps.setPassword({ id: "step", password: "a-new-password" });
    expect((await apps.secrets({ id: "step" })).secrets).toEqual([expect.objectContaining({ name: "ADMIN_PASSWORD", value: "a-new-password" })]);
    expect(await images()).toEqual({ step: "app:1.0", cache: "valkey:8.1" });
  });

  it("gives a sidecar the catalog added its catalog image, and the others the one they run", async () => {
    const { publish, images, change, lines } = await installed("app:1.0", { cache: "valkey:8.1" });
    await publish("app:2.0", { cache: "valkey:9.0", extra: ["  - id: search", "    image: meili:1.2"] });
    await change();
    expect(await images()).toEqual({ step: "app:1.0", cache: "valkey:8.1", search: "meili:1.2" });
    expect(lines.join("\n")).not.toContain("catalog repository");
  });

  it("puts the old files back when the app does not come up on the new settings, on the images it ran", async () => {
    const { publish, composeFile, live, change, breaking, calls } = await installed("app:1.0", { cache: "valkey:8.1" });
    await publish("app:2.0", { cache: "valkey:9.0" });
    const before = await readFile(composeFile, "utf8");
    breaking((text) => text.includes(":8090:"));
    calls.length = 0;
    await expect(change()).rejects.toThrow("the previous configuration was restored");
    expect(await readFile(composeFile, "utf8")).toBe(before);
    expect(calls.filter((call) => / up /.test(call))).toHaveLength(2);
    expect(await live()).toMatchObject({ installedImage: "app:1.0", updateAvailable: true, state: { values: { ports: { web: 8080 } } } });
  });

  it("keeps an app that is past the catalog's version whole", async () => {
    const { publish, images, live, change } = await installed("app:1.6.870", { cache: "valkey:9.0" });
    await publish("app:1.5.939", { cache: "valkey:8.1" });
    await change();
    expect(await images()).toEqual({ step: "app:1.6.870", cache: "valkey:9.0" });
    expect(await live()).toMatchObject({ installedImage: "app:1.6.870", updateAvailable: false, pastCatalog: { version: "1.5.939" } });
  });

  it("keeps the app's own image to the host network and back; its sidecar, which did not run there, comes back on the catalog's", async () => {
    const { apps, publish, images, change } = await installed("app:1.0", { cache: "valkey:8.1" });
    await publish("app:2.0", { cache: "valkey:9.0" });
    await apps.setUpdatePolicy({ id: "step", hold: true });
    await change({ networkMode: "host" });
    expect(await images()).toEqual({ step: "app:1.0" });
    await change({ networkMode: "bridge" });
    expect(await images()).toEqual({ step: "app:1.0", cache: "valkey:9.0" });
  });

  describe("after a failed update pinned them by their bare ids", () => {
    async function pinnedById() {
      const context = await installed("app:1.0", { cache: "valkey:8.1" });
      const { apps, publish, containers, breaking, images } = context;
      Object.assign(containers.get("bp-step"), { image: digest("1") });
      containers.set("bp-step-cache", { running: true, status: "running", health: "none", restarts: 0, image: digest("2"), startedAt: "x", exitCode: 0 });
      await publish("app:2.0", { cache: "valkey:9.0" });
      breaking((text) => text.includes("app:2.0"));
      await expect(apps.update({ id: "step" }, { checkpoint: false })).rejects.toThrow("the previous image was restored");
      expect(await images()).toEqual({ step: digest("1"), cache: digest("2") });
      return context;
    }

    it("keeps each one Docker names as the catalog's, by tag or by digest", async () => {
      const { images, live, change, named } = await pinnedById();
      named({ [digest("1")]: [["app:1.0"], []], [digest("2")]: [null, [`elsewhere.example/valkey@${digest("c")}`, `docker.io/library/valkey@${digest("c")}`]] });
      await change();
      expect(await images()).toEqual({ step: digest("1"), cache: digest("2") });
      expect(await live()).toMatchObject({ installedImage: digest("1"), updateAvailable: false, skippedVersion: { reference: "app:2.0" } });
    });

    it("leaves the version's name on record when only the compose file has the id", async () => {
      const { catalogRoot, images, live, change, named } = await pinnedById();
      // The failed update's rollback did not start either: the files were pinned, the record was not.
      const file = path.join(catalogRoot, "step", "boxpilot.json");
      const state = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...state, image: { reference: "app:1.0", id: digest("1") } }));
      named({ [digest("1")]: [["app:1.0"], []], [digest("2")]: [["valkey:8.1"], []] });
      await change();
      expect(await images()).toEqual({ step: digest("1"), cache: digest("2") });
      expect(await live()).toMatchObject({ installedImage: "app:1.0" });
    });

    it("uses the catalog's for one Docker names as something else or does not have, and records and says so", async () => {
      const { images, live, change, named, lines } = await pinnedById();
      named({ [digest("1")]: [["elsewhere.example/app:1.0"], [`elsewhere.example/app@${digest("c")}`]] });
      await change();
      expect(await images()).toEqual({ step: "app:2.0", cache: "valkey:9.0" });
      expect(await live()).toMatchObject({ installedImage: "app:2.0", newerInCatalog: false });
      expect(lines).toContain(`The compose file names ${digest("1")} for step, which could not be matched to Step's catalog repository; app:2.0 is used instead`);
      expect(lines).toContain(`The compose file names ${digest("2")} for cache, which could not be matched to Step's catalog repository; valkey:9.0 is used instead`);
    });
  });

  it("takes no image from another repository out of an edited compose file: the recorded version stands in", async () => {
    const { apps, publish, composeFile, images, live, change, lines } = await installed("app:1.0", { cache: "valkey:8.1" });
    await publish("app:2.0", { cache: "valkey:9.0" });
    const written = await readFile(composeFile, "utf8");
    const edit = (own, cache) => apps.editCompose({ id: "step", compose: written.replace("app:1.0", own).replace("valkey:8.1", cache) }, { checkpoint: false });
    await edit("elsewhere.example/app:9", "\"valkey:${ADMIN_PASSWORD}\"");
    await change();
    expect(await images()).toEqual({ step: "app:1.0", cache: "valkey:9.0" });
    expect(lines).toContain("The compose file names elsewhere.example/app:9 for step, which could not be matched to Step's catalog repository; app:1.0 is used instead");
    // Another version from the catalog's repository is one it may run, and the record follows it.
    await edit("app:1.4", "valkey:8.4");
    await change();
    expect(await images()).toEqual({ step: "app:1.4", cache: "valkey:8.4" });
    expect(await live()).toMatchObject({ installedImage: "app:1.4", updateAvailable: true });
  });

  it("keeps an image from the repository the catalog says the app moved from", async () => {
    const { publish, images, change } = await installed("oldorg/app:1.0");
    await publish("neworg/app:2.0", { former: "oldorg/app" });
    await change();
    expect(await images()).toEqual({ step: "oldorg/app:1.0" });
  });

  it("corrects the record of an app that an earlier settings change had moved", async () => {
    const { apps, publish, composeFile, images, live, change } = await installed();
    await publish("app:2.0");
    await apps.setUpdatePolicy({ id: "step", hold: true });
    // What 1.273.0 and before left behind: the new image deployed, the old one on record.
    await writeFile(composeFile, (await readFile(composeFile, "utf8")).replace("app:1.0", "app:2.0"));
    expect(await live()).toMatchObject({ installedImage: "app:1.0", newerInCatalog: true });
    await change();
    expect(await images()).toEqual({ step: "app:2.0" });
    expect(await live()).toMatchObject({ installedImage: "app:2.0", newerInCatalog: false, updateHold: { at: expect.any(String) } });
  });

  it("uses the recorded version when the compose file is gone", async () => {
    const { publish, composeFile, images, change } = await installed();
    await publish("app:2.0");
    await rm(composeFile);
    await change();
    expect(await images()).toEqual({ step: "app:1.0" });
  });
});
