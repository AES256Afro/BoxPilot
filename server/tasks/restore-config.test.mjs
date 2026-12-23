import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onWindows } from "../../test/platform.mjs";
import { readPending, restoreConfigApply, restoreConfigKeep, restoreConfigRevertStale } from "./restore-config.mjs";
import { registry } from "../ops/index.mjs";

/*
 * Applying a restore's network and firewall settings with a way back (M64). The review name comes
 * from the browser and the staged files from an old machine's snapshot: both are hostile here.
 * Everything runs against a temporary tree standing in for /etc and the snapshot root; the commands
 * are injected, so each case shows what root would have run and in what order.
 */

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
const name = "20261204T020000Z";
const rules = "*filter\n:ufw-user-input - [0:0]\n-A ufw-user-input -p tcp --dport 22 -j ACCEPT\nCOMMIT\n";

async function tree({ staged = { netplan: { "50-cloud-init.yaml": "network:\n  version: 2\n" }, ufw: { "user.rules": rules, "user6.rules": rules, "ufw.conf": "ENABLED=yes\n" } } } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "boxpilot-restore-config-")); directories.push(root);
  const paths = { snapshotRoot: path.join(root, "snapshots"), rollbackRoot: path.join(root, "rollback"), netplan: path.join(root, "etc", "netplan"), ufw: path.join(root, "etc", "ufw") };
  await mkdir(paths.netplan, { recursive: true }); await mkdir(paths.ufw, { recursive: true });
  await writeFile(path.join(paths.netplan, "00-installer-config.yaml"), "network: {version: 2, ethernets: {eth0: {dhcp4: true}}}\n");
  await writeFile(path.join(paths.ufw, "user.rules"), "*filter\nCOMMIT\n");
  await writeFile(path.join(paths.ufw, "ufw.conf"), "ENABLED=no\n");
  for (const [area, files] of Object.entries(staged)) {
    const folder = path.join(paths.snapshotRoot, "restored", name, "system", area);
    await mkdir(folder, { recursive: true });
    for (const [file, text] of Object.entries(files)) await writeFile(path.join(folder, file), text);
  }
  return { root, paths };
}

function commands({ timerActive = false, generate = { ok: true }, apply = { ok: true }, routes = [{ dst: "default", gateway: "192.0.2.1" }], ufw = { ok: true }, scheduled = { ok: true } } = {}) {
  const calls = [];
  const run = vi.fn(async (binary, args) => {
    calls.push([path.basename(binary), ...args]);
    const tool = path.basename(binary);
    if (tool === "systemctl" && args[0] === "is-active") return { ok: timerActive, stdout: timerActive ? "active\n" : "inactive\n", stderr: "" };
    if (tool === "systemctl") return { ok: true, stdout: "", stderr: "" };
    if (tool === "netplan" && args[0] === "generate") return { stdout: "", stderr: "", ...generate };
    if (tool === "netplan") return { stdout: "", stderr: "", ...apply };
    if (tool === "ip") return { ok: true, stdout: JSON.stringify(routes), stderr: "" };
    if (tool === "ufw") return { stdout: "", stderr: "", ...ufw };
    if (tool === "systemd-run") return { stdout: "", stderr: "", ...scheduled };
    if (tool === "sh") return { ok: true, stdout: "", stderr: "" };
    return { ok: false, stdout: "", stderr: "unexpected" };
  });
  return { run, calls };
}
const at = () => new Date("2026-12-04T03:00:00.000Z");
const apply = (parameters, { paths }, server) => restoreConfigApply(parameters, { run: server.run, paths, now: at, settle: async () => {} });

