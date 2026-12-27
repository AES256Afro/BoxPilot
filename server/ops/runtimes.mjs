import path from "node:path";
import { nodeUnits, nodeVersionPattern } from "../node-runtime.mjs";
import { inspectRuntimes } from "../runtimes-inspect.mjs";
import { npmNamePattern, pypiNamePattern } from "../tool-releases.mjs";
import { plainVersionPattern } from "../tool-versions.mjs";
import { inspectTools } from "../tools-inspect.mjs";
import { usernamePattern } from "../tasks/users.mjs";
import { defineOperation } from "./registry.mjs";

const minutes = (value) => value * 60_000;
const versionField = { type: "string", pattern: nodeVersionPattern, maxLength: 14 };
const toolVersionField = { type: "string", pattern: plainVersionPattern, maxLength: 32 };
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
    defineOperation({
      // Names what people keep in their own homes, which a viewer cannot read (ADR-003).
      id: "runtimes.tools.inspect", title: "Read Composer and the pipx tools", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 60_000,
      description: "Which Composer this server has, and the pipx tools of the server and of each account. The global npm packages are read with their Node.js.",
      run: (_parameters, { run }) => inspectTools({ run }),
    }),
    defineOperation({
      id: "runtime.npm.update", title: "Update a global npm package", risk: "medium", timeoutMs: minutes(30),
      description: "Installs a newer release of one global npm package from npmjs.com, for the Node.js it belongs to. The package's own install scripts are not run. If npm fails, or one of its commands stops answering, the old release is put back.",
      parameters: { fields: { target: { type: "string", pattern: /^(?:boxpilot|\d{1,3})$/, maxLength: 8 }, name: { type: "string", pattern: npmNamePattern, maxLength: 214 }, version: toolVersionField } },
      run: ({ target, name, version }, { runUnit, jobLog }) => runUnit.runTask("runtime.npm.update", { target, name, version }, { timeoutMs: minutes(25), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "runtime.composer.install", title: "Install or update Composer", risk: "medium", timeoutMs: minutes(15),
      description: "Downloads a Composer release from getcomposer.org, checks it, tries it on this server's PHP and makes it the composer command. The one before stays in use until the new one has answered.",
      parameters: { fields: { version: toolVersionField } },
      run: ({ version }, { runUnit, jobLog }) => runUnit.runTask("runtime.composer.install", { version }, { timeoutMs: minutes(12), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "runtime.composer.remove", title: "Remove Composer", risk: "medium", timeoutMs: minutes(5),
      description: "Removes the composer command from /usr/local/bin. PHP, your projects and Composer's settings stay.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("runtime.composer.remove", {}, { timeoutMs: minutes(3), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "runtime.pipx.update", title: "Update a pipx tool", risk: "medium", timeoutMs: minutes(45),
      description: "Has pipx install the newest release from PyPI that fits this server's Python, as the person whose tool it is. A tool that belongs to the whole server or to root takes prebuilt packages only, so nothing is built from source as root. If that fails, or one of its commands stops answering, the old release is put back.",
      parameters: { fields: { owner: { type: "string", optional: true, pattern: usernamePattern, maxLength: 32 }, name: { type: "string", pattern: pypiNamePattern, maxLength: 100 }, version: { type: "string", pattern: /^[0-9][0-9A-Za-z.!+-]*$/, maxLength: 64 } } },
      run: ({ owner = "", name, version }, { runUnit, jobLog }) => runUnit.runTask("runtime.pipx.update", { owner, name, version }, { timeoutMs: minutes(40), logPath: jobLog?.path ?? null }),
    }),
  ];
}
