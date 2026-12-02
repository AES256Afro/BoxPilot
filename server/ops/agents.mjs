/**
 * The agents runtime's operations (M37). Agents themselves never run an operation: these are the
 * owner's, from the Agents section, each approved at its own tier - installing Unsloth, starting or
 * stopping the capped runner, downloading a model, switching to it, removing one - and the reads the
 * section and the agents' tools make through the helper.
 *
 * Downloads and installs need the network and root, so they run in boxpilot-run@ (server/tasks/
 * agents.mjs). Switching the model is a check here that it is downloaded whole; the choice itself
 * is recorded by the web process (index.mjs, operationRecordHooks), where the runner reads it.
 */
import { defineOperation } from "./registry.mjs";
import { setRunnerProcessors } from "../agents/cpu.mjs";
import { agentsPaths, checkDownloaded, inspectRuntime } from "../agents/host.mjs";
import { ggufPattern, repoPattern } from "../agents/models.mjs";
import { createPiholeReader } from "../agents/pihole.mjs";
import { createTheyspyReader } from "../agents/theyspy.mjs";
import { managedCredentialProblem } from "../credentials.mjs";

const minutes = (count) => count * 60_000;
const modelFields = {
  repo: { type: "string", maxLength: 80, pattern: repoPattern },
  file: { type: "string", maxLength: 160, pattern: ggufPattern },
  projector: { type: "string", maxLength: 160, pattern: ggufPattern, optional: true, nullable: true },
};

