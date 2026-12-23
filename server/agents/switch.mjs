/**
 * The Agents switch: the owner's settings for the module (on or off, quiet hours, budget, processors,
 * web search, the folder, connectors, the runtime), pausing and resuming Agents or one agent, and the
 * kill switch, which cancels what waits, stops what runs, withdraws what agents staged and has the
 * runner stop its model. Part of the agents service (service.mjs), which hands it what it uses (M70:
 * moved out of service.mjs).
 */
import { isLocalAddress, normalizeEndpoint } from "../../packages/harness/src/index.mjs";
import { normalizeQuietHours, tomorrowMorning } from "./budget.mjs";
import { coreLimits, effectiveCores } from "./caps.mjs";
import { agentsRuntimeKey, agentsSettingKey, refuse } from "./common.mjs";
import { connectors, readFolderSetting } from "./connectors.mjs";
import { defaultModuleSettings, moduleBudgetCeilings, normalizeRuntimeSettings } from "./settings.mjs";
import { budgetCeilings } from "./spec.mjs";

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit, wake: () => void,
 *   personOf: BoxPilot.Agents.PersonOf, agentFor: (person: any, agentId: string) => any,
 *   moduleSettings: () => any, runtimeSettings: () => any, presentModule: (person: any) => any,
 *   presentAgent: (person: any, agent: any) => any, runEnded: (run: any, options?: { tree?: boolean }) => void,
 *   dropUnapprovedActs: (options: { all?: boolean, reason: string }) => number,
 *   finishPlan: (plan: any, steps: any, state: string, reason: string, options?: { report?: boolean }) => void,
 *   setKnowledgeSources: (person: any, input: any) => void, ensureRunnerToken: () => any,
 *   settleCpu: (options?: { force?: boolean }) => Promise<unknown>, askModelStop: () => void,
 *   processors: number, loopLog: (key: string) => (error: any) => void,
 * }} deps
 */
