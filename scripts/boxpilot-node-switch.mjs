#!/usr/local/bin/node
/**
 * Switches BoxPilot to the Node.js an update staged, and back if BoxPilot is not well on it. Started
 * by the helper in a transient unit, on the Node being left (server/node-switch.mjs says why).
 *
 * The upgrade script's lock is held for the whole run by flock(1), which this starts itself under:
 * Node has no call for it. Exit 0: BoxPilot was restarted (on the new Node, or back on the old one).
 * Exit 3: nothing was restarted, because an update or a task was in the way.
 */
import { pathToFileURL } from "node:url";
import { writeFile } from "node:fs/promises";
import { fixedRun } from "../server/exec.mjs";
import { writeFileDurably } from "../server/durable-file.mjs";
import { nodeSwitchFile, readNodeSwitch } from "../server/node-runtime.mjs";
import { switchNode } from "../server/node-switch.mjs";
import { upgradeLockPath } from "../server/tasks/update.mjs";

const lockHeld = 75;
const lockWaitSeconds = 60;

/**
 * @param {string[]} argv
 * @param {{ run?: typeof fixedRun, lockPath?: string, switchFile?: string, now?: () => Date, change?: typeof switchNode, self?: string, node?: string }} [options]
 */
export async function main(argv, { run = fixedRun, lockPath = upgradeLockPath, switchFile = nodeSwitchFile, now = () => new Date(), change = switchNode, self = process.argv[1], node = process.execPath } = {}) {
  if (argv[0] !== "--locked") {
    const locked = await run("/usr/bin/flock", ["-w", String(lockWaitSeconds), "-E", String(lockHeld), lockPath, node, self, "--locked"], { timeout: 30 * 60_000, onLine: (line) => console.log(line) });
    if (locked.code !== lockHeld) return locked.ok ? 0 : locked.code ?? 1;
    const staged = await readNodeSwitch({ file: switchFile });
    if (staged?.state === "staged") await writeFileDurably(switchFile, `${JSON.stringify({ ...staged, state: "postponed", at: now().toISOString(), reason: "a BoxPilot update was running" }, null, 2)}\n`, { mode: 0o600 });
    console.log("A BoxPilot update is running, so its Node.js was not switched");
    return 3;
  }
  // Who holds the lock, in the words the upgrade script and the System page show a second one.
  await writeFile(lockPath, `pid=${process.pid} ref=Node.js started=${now().toISOString()} by=node-switch\n`).catch(() => {});
  const result = await change({ run });
  return result.state === "postponed" ? 3 : 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (invokedPath === import.meta.url) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
