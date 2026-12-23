/**
 * Moving BoxPilot to a Node.js that `runtime.node.stage` put beside the one in use, with a way back.
 *
 * It runs as `scripts/boxpilot-node-switch.mjs` in a transient unit of its own, started by the helper
 * at an idle moment (self-restart.mjs), and on the OLD Node by its full path: the new one is what is
 * on trial, and the folder of the old one stays. In order:
 *   1. hold the upgrade script's lock for the whole switch, so a BoxPilot update pressed at the same
 *      moment is refused and says what it waits for, and a running one stops this instead;
 *   2. wait for root tasks (`boxpilot-run@`) still running, and give up if they do not finish;
 *   3. move every link in /usr/local/bin that leads into the old folder, and any unit drop-in that
 *      names it, to the new one;
 *   4. restart the helper and the web service, and ask whether both answer and both really run on
 *      the new Node (/proc/<pid>/exe), because a link that moved proves nothing by itself;
 *   5. if not, put every link and drop-in back, restart on the old Node, and say so.
 * What happened is kept in node-switch.json, which the Runtimes page and the owner's notice read.
 */
import { lstat, mkdir, readFile, readdir, readlink, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileDurably } from "./durable-file.mjs";
import { webListenFromEnv } from "./env-file.mjs";
import { compareNodeVersions, nodeFolders, nodeLinkDirectory, nodeRoot, nodeSwitchFile, nodeUnits, parseNodeVersion, readNodeSwitch } from "./node-runtime.mjs";
import { localHealthUrl } from "./tasks/update.mjs";
import { processesIn, relink } from "./tasks/runtimes.mjs";

const systemctl = process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl";
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const agentsUnit = "boxpilot-agents.service";
const gatewayUnit = "boxpilot-model-gateway.service";

/** Links in the command folder that lead into `folder`, with what each would lead to in `next`. */
export async function linksInto(folder, next, { linkDirectory = nodeLinkDirectory } = {}) {
  const moves = [];
  for (const entry of (await readdir(linkDirectory).catch(() => [])).sort()) {
    const place = path.join(linkDirectory, entry);
    const info = await lstat(place).catch(() => null);
    if (!info?.isSymbolicLink()) continue;
    const target = await readlink(place);
    const absolute = path.resolve(linkDirectory, target);
    if (absolute !== folder && !absolute.startsWith(`${folder}${path.sep}`)) continue;
    const moved = path.join(next, path.relative(folder, absolute));
    // A command the new folder does not have keeps leading to the old one, which stays on disk.
    if (await realpath(moved).then(() => true, () => false)) moves.push({ place, before: target, after: moved });
  }
  return moves;
}

/** Drop-ins of BoxPilot's own units that start the old folder's node by its full path, rewritten to the link. */
export async function dropInsNaming(folder, { unitDirectory = "/etc/systemd/system", linkDirectory = nodeLinkDirectory } = {}) {
  const changes = [];
  const binary = path.join(folder, "bin", "node");
  for (const entry of (await readdir(unitDirectory).catch(() => [])).sort()) {
    if (!/^boxpilot(?:-[a-z-]+)?(?:@)?\.service\.d$/.test(entry)) continue;
    for (const name of (await readdir(path.join(unitDirectory, entry)).catch(() => [])).sort()) {
      if (!name.endsWith(".conf")) continue;
      const file = path.join(unitDirectory, entry, name);
      const before = await readFile(file, "utf8").catch(() => null);
      if (before === null) continue;
      const after = before.split("\n").map((line) => (/^\s*(?:Exec[A-Za-z]+|ConditionPathExists)\s*=/.test(line) ? line.replaceAll(binary, path.join(linkDirectory, "node")) : line)).join("\n");
      if (after !== before) changes.push({ file, before, after });
    }
  }
  return changes;
}

/**
 * @param {{ run: (binary: string, args?: string[], options?: any) => Promise<any>, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => Date, log?: (line: string) => void,
 *   root?: string, linkDirectory?: string, unitDirectory?: string, switchFile?: string, envFile?: string, proc?: string, attempts?: number, taskWaitMs?: number }} options
 */