export function agentsOperations() {
  return [
    defineOperation({
      // operator (ADR-003): it lists what the runner's state holds, as root. It runs nothing from there.
      id: "agents.runtime.inspect", title: "Read the agents runtime", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 45_000,
      description: "Whether Unsloth is installed, whether the capped runner unit is running, and which models are downloaded. Nothing is changed.",
      run: (_parameters, { run }) => inspectRuntime({ run }),
    }),
    defineOperation({
      id: "agents.runtime.install", title: "Install the agents runtime (Unsloth)", risk: "medium", minimumRole: "owner", timeoutMs: minutes(45), maxTimeoutMs: minutes(180), runsRootTask: true,
      description: "Installs Unsloth (GGUF only, no PyTorch) into /var/lib/boxpilot-agents/unsloth with Unsloth's own installer, run as the unprivileged boxpilot-agents user rather than root, and the OpenMP library its llama.cpp needs. Downloads about 2 GB. The installer takes Unsloth's newest release; BoxPilot says when that is not the one it was measured with. Nothing is started.",
      run: (_parameters, { runUnit, jobLog, timeScale = 1 }) => runUnit.runTask("agents.install", {}, { timeoutMs: Math.round(minutes(43) * timeScale), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "agents.runtime.enable", title: "Start the agents runner", risk: "medium", minimumRole: "owner", timeoutMs: minutes(3),
      description: "Starts the agents runner and keeps it starting with this server. It is capped: four processors in the background, up to eight while you wait, the lowest priority, 12 GB of memory, and reachable from this server only. A model is loaded only when an agent runs, and unloaded after an hour with nothing to do.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("agents.enable", {}, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // Run by BoxPilot itself at each run (M40, ADR-009), as the TLS renewal runs its operation:
      // more processors while a person waits, the background ones otherwise. Low: it only moves the
      // runner's quota between the owner's two settings, both inside the machine's ceiling. Internal
      // (sweep 3): BoxPilot calls the helper with it directly, so no card, flow, schedule or person
      // stages it - a steered agent once proposed every processor, all the time, as one click.
      id: "agents.runtime.cpu", title: "Set the agents runner's processors", risk: "low", minimumRole: "owner", timeoutMs: 45_000, internal: true,
      description: "Sets how many processors the agents runner may use: your \"while you wait\" number during a run a person waits on, the \"background\" number otherwise. The lowest priority and the memory cap stay, and a raise is taken back after the run's longest time. Never more than eight, or all of this machine's processors but two.",
      parameters: {
        exact: true,
        fields: {
          processors: { type: "number", validate: (value) => (Number.isInteger(value) && value >= 1 && value <= 64 ? null : "must be a whole number of processors") },
          background: { type: "number", validate: (value) => (Number.isInteger(value) && value >= 1 && value <= 64 ? null : "must be a whole number of processors") },
          resetAfterSeconds: { type: "number", validate: (value) => (Number.isInteger(value) && value >= 60 && value <= 7_200 ? null : "must be 60 to 7200 seconds") },
        },
      },
      run: (parameters, { run }) => setRunnerProcessors(parameters, { run }),
    }),
    defineOperation({
      id: "agents.runtime.disable", title: "Stop the agents runner", risk: "low", timeoutMs: minutes(3),
      description: "Stops the agents runner, and with it any model it was running, and keeps it from starting with this server. Agents stay as they are and wait until it is started again.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("agents.disable", {}, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "agents.model.download", title: "Download a model for agents", risk: "medium", minimumRole: "owner", timeoutMs: minutes(60), maxTimeoutMs: minutes(240), runsRootTask: true,
      description: "Downloads one of Unsloth's Qwen GGUF models, and its vision projector, from huggingface.co into the runner's model cache, as the runner's own user. Every byte is checked against the SHA-256 Hugging Face publishes; space is checked first. The model in use is not changed.",
      parameters: { fields: modelFields },
      run: (parameters, { runUnit, jobLog, timeScale = 1 }) => runUnit.runTask("agents.model.download", parameters, { timeoutMs: Math.round(minutes(58) * timeScale), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "agents.model.switch", title: "Switch the agents' model", risk: "medium", minimumRole: "owner", timeoutMs: 30_000,
      description: "Uses a downloaded model for the next agent run. The model in use stays downloaded, to switch back to.",
      parameters: { fields: modelFields },
      run: (parameters) => checkDownloaded(parameters, { paths: agentsPaths }),
    }),
    defineOperation({
      // M103: an agent an operator pointed at Claude, as-is or with the owner's documents, before
      // 1.255.0 made that the owner's choice. The change is the agents service's (record hook in
      // index.mjs), which refuses anyone but the owner again; this only carries which agent.
      id: "agents.model.lower", title: "Keep an agent's data on this server", risk: "medium", minimumRole: "owner", timeoutMs: 30_000,
      description: "Sets back to the default only the choices an operator made about where one agent's data goes (Claude, data sent as-is, your documents), in a new version of the agent. Everything else about the agent stays as it is, and you can choose those again yourself.",
      parameters: { fields: { agentId: { type: "string", pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/ } } },
      run: async (parameters) => ({ agentId: parameters.agentId }),
    }),
    defineOperation({
      id: "agents.model.remove", title: "Remove a downloaded model", risk: "medium", minimumRole: "owner", timeoutMs: minutes(2),
      description: "Deletes a downloaded model and its vision projector to free the space. The model agents use now cannot be removed.",
      parameters: { fields: { ...modelFields, current: { type: "string", maxLength: 260, optional: true, nullable: true } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("agents.model.remove", parameters, { timeoutMs: minutes(1), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "agents.connector.sync", title: "Bring documents in from Notion or Slack", risk: "low", minimumRole: "owner", timeoutMs: minutes(10),
      description: "Reads the pages a Notion integration can see, or the last week of the Slack channels named, with a read-only token saved as a named credential, and brings their text into the agents' learning library. Nothing is written to Notion or Slack, and who wrote a Slack message is left out.",
      parameters: {
        exact: true,
        fields: {
          connector: { type: "string", enum: ["notion", "slack"] },
          // A token the owner saved for this connector, never one BoxPilot keeps for itself (sweep 1).
          credentialName: { type: "string", pattern: /^[a-z][a-z0-9-]{0,31}$/, validate: (name) => managedCredentialProblem(name) },
          channels: { type: "array", optional: true, validate: (value) => (value.length <= 10 && value.every((channel) => typeof channel === "string" && /^[CG][A-Z0-9]{6,20}$/.test(channel)) ? null : "up to ten Slack channel ids") },
        },
      },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("agents.connector.sync", parameters, { timeoutMs: minutes(9), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // operator (ADR-003): it reads Pi-hole's own databases through root Docker access.
      id: "app.pihole.inspect", title: "Read Pi-hole's numbers", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 60_000,
      description: "Where Pi-hole runs (a BoxPilot app, another container, or the host), whether it is blocking, and network-wide counts for the last day: queries, blocked, each upstream, the blocklists' age and the most blocked domains. Never which device asked for what. Nothing is changed.",
      run: (_parameters, { run, apps }) => createPiholeReader({ run, apps }).inspect(),
    }),
    defineOperation({
      // operator (ADR-003): it runs TheySpy's own read-only summary in its container through root Docker access.
      id: "app.theyspy.inspect", title: "Read what TheySpy found", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 60_000,
      description: "Runs TheySpy's read-only summary inside its container: devices that looked up spyware or ad-intelligence addresses (and whether Pi-hole blocked them), traces found on devices, and exploited bugs in software a device runs, for the last week. Opens TheySpy's database read-only; nothing is changed or sent anywhere.",
      run: (_parameters, { run, apps }) => createTheyspyReader({ run, apps }).inspect(),
    }),
  ];
}
