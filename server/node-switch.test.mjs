import { access, mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../scripts/boxpilot-node-switch.mjs";
import { fakeNodeServer, fakeNodeTree } from "../test/fake-node.mjs";
import { onWindows } from "../test/platform.mjs";
import { nodeMarkerFile } from "./node-runtime.mjs";
import { switchNode } from "./node-switch.mjs";

const servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((made) => made.remove())); });
const there = (file) => access(file).then(() => true, () => false);
const ok = { ok: true, code: 0, stdout: "", stderr: "" };

/**
 * A server with 24.24.0 staged beside 24.19.0, and a systemd that does what the real one does with a
 * restart: the unit runs on whatever its link (or its drop-in) leads to at that moment, which its
 * /proc entry then says. `sick` names the versions the web service does not answer on.
 */
async function setup({ sick = [], taskRounds = 0, dropIn = false, units = ["boxpilot-helper.service", "boxpilot.service", "boxpilot-model-gateway.service"], restartFails = false } = {}) {
  const made = await fakeNodeServer({ globals: { pnpm: { version: "11.2.0", command: "pnpm" } } });
  servers.push(made);
  const { root, linkDirectory, folder, directory, switchFile } = made;
  const next = path.join(root, "node-v24.24.0");
  await fakeNodeTree(next, { version: "24.24.0", globals: { pnpm: { version: "11.2.0", command: "pnpm" } } });
  await writeFile(path.join(next, nodeMarkerFile), "{}");
  await symlink(path.join(folder, "bin", "pnpm"), path.join(linkDirectory, "pnpm"));
  await writeFile(switchFile, JSON.stringify({ state: "staged", from: { version: "24.19.0", folder }, to: { version: "24.24.0", folder: next }, stagedAt: "2026-12-23T14:00:00.000Z" }));
  const unitDirectory = path.join(directory, "systemd");
  const override = path.join(unitDirectory, "boxpilot.service.d", "override.conf");
  await mkdir(path.dirname(override), { recursive: true });
  if (dropIn) await writeFile(override, `[Service]\nExecStart=\nExecStart=${folder}/bin/node /opt/boxpilot/server/index.mjs\n# ${folder}/bin/node was the first\n`);
  const proc = path.join(directory, "proc");
  const pids = Object.fromEntries(units.map((unit, index) => [unit, 100 + index]));
  const launch = async (unit) => {
    const text = unit === "boxpilot.service" && dropIn ? await readFile(override, "utf8") : "";
    const binary = text.match(/^ExecStart=(\S+)/m)?.[1] ?? path.join(linkDirectory, "node");
    const place = path.join(proc, String(pids[unit]));
    await rm(place, { recursive: true, force: true });
    await mkdir(place, { recursive: true });
    await symlink(await realpath(binary), path.join(place, "exe"));
  };
  for (const unit of units) await launch(unit);
  const calls = [];
  let rounds = taskRounds;
  const run = vi.fn(async (_binary, args) => {
    const [verb] = args; const unit = args.at(-1);
    if (verb !== "is-active" && verb !== "show") calls.push(args.join(" "));
    if (verb === "list-units") { rounds -= 1; return { ...ok, stdout: rounds >= 0 ? "boxpilot-run@abc.service loaded active running Task\n" : "" }; }
    if (verb === "is-active") return units.includes(unit) ? ok : { ...ok, ok: false, code: 3 };
    if (verb === "show") return { ...ok, stdout: String(pids[unit] ?? 0) };
    if (verb === "restart" && units.includes(unit)) { if (restartFails) return { ok: false, code: 1, stdout: "", stderr: "Job for the unit failed" }; await launch(unit); }
    return ok;
  });
  const runsOn = async (unit) => path.basename(path.dirname(path.dirname(await readlink(path.join(proc, String(pids[unit]), "exe"))))).replace("node-v", "");
  const fetchImpl = vi.fn(async () => { if (sick.includes(await runsOn("boxpilot.service"))) throw new Error("ECONNREFUSED"); return new Response("{}"); });
  const options = { run, fetchImpl, sleep: async () => {}, log: vi.fn(), root, linkDirectory, unitDirectory, switchFile, envFile: path.join(directory, "boxpilot.env"), proc, attempts: 5, now: () => new Date("2026-12-23T14:05:00.000Z") };
  const record = async () => JSON.parse(await readFile(switchFile, "utf8"));
  const linked = async (name) => readlink(path.join(linkDirectory, name));
  return { ...made, next, options, calls, runsOn, record, linked, override, launch, proc, pids };
}