export async function switchNode({ run, fetchImpl = globalThis.fetch, sleep = pause, now = () => new Date(), log = (line) => console.log(line), root = nodeRoot, linkDirectory = nodeLinkDirectory, unitDirectory = "/etc/systemd/system", switchFile = nodeSwitchFile, envFile = process.env.BOXPILOT_ENV_FILE ?? "/etc/boxpilot/boxpilot.env", proc = "/proc", attempts = 60, taskWaitMs = 10 * 60_000 }) {
  const staged = await readNodeSwitch({ file: switchFile });
  if (staged?.state !== "staged" || !parseNodeVersion(staged.from?.version) || !parseNodeVersion(staged.to?.version)) throw new Error("No Node.js is waiting to be switched to");
  const { from, to } = staged;
  const save = async (state, extra = {}) => {
    const record = { state, from, to, stagedAt: staged.stagedAt, at: now().toISOString(), ...extra };
    await mkdir(path.dirname(switchFile), { recursive: true });
    await writeFileDurably(switchFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return record;
  };
  const active = async (unit) => (await run(systemctl, ["is-active", "--quiet", unit], { timeout: 15_000 })).ok;

  // A root task outlives the helper that started it, and its caller would lose the answer.
  for (let waited = 0; ; waited += 5_000) {
    const listed = await run(systemctl, ["list-units", "--plain", "--no-legend", "--no-pager", "--state=active,activating,deactivating", "boxpilot-run@*"], { timeout: 15_000 });
    // One that could not be asked about is not "none".
    const busy = !listed.ok || listed.stdout.split("\n").some((line) => line.trim());
    if (!busy) break;
    if (waited >= taskWaitMs) {
      log(`A BoxPilot task was still running, so BoxPilot stays on Node.js ${from.version}`);
      return save("postponed", { reason: listed.ok ? "a BoxPilot task was still running" : "the running tasks could not be read" });
    }
    await sleep(5_000);
  }

  const links = await linksInto(from.folder, to.folder, { linkDirectory });
  if (!links.some(({ place }) => path.basename(place) === "node")) return save("postponed", { reason: `${path.join(linkDirectory, "node")} no longer leads to Node.js ${from.version}` });
  const dropIns = await dropInsNaming(from.folder, { unitDirectory, linkDirectory });
  const wasRunning = [];
  for (const unit of nodeUnits) if (await active(unit)) wasRunning.push(unit);
  // One that runs on something else already (a unit somebody edited) would never pass the check
  // below, and finding that out would cost two restarts.
  for (const unit of wasRunning) {
    const pid = Number((await run(systemctl, ["show", "-p", "MainPID", "--value", unit], { timeout: 15_000 })).stdout);
    const exe = Number.isInteger(pid) && pid > 0 ? await readlink(path.join(proc, String(pid), "exe")).catch(() => null) : null;
    if (exe !== await realpath(path.join(from.folder, "bin", "node")).catch(() => null)) return save("postponed", { reason: `${unit} runs on ${exe ?? "an unknown program"}, not on Node.js ${from.version}` });
  }
  const gateway = await active(gatewayUnit);
  const url = localHealthUrl(webListenFromEnv(await readFile(envFile, "utf8").catch(() => "")));

  /** Null when every unit that was running answers on this Node, else what is wrong. */
  async function wrongWith(folder, givenUp = () => null) {
    const binary = await realpath(path.join(folder, "bin", "node")).catch(() => null);
    let problem = "nothing answered";
    let steady = 0;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (givenUp()) return givenUp();
      if (attempt) await sleep(1_000);
      problem = null;
      for (const unit of wasRunning) {
        const shown = await run(systemctl, ["show", "-p", "MainPID", "--value", unit], { timeout: 15_000 });
        const pid = Number(shown.stdout);
        const exe = Number.isInteger(pid) && pid > 0 ? await readlink(path.join(proc, String(pid), "exe")).catch(() => null) : null;
        if (!(await active(unit)) || !exe) { problem = `${unit} is not running`; break; }
        if (exe !== binary) { problem = `${unit} runs on ${exe}, not on ${binary}`; break; }
      }
      if (!problem && wasRunning.includes("boxpilot.service")) {
        const answer = await fetchImpl(url, { signal: AbortSignal.timeout(3_000), redirect: "error" }).then((response) => response.ok, () => false);
        if (!answer) problem = `BoxPilot did not answer at ${url}`;
      }
      // Three looks in a row: a unit that starts and falls over is "running" in between.
      steady = problem ? 0 : steady + 1;
      if (steady >= 3) return null;
    }
    return problem ?? "it did not stay up";
  }

  async function restart() {
    if (dropIns.length) await run(systemctl, ["daemon-reload"], { timeout: 60_000 });
    for (const unit of wasRunning) {
      const result = await run(systemctl, ["restart", unit], { timeout: 2 * 60_000 });
      if (!result.ok) log(`${unit} did not restart: ${String(result.stderr).split("\n").at(-1)}`);
    }
  }

  async function putBack(reason) {
    log(`Putting BoxPilot back on Node.js ${from.version}: ${reason}`);
    const stuck = [];
    for (const { place, before } of links) await relink(before, place).catch((error) => { stuck.push(`${place} (${error.message})`); });
    for (const { file, before } of dropIns) await writeFileDurably(file, before).catch((error) => { stuck.push(`${file} (${error.message})`); });
    await restart();
    const wrong = stuck.length ? `could not put back ${stuck.join(", ")}` : await wrongWith(from.folder);
    if (gateway) await run(systemctl, ["start", gatewayUnit], { timeout: 60_000 });
    await run(systemctl, ["try-restart", agentsUnit], { timeout: 60_000 });
    if (wrong) log(`BoxPilot is not well on Node.js ${from.version} either: ${wrong}`);
    return save(wrong ? "failed" : "rolled-back", { reason, ...(wrong ? { after: wrong } : {}) });
  }

  await save("switching");
  let stopped = null;
  const onSignal = () => { stopped = "the switch was stopped"; };
  process.once("SIGTERM", onSignal);
  try {
    let reason = null;
    try {
      for (const { place, after } of links) await relink(after, place);
      for (const { file, after } of dropIns) await writeFileDurably(file, after);
      log(`BoxPilot's Node.js link moved from ${from.version} to ${to.version}; restarting BoxPilot`);
      await restart();
      reason = await wrongWith(to.folder, () => stopped) ?? stopped;
    } catch (error) { reason = error.message; }
    if (reason) return await putBack(reason);
  } finally { process.off("SIGTERM", onSignal); }

  // The agents and the model gateway follow once BoxPilot is well: neither decides whether it is.
  await run(systemctl, ["try-restart", agentsUnit], { timeout: 60_000 });
  if (gateway) await run(systemctl, ["restart", gatewayUnit], { timeout: 60_000 });
  log(`BoxPilot runs on Node.js ${to.version}. ${from.version} stays in ${from.folder}`);
  const removed = await pruneNodeFolders({ keep: [from.version, to.version], root, linkDirectory, proc, log }).catch((error) => { log(`Older Node.js folders were left: ${error.message}`); return []; });
  return save("done", { moved: links.map(({ place }) => place), dropIns: dropIns.map(({ file }) => file), removed });
}

/**
 * Older Node folders of the same line that BoxPilot unpacked: about 200 MB each, one per update. Kept
 * are the one in use, the one before it, any a program still runs from and any a command leads to.
 */
export async function pruneNodeFolders({ keep, root = nodeRoot, linkDirectory = nodeLinkDirectory, proc = "/proc", log = (_line) => {} }) {
  const line = parseNodeVersion(keep.at(-1))?.major;
  const removed = [];
  for (const { version, folder, byBoxPilot } of await nodeFolders({ root })) {
    if (!byBoxPilot || keep.includes(version) || parseNodeVersion(version)?.major !== line) continue;
    if (keep.every((kept) => compareNodeVersions(version, kept) === 1)) continue;
    if ((await processesIn(await realpath(folder), { proc })).length || (await linksInto(folder, folder, { linkDirectory })).length) continue;
    await rm(folder, { recursive: true, force: true });
    removed.push(version);
    log(`Removed Node.js ${version}, which nothing uses any more`);
  }
  return removed;
}
