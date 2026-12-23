import path from "node:path";
import { nodeUnits, nodeVersionPattern } from "../node-runtime.mjs";
import { inspectRuntimes } from "../runtimes-inspect.mjs";
import { defineOperation } from "./registry.mjs";

const minutes = (value) => value * 60_000;
const versionField = { type: "string", pattern: nodeVersionPattern, maxLength: 14 };
const installDirectory = () => process.env.BOXPILOT_INSTALL_DIR ?? "/opt/boxpilot";

/** Node.js, PHP and Python on this server. PHP and Python are Ubuntu's packages: apt.upgrade and apt.install move them. */
export function runtimeOperations() {
  return [
    defineOperation({
      id: "runtimes.inspect", title: "Read the runtimes", risk: "low", readOnly: true, timeoutMs: 2 * 60_000,
      description: "Which Node.js, PHP and Python this server has, where each came from, and what Ubuntu offers for the ones it installed.",
      run: (_parameters, { run, selfRestart }) => inspectRuntimes({ run, selfRestart }),
    }),
    defineOperation({
      // BoxPilot restarts on the new Node once this job and the work beside it have finished.
      id: "runtime.node.update", title: "Update the Node.js BoxPilot runs on", risk: "medium", timeoutMs: minutes(35), restartsService: "drained",
      description: "Downloads the release from nodejs.org, checks it and puts it beside the Node.js in use, with your global npm packages. Once nothing else is running, BoxPilot restarts on it; if BoxPilot does not come back well, the old Node.js is put back. The old one stays on the server.",
      parameters: { fields: { version: versionField } },
      run: async (parameters, { runUnit, jobLog, selfRestart, progress }) => {
        const staged = await runUnit.runTask("runtime.node.stage", { version: parameters.version }, { timeoutMs: minutes(30), logPath: jobLog?.path ?? null });
        // On the old Node by its own path: the new one is what the switch is trying out.
        const scheduled = selfRestart?.request([...nodeUnits], { reason: `Node.js ${staged.version} replaces ${staged.from}`, command: [staged.node, path.join(installDirectory(), "scripts", "boxpilot-node-switch.mjs")], timeoutMs: minutes(35) }) === true;
        if (!scheduled) throw new Error(`Node.js ${staged.version} is downloaded, but the switch to it could not be arranged. BoxPilot still runs on ${staged.from}.`);
        progress?.(`BoxPilot switches to Node.js ${staged.version} once this job and any work running beside it have finished, and is away for a few seconds. The Runtimes page says how it went.`, "stdout");
        return { ...staged, switchScheduled: true };
      },
    }),
    defineOperation({
      id: "runtime.node.install", title: "Install another Node.js line", risk: "medium", timeoutMs: minutes(35),
      description: "Installs a Node.js release from nodejs.org beside the one BoxPilot runs on, as commands with its number: node26, npm26 and npx26. Run again with a newer release of the same line, it updates that line and keeps its global npm packages. Programs already running keep the release they started with.",
      parameters: { fields: { version: versionField } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("runtime.node.install", { version: parameters.version }, { timeoutMs: minutes(30), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "runtime.node.remove", title: "Remove a Node.js line", risk: "medium", timeoutMs: minutes(10),
      description: "Removes a Node.js line installed beside BoxPilot's, with its commands and its global npm packages. It stops, changing nothing, while a program is running on it. The Node.js BoxPilot runs on cannot be removed.",
      parameters: { fields: { line: { type: "number", validate: (value) => (Number.isInteger(value) && value > 0 && value < 1000 ? null : "must be a line such as 26") } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("runtime.node.remove", { line: parameters.line }, { timeoutMs: minutes(5), logPath: jobLog?.path ?? null }),
    }),
  ];
}
