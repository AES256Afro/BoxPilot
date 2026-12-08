/**
 * The Agents module's settings and the model runtime's, as saved, with their defaults and limits. Read
 * by the agents service and the routes, scripts and tests that predate this file through service.mjs
 * (M70: moved out of service.mjs, so the parts of the service in modules of their own read them
 * without importing the service).
 */
import { isLoopbackAddress, normalizeEndpoint } from "../../packages/harness/src/index.mjs";
import { defaultQuietHours } from "./budget.mjs";
import { defaultCores } from "./caps.mjs";
import { AgentError } from "./common.mjs";
import { defaultModelId, modelById } from "./models.mjs";

/**
 * What serves the model: Unsloth (the owner's choice, the default); llama.cpp's own llama-server from
 * the same install with no Studio layer (ADR-005 leaves that choice to the owner); a model server the
 * owner already runs on this machine; or the fake model, for tests and the demo only.
 */
export const runtimeDrivers = Object.freeze(["unsloth", "llama-server", "external", "fake"]);

export const defaultModuleSettings = Object.freeze({
  enabled: false, paused: false, pausedUntil: null, pausedBy: null, killedAt: null, quietHours: defaultQuietHours, notify: true,
  // One budget across every agent, on top of each agent's own.
  budget: Object.freeze({ runsPerDay: 300, modelSecondsPerDay: 21_600 }),
  // Meaning search for memory: embeddings from the model server's /v1/embeddings, indexed in quiet hours.
  embeddings: true,
  // Processors while a person waits, and for everything else (M40, ADR-009): the owner's decision.
  cores: Object.freeze({ ...defaultCores }),
  // Opt-in, and off: web search through the owner's own SearXNG, a folder to learn from, and
  // read-only Notion and Slack through named credentials.
  webSearch: Object.freeze({ enabled: false, endpoint: null }),
  folder: Object.freeze({ enabled: false, path: null }),
  connectors: Object.freeze({ notion: Object.freeze({ enabled: false, credential: null }), slack: Object.freeze({ enabled: false, credential: null, channels: [] }) }),
  // M58: how far BoxPilot may raise an agent's own limits past its template when two scheduled runs
  // in a row ran out, set once by the owner. Unset, the template's figure is as far as it goes.
  raiseCeiling: Object.freeze({ stepsPerRun: null, tokensPerRun: null, runSeconds: null }),
});
export const moduleBudgetCeilings = Object.freeze({ runsPerDay: { min: 10, max: 2_000 }, modelSecondsPerDay: { min: 60, max: 86_400 } });

export function defaultRuntimeSettings() {
  const model = modelById(defaultModelId);
  return { driver: "unsloth", repo: model.repo, file: model.file, projector: model.projector, quant: model.quant, endpoint: null, contextTokens: model.contextTokens, idleStopMinutes: 60, maxTokens: 1_024, temperature: 0.2 };
}

/** The owner's runtime choices as stored; the model itself changes only through agents.model.switch. */
export function normalizeRuntimeSettings(input, current = defaultRuntimeSettings()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AgentError(400, "Send the runtime's settings", "invalid_setting");
  const driver = input.driver ?? current.driver;
  if (!runtimeDrivers.includes(driver) || (driver === "fake" && process.env.BOXPILOT_AGENTS_ALLOW_FAKE !== "1")) throw new AgentError(400, "The runtime is Unsloth, llama.cpp's llama-server, or a model server already running on this machine", "invalid_setting");
  let endpoint = null;
  if (driver === "external") {
    try { endpoint = normalizeEndpoint(input.endpoint ?? current.endpoint ?? ""); } catch (error) { throw new AgentError(400, error.message, "invalid_setting"); }
    // The runner may reach this machine and nothing else (IPAddressDeny=any in its unit).
    if (!isLoopbackAddress(new URL(endpoint).hostname) && new URL(endpoint).hostname !== "localhost") throw new AgentError(400, "An agent's model server must be on this machine: use http://127.0.0.1:<port>", "invalid_setting");
  }
  const integer = (value, fallback, min, max, what) => {
    if (value === undefined || value === null || value === "") return fallback;
    if (!Number.isInteger(value) || value < min || value > max) throw new AgentError(400, `${what} must be ${min} to ${max}`, "invalid_setting");
    return value;
  };
  return {
    ...current,
    driver,
    endpoint,
    contextTokens: integer(input.contextTokens, current.contextTokens, 2_048, 32_768, "The context"),
    // Unsloth unloads the model itself after 15 quiet minutes (UNSLOTH_MODEL_IDLE_TTL); this stops the
    // whole server, its Python backend too, so idle is then no process at all.
    idleStopMinutes: integer(input.idleStopMinutes, current.idleStopMinutes, 5, 720, "Minutes before an idle model server stops"),
    maxTokens: integer(input.maxTokens, current.maxTokens, 128, 4_096, "The longest answer in tokens"),
  };
}