// Links, modes and /proc-like folders: a POSIX filesystem.
describe.skipIf(onWindows)("moving BoxPilot to a newer Node.js", () => {
  it("moves every link, restarts the helper then the web service, and checks both really run on it", async () => {
    const { options, calls, runsOn, record, linked, next, folder } = await setup();
    expect(await switchNode(options)).toMatchObject({ state: "done" });
    for (const name of ["node", "npm", "npx", "pnpm"]) expect(await linked(name)).toBe(path.join(next, "bin", name));
    expect(await runsOn("boxpilot.service")).toBe("24.24.0");
    expect(await runsOn("boxpilot-helper.service")).toBe("24.24.0");
    expect(calls.filter((call) => /restart/.test(call))).toEqual(["restart boxpilot-helper.service", "restart boxpilot.service", "try-restart boxpilot-agents.service", "restart boxpilot-model-gateway.service"]);
    expect(options.fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:8787/api/v1/health", expect.anything());
    expect(await record()).toMatchObject({ state: "done", from: { version: "24.19.0" }, to: { version: "24.24.0" }, at: "2026-12-23T14:05:00.000Z" });
    // The way back stays on the server.
    expect(await there(path.join(folder, "bin", "node"))).toBe(true);
  });

  it("puts everything back when BoxPilot does not answer on it", async () => {
    const { options, calls, runsOn, record, linked, folder, override } = await setup({ sick: ["24.24.0"], dropIn: true });
    const before = await readFile(override, "utf8");
    expect(await switchNode(options)).toMatchObject({ state: "rolled-back", reason: "BoxPilot did not answer at http://127.0.0.1:8787/api/v1/health" });
    for (const name of ["node", "npm", "npx", "pnpm"]) expect(await linked(name)).toBe(path.join(folder, "bin", name));
    expect(await readFile(override, "utf8")).toBe(before);
    expect(await runsOn("boxpilot.service")).toBe("24.19.0");
    expect(await runsOn("boxpilot-helper.service")).toBe("24.19.0");
    expect(calls.filter((call) => call.startsWith("restart boxpilot")).length).toBe(4);
    expect(await record()).toMatchObject({ state: "rolled-back" });
  });

  it("says so when the old Node.js is not well either", async () => {
    const { options, record } = await setup({ sick: ["24.24.0", "24.19.0"] });
    await switchNode(options);
    expect(await record()).toMatchObject({ state: "failed", reason: expect.stringContaining("did not answer"), after: expect.stringContaining("did not answer") });
  });

  it("does not take a restart that did not happen for a switch that worked", async () => {
    // The services still answer, on the old Node: only /proc says the new one was never started.
    const { options, record, linked, folder } = await setup({ restartFails: true });
    await switchNode(options);
    expect(await record()).toMatchObject({ state: "rolled-back", reason: expect.stringContaining("boxpilot-helper.service runs on") });
    expect(await linked("node")).toBe(path.join(folder, "bin", "node"));
  });

  it("rewrites a drop-in that starts the old folder's node, and leaves its comment alone", async () => {
    const { options, override, linkDirectory, folder, runsOn, calls } = await setup({ dropIn: true });
    expect(await switchNode(options)).toMatchObject({ state: "done", dropIns: [override] });
    expect(await readFile(override, "utf8")).toBe(`[Service]\nExecStart=\nExecStart=${linkDirectory}/node /opt/boxpilot/server/index.mjs\n# ${folder}/bin/node was the first\n`);
    expect(calls).toContain("daemon-reload");
    expect(await runsOn("boxpilot.service")).toBe("24.24.0");
  });

  it("waits for a task that is running, and changes nothing when it does not finish", async () => {
    const finishes = await setup({ taskRounds: 3 });
    expect(await switchNode(finishes.options)).toMatchObject({ state: "done" });
    const stays = await setup({ taskRounds: 10_000 });
    expect(await switchNode(stays.options)).toMatchObject({ state: "postponed", reason: "a BoxPilot task was still running" });
    expect(stays.calls.some((call) => /restart/.test(call))).toBe(false);
    expect(await stays.linked("node")).toBe(path.join(stays.folder, "bin", "node"));
  });

  it("stands aside when a service runs on something else already", async () => {
    const { options, proc, pids, calls } = await setup();
    const exe = path.join(proc, String(pids["boxpilot.service"]), "exe");
    await rm(exe);
    await symlink("/usr/bin/env", exe);
    expect(await switchNode(options)).toMatchObject({ state: "postponed", reason: "boxpilot.service runs on /usr/bin/env, not on Node.js 24.19.0" });
    expect(calls.some((call) => /restart/.test(call))).toBe(false);
  });

  it("removes the older ones BoxPilot unpacked, not the installer's, the last one or one in use", async () => {
    const { options, root, proc } = await setup();
    for (const version of ["24.16.0", "24.17.0", "24.18.0", "22.10.0"]) {
      await fakeNodeTree(path.join(root, `node-v${version}`), { version });
      if (version !== "24.18.0") await writeFile(path.join(root, `node-v${version}`, nodeMarkerFile), "{}");
    }
    await mkdir(path.join(proc, "900"));
    await symlink(path.join(await realpath(path.join(root, "node-v24.17.0")), "bin", "node"), path.join(proc, "900", "exe"));
    expect(await switchNode(options)).toMatchObject({ state: "done", removed: ["24.16.0"] });
    expect((await readdir(root)).sort()).toEqual(["node-v22.10.0", "node-v24.17.0", "node-v24.18.0", "node-v24.19.0", "node-v24.24.0"]);
  });

  it("refuses when nothing is staged", async () => {
    const { options, switchFile } = await setup();
    await writeFile(switchFile, JSON.stringify({ state: "done" }));
    await expect(switchNode(options)).rejects.toThrow("No Node.js is waiting");
  });
});

describe("the switch and a BoxPilot update at the same moment", () => {
  const now = () => new Date("2026-12-23T14:05:00.000Z");

  it.skipIf(onWindows)("stands aside while an update holds the lock, and records why", async () => {
    const { switchFile, record } = await setup();
    const run = vi.fn(async () => ({ ok: false, code: 75, stdout: "", stderr: "" }));
    expect(await main([], { run, lockPath: "/run/x.lock", switchFile, now, self: "/opt/boxpilot/scripts/boxpilot-node-switch.mjs", node: "/opt/node-v24.19.0/bin/node" })).toBe(3);
    expect(run.mock.calls[0].slice(0, 2)).toEqual(["/usr/bin/flock", ["-w", "60", "-E", "75", "/run/x.lock", "/opt/node-v24.19.0/bin/node", "/opt/boxpilot/scripts/boxpilot-node-switch.mjs", "--locked"]]);
    expect(await record()).toMatchObject({ state: "postponed", reason: "a BoxPilot update was running" });
  });

  it.skipIf(onWindows)("holds the lock under its own name while it works, for whoever presses Update meanwhile", async () => {
    const { directory } = await setup();
    const lockPath = path.join(directory, "upgrade.lock");
    const change = vi.fn(async () => { expect(await readFile(lockPath, "utf8")).toMatch(/^pid=\d+ ref=Node\.js started=2026-12-23T14:05:00\.000Z by=node-switch\n$/); return { state: "done" }; });
    expect(await main(["--locked"], { lockPath, now, change })).toBe(0);
    expect(change).toHaveBeenCalledOnce();
    expect(await main(["--locked"], { lockPath, now, change: async () => ({ state: "postponed" }) })).toBe(3);
  });
});