export function createAgentSwitch({ store, state, now, audit, wake, personOf, agentFor, moduleSettings, runtimeSettings, presentModule, presentAgent, runEnded, dropUnapprovedActs, finishPlan, setKnowledgeSources, ensureRunnerToken, settleCpu, askModelStop, processors, loopLog }) {
  function saveModule(caller, input) {
    const person = personOf(caller);
    if (person.role !== "owner") refuse(403, "Only the owner turns Agents on or off", "forbidden");
    const current = moduleSettings();
    const next = { ...current };
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") refuse(400, "enabled is true or false", "invalid_setting");
      next.enabled = input.enabled;
      if (input.enabled) { next.killedAt = null; }
    }
    if (input.quietHours !== undefined) {
      try { next.quietHours = normalizeQuietHours(input.quietHours); } catch (error) { refuse(400, error.message, "invalid_setting"); }
    }
    if (input.notify !== undefined) next.notify = input.notify === true;
    // M45.7: the nightly evaluation compares the routes too, when Claude is connected. It costs money.
    if (input.evaluation !== undefined) next.evaluation = { ...(current.evaluation ?? {}), compareNightly: input.evaluation?.compareNightly === true };
    if (input.embeddings !== undefined) next.embeddings = input.embeddings === true;
    if (input.budget !== undefined) {
      const raw = input.budget ?? {};
      const whole = (value, fallback, { min, max }, what) => {
        if (value === undefined) return fallback;
        if (!Number.isInteger(value) || value < min || value > max) refuse(400, `${what} must be ${min} to ${max}`, "invalid_setting");
        return value;
      };
      const current_ = current.budget ?? defaultModuleSettings.budget;
      next.budget = { runsPerDay: whole(raw.runsPerDay, current_.runsPerDay, moduleBudgetCeilings.runsPerDay, "Runs a day for all agents"), modelSecondsPerDay: whole(raw.modelSecondsPerDay, current_.modelSecondsPerDay, moduleBudgetCeilings.modelSecondsPerDay, "Thinking time a day for all agents, in seconds,") };
    }
    if (input.raiseCeiling !== undefined) {
      const raw = input.raiseCeiling ?? {};
      if (typeof raw !== "object" || Array.isArray(raw)) refuse(400, "Send the most BoxPilot may raise each limit to", "invalid_setting");
      const saved = current.raiseCeiling ?? defaultModuleSettings.raiseCeiling;
      const ceiling = (field, what) => {
        const value = raw[field];
        if (value === undefined) return saved[field] ?? null;
        if (value === null) return null;
        const { min, max } = budgetCeilings[field];
        if (!Number.isInteger(value) || value < min || value > max) refuse(400, `${what} must be ${min} to ${max}, or left empty`, "invalid_setting");
        return value;
      };
      next.raiseCeiling = { stepsPerRun: ceiling("stepsPerRun", "Tool rounds a run"), tokensPerRun: ceiling("tokensPerRun", "Reading room a run, in tokens,"), runSeconds: ceiling("runSeconds", "The time limit a run, in seconds,") };
    }
    if (input.cores !== undefined) {
      // Processors while a person waits and in the background (M40): 2 to 8, never more than this
      // machine's processors less two, and the background never more than while someone waits.
      const ceiling = effectiveCores({}, { processors }).ceiling;
      const raw = input.cores ?? {};
      const saved = current.cores ?? defaultModuleSettings.cores;
      const count = (value, fallback, what) => {
        if (value === undefined) return fallback;
        if (!Number.isInteger(value) || value < coreLimits.min || value > ceiling) refuse(400, `${what} must be ${coreLimits.min} to ${ceiling} on this server (it has ${processors} processors, and two stay free)`, "invalid_setting");
        return value;
      };
      const waiting = count(raw.waiting, Math.min(saved.waiting, ceiling), "Processors while you wait");
      const background = count(raw.background, Math.min(saved.background, ceiling), "Processors in the background");
      if (background > waiting) refuse(400, "The background gets no more processors than a question someone waits on", "invalid_setting");
      next.cores = { waiting, background };
    }
    if (input.webSearch !== undefined) {
      const enabled = input.webSearch?.enabled === true;
      let endpoint = input.webSearch?.endpoint ?? current.webSearch?.endpoint ?? null;
      if (endpoint) {
        const onThisNetwork = "Web search goes through a SearXNG on this network: give its address here, like http://192.168.1.20:8089";
        try { endpoint = normalizeEndpoint(endpoint); } catch { refuse(400, onThisNetwork, "invalid_setting"); }
        const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
        if (/^[\d.:a-f]+$/i.test(host) && !isLocalAddress(host)) refuse(400, onThisNetwork, "invalid_setting");
      }
      if (enabled && !endpoint) refuse(400, "Give the address of your SearXNG to turn web search on", "invalid_setting");
      next.webSearch = { enabled, endpoint };
    }
    if (input.folder !== undefined) {
      let folder;
      try { folder = readFolderSetting(input.folder?.path ?? null); } catch (error) { refuse(400, error.message, "invalid_setting"); }
      if (input.folder?.enabled === true && !folder) refuse(400, "Name the folder to learn from", "invalid_setting");
      next.folder = { enabled: input.folder?.enabled === true, path: folder };
    }
    if (input.connectors !== undefined) {
      const raw = input.connectors ?? {};
      const credentialName = (value) => {
        if (value === null || value === undefined || value === "") return null;
        if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value)) refuse(400, "A connector's token is the name of a saved credential, like notion-token", "invalid_setting");
        return value;
      };
      const channels = Array.isArray(raw.slack?.channels) ? raw.slack.channels : current.connectors?.slack?.channels ?? [];
      if (channels.length > 10 || channels.some((channel) => typeof channel !== "string" || !/^[CG][A-Z0-9]{6,20}$/.test(channel))) refuse(400, "Slack channels are up to ten channel ids, like C0123456789", "invalid_setting");
      next.connectors = {
        notion: { enabled: raw.notion?.enabled === true, credential: credentialName(raw.notion?.credential ?? current.connectors?.notion?.credential) },
        slack: { enabled: raw.slack?.enabled === true, credential: credentialName(raw.slack?.credential ?? current.connectors?.slack?.credential), channels },
      };
      for (const id of ["notion", "slack"]) if (next.connectors[id].enabled && !next.connectors[id].credential) refuse(400, `Name the saved credential ${connectors[id].title} reads with`, "invalid_setting");
    }
    state.setSetting(agentsSettingKey, next, { updatedBy: person.id });
    let runtime = runtimeSettings();
    if (input.runtime !== undefined) {
      runtime = normalizeRuntimeSettings(input.runtime, runtime);
      state.setSetting(agentsRuntimeKey, runtime, { updatedBy: person.id });
    }
    if (input.knowledge !== undefined) setKnowledgeSources(person, input.knowledge);
    audit("settings.agents.changed", { actorId: person.id, subjectId: person.id, details: { enabled: next.enabled, quietHours: next.quietHours, notify: next.notify, driver: runtime.driver, endpoint: runtime.endpoint, budget: next.budget, embeddings: next.embeddings, webSearch: next.webSearch?.enabled ?? false, folder: next.folder?.enabled ?? false, notion: next.connectors?.notion?.enabled ?? false, slack: next.connectors?.slack?.enabled ?? false, cores: next.cores ?? defaultModuleSettings.cores, raiseCeiling: next.raiseCeiling ?? defaultModuleSettings.raiseCeiling } });
    if (next.enabled && !current.enabled) void ensureRunnerToken().catch(loopLog("agents.runner-token"));
    // A new background number applies at once when nothing waits on the runner (M40).
    if (input.cores !== undefined || (input.enabled !== undefined && !next.enabled)) void settleCpu({ force: true }).catch(loopLog("agents.cpu"));
    wake();
    return { module: presentModule(person), runtime };
  }

  function pauseModule(caller, { until = null } = {}) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Viewers cannot pause agents", "forbidden");
    // A pause with an end would start agents again by itself: after the kill switch that is the owner's to do.
    if (moduleSettings().killedAt) refuse(409, "The kill switch stopped agents: they stay stopped until the owner starts them again", "agents_killed");
    const resumeAt = until === "tomorrow" ? tomorrowMorning(now()) : until ? new Date(until) : null;
    if (resumeAt && (Number.isNaN(resumeAt.getTime()) || resumeAt <= now() || resumeAt.getTime() - now().getTime() > 30 * 86_400_000)) refuse(400, "Pause until a time within the next thirty days", "invalid_pause");
    state.setSetting(agentsSettingKey, { ...moduleSettings(), paused: true, pausedUntil: resumeAt ? resumeAt.toISOString() : null, pausedBy: person.id }, { updatedBy: person.id });
    audit("agents.module.paused", { actorId: person.id, details: { until: resumeAt?.toISOString() ?? null } });
    return presentModule(person);
  }

  function resumeModule(caller) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Viewers cannot resume agents", "forbidden");
    const settings = moduleSettings();
    if (settings.killedAt && person.role !== "owner") refuse(403, "After the kill switch only the owner starts agents again", "forbidden");
    state.setSetting(agentsSettingKey, { ...settings, paused: false, pausedUntil: null, pausedBy: null, killedAt: null }, { updatedBy: person.id });
    audit("agents.module.resumed", { actorId: person.id });
    wake();
    return presentModule(person);
  }

  /** Stop everything now: cancel what waits, stop what runs, tell the runner to stop its model. */
  function killSwitch(caller) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Viewers cannot stop agents", "forbidden");
    const settings = moduleSettings();
    state.setSetting(agentsSettingKey, { ...settings, paused: true, pausedUntil: null, pausedBy: person.id, killedAt: now().toISOString() }, { updatedBy: person.id });
    let cancelled = 0; let stopped = 0;
    for (const run of store.activeRuns()) {
      const ended = store.finishRun(run.id, run.state === "queued" ? { state: "cancelled", reason: "Stopped by the kill switch" } : { state: "killed", reason: "Stopped by the kill switch" });
      if (!ended) continue;
      if (ended.state === "cancelled") cancelled += 1; else stopped += 1;
      // Nothing new is queued after the kill switch, a supervisor's follow-up included.
      runEnded(ended, { tree: false });
    }
    askModelStop();
    // Everything an agent staged that still waits on a person goes with it (ADR-013), and every plan stops (M45.6).
    const withdrawn = dropUnapprovedActs({ all: true, reason: "Withdrawn by the agents' kill switch" });
    for (const plan of store.openPlans()) finishPlan(plan, plan.steps, "cancelled", "Stopped by the agents' kill switch", { report: false });
    audit("agents.module.killed", { actorId: person.id, details: { cancelled, stopped, withdrawn } });
    void settleCpu({ force: true }).catch(loopLog("agents.cpu"));
    wake();
    return { module: presentModule(person), cancelled, stopped };
  }

  function pauseAgent(caller, agentId, { until = null } = {}) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Viewers cannot pause agents", "forbidden");
    const agent = agentFor(person, agentId);
    const resumeAt = until === "tomorrow" ? tomorrowMorning(now()) : until ? new Date(until) : null;
    if (resumeAt && (Number.isNaN(resumeAt.getTime()) || resumeAt <= now())) refuse(400, "Pause until a time that has not passed", "invalid_pause");
    store.setPaused(agent.id, true, { until: resumeAt?.toISOString() ?? null });
    // What waits is cancelled now; what runs stops at its runner's next heartbeat (runnerHeartbeat).
    for (const run of store.activeRuns().filter((entry) => entry.agentId === agent.id && entry.state === "queued")) runEnded(store.finishRun(run.id, { state: "cancelled", reason: "The agent was paused" }));
    audit("agents.paused", { actorId: person.id, subjectId: agent.id, details: { until: resumeAt?.toISOString() ?? null } });
    return presentAgent(person, store.getAgent(agent.id));
  }

  function resumeAgent(caller, agentId) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Viewers cannot resume agents", "forbidden");
    const agent = agentFor(person, agentId);
    store.setPaused(agent.id, false);
    audit("agents.resumed", { actorId: person.id, subjectId: agent.id });
    wake();
    return presentAgent(person, store.getAgent(agent.id));
  }

  return { saveModule, pauseModule, resumeModule, killSwitch, pauseAgent, resumeAgent };
}