describe("applying a restore's network and firewall settings", () => {
  it("puts back settings nobody kept when a restart took the timer, and leaves a running one alone", async () => {
    const host = await tree();
    expect(await restoreConfigRevertStale({}, { run: commands().run, paths: host.paths })).toEqual({ reverted: false });
    await apply({ name, network: true }, host, commands());
    const waiting = commands({ timerActive: true });
    expect(await restoreConfigRevertStale({}, { run: waiting.run, paths: host.paths })).toEqual({ reverted: false });
    expect(waiting.calls.some(([tool]) => tool === "sh")).toBe(false);
    const restarted = commands();
    const applied = new Date("2026-12-04T03:00:05.000Z");
    await utimes(path.join(host.paths.netplan, "50-cloud-init.yaml"), applied, applied);
    expect(await restoreConfigRevertStale({}, { run: restarted.run, paths: host.paths, uptime: () => 60 })).toEqual({ reverted: true, name });
    expect(restarted.calls.at(-1)).toEqual(["sh", path.join(host.paths.rollbackRoot, "20261204T030000Z", "revert.sh")]);
  });

  // Needs a POSIX shell: the script is run, with stand-ins for the two programs it calls.
  it.skipIf(onWindows)("writes a way back that a shell runs: the old files return, and the firewall is as they say", async () => {
    for (const [before, said] of [["ENABLED=no\n", ["disable"]], ["ENABLED=yes\n", ["--force enable", "reload"]], ["ENABLED=\"YES\"\n", ["--force enable", "reload"]], ["ENABLED='yes' \n", ["--force enable", "reload"]]]) {
      const host = await tree();
      await writeFile(path.join(host.paths.ufw, "ufw.conf"), before);
      await apply({ name, network: true, firewall: true }, host, commands());
      expect(await readFile(path.join(host.paths.ufw, "ufw.conf"), "utf8")).toBe("ENABLED=yes\n");
      const log = path.join(host.root, "calls");
      for (const tool of ["ufw", "netplan"]) {
        await writeFile(path.join(host.root, tool), `#!/bin/sh\necho "${tool} $*" >> '${log}'\n`);
        await chmod(path.join(host.root, tool), 0o700);
      }
      const written = await readFile(path.join(host.paths.rollbackRoot, "20261204T030000Z", "revert.sh"), "utf8");
      const script = path.join(host.root, "revert.sh");
      await writeFile(script, written.replaceAll("/usr/sbin/ufw", path.join(host.root, "ufw")).replaceAll("/usr/sbin/netplan", path.join(host.root, "netplan")));
      expect((await promisify(execFile)("/bin/sh", [script])).stderr).toBe("");
      expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(["netplan apply", ...said.map((words) => `ufw ${words}`)]);
      expect(await readdir(host.paths.netplan)).toEqual(["00-installer-config.yaml"]);
      expect(await readFile(path.join(host.paths.ufw, "ufw.conf"), "utf8")).toBe(before);
      expect(await readPending(undefined, host.paths)).toBeNull();
    }
  });

  it("keeps settings the server has run on since a restart, or that were edited since, and forgets they were waiting", async () => {
    // A note left by a restart before this was fixed: acted on now, it would undo weeks of later edits.
    for (const [since, uptime] of [[-60_000, 3 * 86_400], [86_400_000, 60]]) {
      const host = await tree();
      await apply({ name, network: true, firewall: true }, host, commands());
      const at = new Date(Date.parse("2026-12-04T03:03:00.000Z") + since);
      for (const file of [path.join(host.paths.netplan, "50-cloud-init.yaml"), ...["user.rules", "user6.rules", "ufw.conf"].map((ufw) => path.join(host.paths.ufw, ufw))]) await utimes(file, at, at);
      const server = commands();
      expect(await restoreConfigRevertStale({}, { run: server.run, paths: host.paths, uptime: () => uptime })).toEqual({ reverted: false });
      expect(server.calls.some(([tool]) => tool === "sh")).toBe(false);
      expect(await readPending(undefined, host.paths)).toBeNull();
    }
  });

  it("reads ufw.conf as ufw does, and does not turn the firewall off over one it cannot read", async () => {
    for (const line of ['ENABLED="yes"', "ENABLED=YES", "enabled=yes "]) {
      const server = commands();
      await apply({ name, firewall: true }, await tree({ staged: { ufw: { "user.rules": rules, "ufw.conf": `# on\n${line}\n` } } }), server);
      expect(server.calls.filter(([tool]) => tool === "ufw").map((call) => call.slice(1).join(" ")), line).toEqual(["--force enable", "reload"]);
    }
    const host = await tree({ staged: { ufw: { "user.rules": rules } } });
    await rm(path.join(host.paths.ufw, "ufw.conf"));
    const server = commands();
    await expect(apply({ name, firewall: true }, host, server)).rejects.toThrow(/ufw\.conf could not be read.*were put back/);
    expect(server.calls.some(([tool]) => tool === "ufw")).toBe(false);
  });

  it("loads the restored rules into a firewall that is already up, and turns it off when they say off", async () => {
    const ufwCalls = (server) => server.calls.filter(([tool]) => tool === "ufw").map((call) => call.slice(1).join(" "));
    const on = commands();
    await apply({ name, firewall: true }, await tree(), on);
    expect(ufwCalls(on)).toEqual(["--force enable", "reload"]);
    const off = commands();
    await apply({ name, firewall: true }, await tree({ staged: { ufw: { "user.rules": rules, "ufw.conf": "ENABLED=no\n" } } }), off);
    expect(ufwCalls(off)).toEqual(["disable"]);
  });

  it("saves what is there, schedules the way back, then applies, and says when it comes back", async () => {
    const host = await tree();
    const server = commands();
    const result = await apply({ name, network: true, firewall: true }, host, server);
    expect(result).toEqual({ applied: true, name, network: true, firewall: true, revertAt: "2026-12-04T03:03:00.000Z", rollback: "20261204T030000Z" });
    const order = server.calls.map((call) => call.slice(0, 2).join(" "));
    // The way back is scheduled before anything live is written or applied.
    expect(order.indexOf("systemd-run --quiet")).toBeLessThan(order.indexOf("netplan apply"));
    expect(order.indexOf("netplan generate")).toBeLessThan(order.indexOf("systemd-run --quiet"));
    expect(server.calls.find((call) => call[0] === "systemd-run")).toEqual(["systemd-run", "--quiet", "--on-active", "180", "--unit", "boxpilot-config-revert", "/bin/sh", path.join(host.paths.rollbackRoot, "20261204T030000Z", "revert.sh")]);
    expect(await readdir(host.paths.netplan)).toEqual(["50-cloud-init.yaml"]);
    expect(await readFile(path.join(host.paths.rollbackRoot, "20261204T030000Z", "netplan", "00-installer-config.yaml"), "utf8")).toContain("dhcp4");
    expect(await readFile(path.join(host.paths.ufw, "user.rules"), "utf8")).toBe(rules);
    expect(server.calls).toContainEqual(["ufw", "--force", "enable"]);
    expect(await readPending(undefined, host.paths)).toEqual({ name, stamp: "20261204T030000Z", network: true, firewall: true, revertAt: "2026-12-04T03:03:00.000Z" });
    const script = await readFile(path.join(host.paths.rollbackRoot, "20261204T030000Z", "revert.sh"), "utf8");
    expect(script).toContain("netplan apply");
    expect(script).toContain("ufw disable");
  });

  it("refuses settings netplan refuses, before anything live changes or a way back is scheduled", async () => {
    const host = await tree();
    const server = commands({ generate: { ok: false, stderr: "Error in network definition: unknown key 'ethernetz'" } });
    await expect(apply({ name, network: true }, host, server)).rejects.toThrow("netplan refuses the restored settings, so nothing was applied: Error in network definition");
    expect(await readdir(host.paths.netplan)).toEqual(["00-installer-config.yaml"]);
    expect(server.calls.some((call) => call[0] === "systemd-run")).toBe(false);
    expect(await readdir(host.paths.rollbackRoot)).toEqual([]);
  });

  it("puts the old settings back at once when the server has no default route afterwards", async () => {
    const host = await tree();
    const server = commands({ routes: [] });
    await expect(apply({ name, network: true }, host, server)).rejects.toThrow("no default route. The settings from before were put back");
    const tail = server.calls.slice(-2).map((call) => call.slice(0, 2).join(" "));
    expect(tail).toEqual(["systemctl stop", `sh ${path.join(host.paths.rollbackRoot, "20261204T030000Z", "revert.sh")}`]);
  });

  it("puts them back at once when netplan apply or ufw fails", async () => {
    await expect(apply({ name, network: true }, await tree(), commands({ apply: { ok: false, stderr: "boom" } }))).rejects.toThrow("netplan apply failed: boom. The settings from before were put back");
    await expect(apply({ name, firewall: true }, await tree(), commands({ ufw: { ok: false, stderr: "bad rule" } }))).rejects.toThrow("ufw refused the restored rules: bad rule. The settings from before were put back");
  });

  it("applies nothing when the way back cannot be scheduled", async () => {
    const host = await tree();
    await expect(apply({ name, network: true }, host, commands({ scheduled: { ok: false, stderr: "no bus" } }))).rejects.toThrow("The way back could not be scheduled, so nothing was applied");
    expect(await readdir(host.paths.netplan)).toEqual(["00-installer-config.yaml"]);
  });

  it("refuses a second change while one is still waiting to be kept", async () => {
    await expect(apply({ name, network: true }, await tree(), commands({ timerActive: true }))).rejects.toThrow("still waiting to be kept or put back");
  });

  it("refuses a review name that is not one, and asking for nothing", async () => {
    for (const bad of ["../../etc", "20261204T020000Z/..", "", 7, "20261204T020000Z\n"]) await expect(apply({ name: bad, network: true }, await tree(), commands())).rejects.toThrow("not a restore review");
    await expect(apply({ name }, await tree(), commands())).rejects.toThrow("Choose the network settings");
  });

  it("refuses staged files a restore does not write, and rules ufw did not write", async () => {
    const odd = await tree({ staged: { netplan: { "evil.sh": "rm -rf /" } } });
    await expect(apply({ name, network: true }, odd, commands())).rejects.toThrow("is not a file a restore stages here");
    const rogue = await tree({ staged: { ufw: { "user.rules": "#!/bin/sh\nreboot\n", "ufw.conf": "ENABLED=yes\n" } } });
    await expect(apply({ name, firewall: true }, rogue, commands())).rejects.toThrow("is not a firewall rules file ufw wrote");
    const empty = await tree({ staged: {} });
    await expect(apply({ name, network: true }, empty, commands())).rejects.toThrow("staged no network settings");
  });

  // POSIX: plants a file symlink, which needs a privilege on Windows.
  it.skipIf(onWindows)("refuses a staged file that is a link, so root never reads what it points at", async () => {
    const host = await tree({ staged: { netplan: {} } });
    await symlink("/etc/shadow", path.join(host.paths.snapshotRoot, "restored", name, "system", "netplan", "01-x.yaml"));
    await expect(apply({ name, network: true }, host, commands())).rejects.toThrow("is not a plain file");
  });
});

describe("keeping applied settings", () => {
  it("stops the way back and forgets the change", async () => {
    const host = await tree();
    await apply({ name, network: true }, host, commands());
    const server = commands({ timerActive: true });
    expect(await restoreConfigKeep({}, { run: server.run, paths: host.paths })).toEqual({ kept: true, name, network: true, firewall: false });
    expect(server.calls).toContainEqual(["systemctl", "stop", "boxpilot-config-revert.timer"]);
    expect(await readPending(undefined, host.paths)).toBeNull();
  });

  it("says too late once the old settings came back, and nothing waits when nothing was applied", async () => {
    const host = await tree();
    await expect(restoreConfigKeep({}, { run: commands().run, paths: host.paths })).rejects.toThrow("No applied settings are waiting");
    await apply({ name, network: true }, host, commands());
    await expect(restoreConfigKeep({}, { run: commands({ timerActive: false }).run, paths: host.paths })).rejects.toThrow("Too late");
  });
});

describe("the operations (host.snapshot.restores.apply, .keep)", () => {
  it("is high, the owner's and typed to apply, and medium to keep", async () => {
    const operation = registry.get("host.snapshot.restores.apply");
    expect(operation).toMatchObject({ risk: "high", minimumRole: "owner" });
    expect(operation.confirm({})).toBe("apply settings");
    expect(registry.get("host.snapshot.restores.keep")).toMatchObject({ risk: "medium", minimumRole: "owner" });
    const runTask = vi.fn(async () => ({}));
    await operation.run({ name, network: true, firewall: "yes" }, { runUnit: { runTask }, jobLog: { path: null } });
    expect(runTask).toHaveBeenCalledWith("host.restore-config-apply", { name, network: true, firewall: false }, expect.objectContaining({ timeoutMs: 240_000 }));
    expect(registry.validate("host.snapshot.restores.apply", { name: "../x", network: true })).toBeTruthy();
  });
});
