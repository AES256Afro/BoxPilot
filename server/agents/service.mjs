/**
 * The agents service (M37), in the web process: everything about agents except running a model.
 *
 * - Agents and their versions (spec.mjs), created from templates, edited, rolled back, paused.
 * - The run queue. A run is queued by a person (ask, the test console), a schedule, an event or a
 *   quiet-hours learning pass, and handed to the capped runner one at a time for the whole server.
 *   Budgets are checked when a run is queued and again when it is handed out; a queue that is full
 *   drops unattended runs rather than growing; a run whose runner stops answering is marked
 *   interrupted and never retried on its own.
 * - The runner's side of the conversation: it asks for work, sends its steps, asks for tools by
 *   name, and finishes. Every tool runs here, as the run's person (tools.mjs); every plan is
 *   checked against the registry and that person (assistant/plan.mjs) and becomes a card that
 *   waits for a person to approve each step at its own tier through the ordinary job path.
 * - The module switch, the pause (for an agent, or everything, "until tomorrow"), and the kill
 *   switch, which cancels what is queued, stops what runs and tells the runner to stop its model.
 *
 * The audit trail records who started what, when, how long it took and how it ended; never a
 * question, an answer or a tool's output.
 */
import os from "node:os";
import { finalRedaction } from "../assistant/prompt.mjs";
import { boxAttribute, boxLine, checkCitations, detectInjection, readStructuredAnswer, sanitizeUntrusted, secondOpinion, stripWrapperBlocks, verifyAnswer, wrapNote, wrapToolOutput } from "../../packages/harness/src/index.mjs";
import { createRedactor, loadRedactionPolicy } from "../redaction.mjs";
import { layoutOperations } from "../runbook.mjs";
import { budgetState, createRateLimit, defaultQuietHours, inQuietHours, nextQuietStart, nextScheduledRun, scheduledRunsLeft, startOfLocalDay } from "./budget.mjs";
import { checkPlan } from "./card-checks.mjs";
import { coreLimits, effectiveCores, physicalCores, runnerCaps, runnerUnit, threadsFor } from "./caps.mjs";
import { createAgentChat } from "./chat.mjs";
import { scanFolder } from "./connectors.mjs";
import { findingReaderKinds, sharingOf, withoutToolCitations } from "./findings.mjs";
import { decodeVector, episodeOf, foldThread, hybridSearch, memoryTiers, readVector } from "./memory.mjs";
import { platformEmbeddingItems } from "./platform.mjs";
import { unslothModelSpec } from "./models.mjs";
import { agentsNamed, chainOf, checkHandoff, specialistsFor, treeOf } from "./orchestrator.mjs";
import { plannerTaskMessage, systemMessage, taskMessage } from "./prompt.mjs";
import { agentEvents, budgetCeilings, budgetRaise, normalizeSpec, outputFormats, scopeWarnings } from "./spec.mjs";
import { limitUse, stoppedAt, workKinds } from "./limit-use.mjs";
import { finishedStates } from "./store.mjs";
import { agentTemplates, templateById, templateQuestions } from "./templates.mjs";
import { describeTools, readToolInput, roleAtLeast, toModelTool, toolAllowed, toolById, toolCatalog, toolCategories, toolsNamedIn } from "./tool-catalog.mjs";
import { ToolError, createToolRunner, readableSources } from "./tools.mjs";
import { stopReasonOf } from "./tool-text.mjs";
import { neutralizeLinks } from "./zulip.mjs";
import { houseNames } from "./cloud.mjs";
import { grantProblem } from "./grants.mjs";
import { createAgentActing, terminalJobStates } from "./acting.mjs";
import { defaultModuleSettings, defaultRuntimeSettings, moduleBudgetCeilings } from "./settings.mjs";
import { createAgentRunCalls } from "./run-calls.mjs";
import { createAgentSwitch } from "./switch.mjs";
import { createAgentMemoryTab } from "./memory-tab.mjs";
import { createAgentAnswers } from "./answers.mjs";
import { createCardReach } from "./card-reach.mjs";
import { createCardClosing } from "./card-closing.mjs";
import { createAgentRuntime } from "./runtime-state.mjs";
import { createAgentTaint } from "./taint.mjs";
import { createAgentEvaluation } from "./evaluation.mjs";
import { createAgentExamples } from "./examples.mjs";
import { createAgentFindings } from "./findings-service.mjs";
import { createAgentLibrary } from "./library.mjs";
import { createAgentMigrations } from "./migrations.mjs";
import { createAppNeeds } from "./app-needs.mjs";
import { createAgentNotices } from "./notices.mjs";
import { createRunnerKey } from "./runner-key.mjs";
import { createAgentAdmin } from "./agent-admin.mjs";
import { createTemplateSync } from "./template-sync.mjs";
import { createCardSteps } from "./card-steps.mjs";
import { createCloudRuns } from "./cloud-runs.mjs";
import { createTeamChat } from "./team-chat.mjs";
import { composeDigest } from "./digest.mjs";
import { logged } from "../logged-loop.mjs";
import { agentsKnowledgeKey, agentsRuntimeKey, agentsSettingKey, clip, finite, imageDescribeAgentId, learnedFor, memoryIndexAgentId, modelSpeedKey, refuse, staysLocal, visionKey } from "./common.mjs";
// Read from here by routes, scripts and tests that predate common.mjs.
export { agentsMigrationsKey, agentsRuntimeKey, modelSpeedKey } from "./common.mjs";
export { defaultModuleSettings, defaultRuntimeSettings, moduleBudgetCeilings, normalizeRuntimeSettings, runtimeDrivers } from "./settings.mjs";



export const serviceLimits = Object.freeze({
  leaseMs: 60_000,
  pollWaitMs: 25_000,
  // The longest a run's processors are waited on once it is claimed. The runner waits 15 s past its
  // long poll for the answer; a lowering still in hand before a raise is two of these, and fits.
  cpuChangeTimeoutMs: 6_000,
  heartbeatMs: 10_000,
  runnerOnlineMs: 90_000,
  queueMax: 20,
  queuePerAgent: 2,
  askTtlMs: 2 * 3600_000,
  systemTtlMs: 18 * 3600_000,
  eventCooldownMs: 30 * 60_000,
  // The same alert starts the same agent once a day: one container going unhealthy and back started 112 of 121 event runs in two weeks.
  sameAlertMs: 24 * 3600_000,
  refusedEveryMs: 3600_000,
  notifyCooldownMs: 6 * 3600_000,
  notifyPerDay: 4,
  // The same problem is told once a week: 44 of 50 notices in a month repeated one the owner knew of.
  noticeRepeatMs: 7 * 86_400_000,
  toolCallsPerStep: 3,
  // Twenty steps (the most a spec may give) of three calls each (M44, M65): at 24, the Environment
  // Scout's ten steps would run out of calls before steps whenever it read three tools at once.
  maxToolCallsPerRun: 60,
  proposalsPerRun: 2,
  noteWritesPerRun: 5,
  answerChars: 12_000,
  questionChars: 2_000,
  toolOutputChars: 4_000,
  stepTextChars: 6_000,
  // M46.8: the task message kept with the run (its notes, memories and findings around the question).
  promptChars: 16_000,
  modelStepsPerRun: 64,
  proposalTtlMs: 7 * 86_400_000,
  // A plan proposed again at every run is the same card, but for three weeks at most.
  proposalMaxMs: 21 * 86_400_000,
  // How long the alerts a card is about stay clear before it closes, and how often its steps are looked at again.
  cardClearMs: 3600_000,
  cardCheckMs: 6 * 3600_000,
  // M68: how long a plan a person dismissed is not proposed again by the same agent.
  dismissedQuietMs: 14 * 86_400_000,
  asksPerHour: 30,
  runGraceMs: 60_000,
  memoryInPrompt: 4,
  indexBatch: 48,
  docChunkChars: 1_200,
  webhookFiresPerMinute: 6,
  lowConfidence: 0.5,
  tickMs: 60_000,
  notesInPrompt: 8,
  toolTimeoutMs: 35_000,
  evalQuestions: 10,
  evalEveryMs: 3600_000,
  // The nightly evaluation (M40): once a day at most, the evaluations kept to draw accuracy over
  // time, and what one question is reckoned to cost before it is queued.
  nightlyEvalEveryMs: 20 * 3600_000,
  evalHistory: 60,
  evalSecondsPerQuestion: 120,
  // Findings (M44): at most this many offered to a run, each cut to this much in the prompt (about
  // 225 tokens: read twice, by the planner and by the calls that act), and a finding kept at most
  // this long, a note's size.
  findingsInPrompt: 3,
  // M47.3: how near a finding's embedding must be to the request's to be offered by meaning.
  findingsMinCosine: 0.55,
  findingPromptChars: 900,
  findingChars: 2_000,
  // Examples (M46): how many of the agent's examples go to the runner for it to choose from, and how
  // many the planner is shown.
  examplePool: 24,
  examplesInPrompt: 3,
  // The longest the tick waits on a read outside this process (2026-10 sweep 2): a golden question's
  // fact (the inventory's df and docker, the helper) and a scan of the owner's folder (a NAS).
  factsTimeoutMs: 60_000,
  folderScanTimeoutMs: 120_000,
});

const personKinds = new Set(["ask", "manual", "eval"]);
/** Runs no person asked for and nothing handed a question to: the agent's own job, as its steps say it (M66.2). */
const unaskedKinds = ["schedule", "event", "webhook"];
const listWords = (items) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "");
/** Every kind of run, as the run list may be narrowed to. */
const runKinds = new Set(["ask", "manual", "schedule", "event", "learn", "eval", "webhook", "handoff", "continue", "index", "describe"]);
// One queue for every agent: a person's live question first, orchestrated follow-ups with it, then
// evaluations, events and webhooks, schedules, and background work (learning, indexing) last.
const kindRank = { ask: 0, manual: 0, continue: 0, handoff: 1, eval: 1, event: 2, webhook: 2, schedule: 3, learn: 4, index: 5, describe: 5 };
/**
 * Whether a person is waiting on this run: their own question, or a hand-off made for one. A
 * nightly evaluation (M40) asks as the agent's maker with nobody waiting: it is background work.
 */
const personWaiting = (run) => (personKinds.has(run.kind) && (run.kind !== "eval" || Boolean(run.requestedBy))) || (["handoff", "continue"].includes(run.kind) && Boolean(run.requestedBy));
/** What the conversation keeps in place of the answer of a run that read something like an instruction. */
const heldAnswerTurn = "(Not kept: that run read something that looked like an instruction, so BoxPilot left its answer out of the conversation.)";
/** What it keeps in place of the tools' lines the runner pasted for want of an answer: they are not something the agent said. */
const noAnswerTurn = "(It could not answer that time.)";
/** What a run on Claude reads in place of an answer that repeats an agent kept on the local model. */
const localAnswerTurn = "(Answered with the words of an agent kept on the local model, so the answer is not repeated here. Ask that agent again if you need it.)";
/**
 * How many characters of notes, memories and findings a task message may carry (M66): about a
 * quarter of the model's context at 3.6 characters a token, and never under 2,000. Eight notes
 * pasted whole were up to 2,900 tokens read cold on every run, and in a context of 8,192 they left
 * almost no room for what the tools said.
 */
const taskRoomChars = (contextTokens) => Math.max(2_000, Math.round((Number(contextTokens) || 8_192) * 3.6 * 0.25));
/** Takes whole items while they fit in `chars`: one too long for what is left is left out, never cut. */
function roomFor(chars) {
  let left = chars;
  const fits = (text, { whatever = false } = {}) => {
    if (!whatever && text.length > left) return false;
    left -= text.length;
    return true;
  };
  fits.left = () => Math.max(0, left);
  return fits;
}
/** "2 notes and 1 finding were left out for room.", or null when nothing was. */
function leftOutWords({ notes = 0, memories = 0, findings = 0 }) {
  const count = (n, one, many) => (n > 0 ? `${n} ${n === 1 ? one : many}` : null);
  const parts = [count(notes, "note", "notes"), count(memories, "memory", "memories"), count(findings, "finding", "findings")].filter(Boolean);
  if (!parts.length) return null;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  return `${list} ${notes + memories + findings === 1 ? "was" : "were"} left out for room.`;
}


/**
 * @param {{
 *   state?: any, store?: any, registry?: any, helper?: any, inventory?: any, knowledge?: any, appCatalog?: any,
 *   secretEnvNamesFor?: ((appId: string) => Promise<string[]> | string[]) | null, healthAlerts?: any, redactor?: any, loadRedaction?: typeof loadRedactionPolicy,
 *   tokenPath?: string | null, fetchJson?: any, now?: () => Date, limits?: Partial<typeof serviceLimits>, hostLoad?: () => number,
 *   fetcher?: typeof fetch | null, productVersion?: string | null, chatOptions?: object | null, processors?: number,
 *   physicalCoreCount?: number | null, folderScan?: typeof scanFolder, cloud?: any, houseNamesFor?: typeof houseNames,
 *   jobs?: any, repairScan?: any, appGlances?: any, runbookSection?: ((sectionId: string) => Promise<string | null>) | null,
 *   setupChecklist?: (() => Promise<any>) | null, dnsResilience?: { check: (options?: { fresh?: boolean, counts?: boolean }) => Promise<any> } | null,
 *   loopLog?: typeof logged, audit?: any,
 * }} [options]
 */
export function createAgentService({
  state,
  store,
  registry,
  helper = null,
  inventory = null,
  knowledge = null,
  // The app catalog's manifests, for apps.list's one line an app; `catalog()` below is the agents' own.
  appCatalog = null,
  // The runbook, a section at a time as a viewer may read it (runbook-service.mjs viewerSection).
  runbookSection = null,
  secretEnvNamesFor = null,
  healthAlerts = null,
  redactor = null,
  loadRedaction = loadRedactionPolicy,
  tokenPath = null,
  fetchJson = null,
  now = () => new Date(),
  limits: overrides = {},
  hostLoad = () => os.loadavg()[0] / Math.max(1, os.cpus().length),
  fetcher = null,
  productVersion = null,
  chatOptions = null,
  // This machine's processors and physical cores (M40): the ceiling for agents' processors, and the
  // most threads the model runs. `physicalCoreCount` undefined reads sysfs; null means unknown.
  processors = os.cpus().length,
  physicalCoreCount = undefined,
  // What reads the owner's folder (connectors.mjs); a test hands in one that never answers.
  folderScan = scanFolder,
  // Claude through the model gateway (M45.3, server/agents/cloud.mjs); null: every run is local.
  cloud = null,
  // The names a run on Claude replaces with stand-ins; a test hands in its own.
  houseNamesFor = houseNames,
  // Where background work that failed is said (logged-loop.mjs); a test hands in its own.
  loopLog = logged,
  // M45.5: the job service, through which an agent with leave to act stages and starts operations;
  // null: agents only propose.
  jobs = null,
  // M47: the Repair Center's scan, for repair.findings; null where there is none (the tool then says so).
  repairScan = null,
  // M51: the apps Today reads (server/app-glances.mjs), for baselinewatch.digest; null where there are none.
  appGlances = null,
  // M69: the Overview's setup list and the network page's DNS check, for setup.status and dns.status.
  setupChecklist = null,
  dnsResilience = null,
  // M117: the read-only audit, for audit.findings; null where there is none.
  audit: auditService = null,
} = {}) {
  const limits = { ...serviceLimits, ...overrides };
  const tools = createToolRunner({ state, store, registry, helper, inventory, knowledge, catalog: appCatalog, secretEnvNamesFor, now, webSearch: () => moduleSettings().webSearch, ...(fetcher ? { fetcher } : {}), repairScan, appGlances, runbookSection, setupChecklist, dnsResilience, audit: auditService });
  const audit = (type, entry) => { try { state.recordAudit?.(type, entry); } catch { /* the audit never stops a run */ } };
  const askLimit = createRateLimit({ capacity: limits.asksPerHour, refillPerSecond: limits.asksPerHour / 3600, now: () => now().getTime() });
  let redactorReady = redactor ? Promise.resolve(redactor) : null;
  const redactorFor = () => (redactorReady ??= Promise.resolve().then(() => loadRedaction()).then((policy) => createRedactor(policy), () => createRedactor()));
  let syncRedactor = redactor ?? createRedactor();
  void redactorFor().then((ready) => { syncRedactor = ready; });
  const redact = (text) => finalRedaction(text, syncRedactor);
  // The team chat (M38): posts from run outcomes, and #agent-files, only while Agents are on.
  const chat = createAgentChat({
    state, store, helper, now, redact, audit: (type, entry) => audit(type, entry), active: () => { const settings = moduleSettings(); return Boolean(settings.enabled) && !modulePaused(settings) && !settings.killedAt; },
    // M40.5: a question asked of the bot in Zulip, by someone the owner mapped to an account.
    ask: (input) => askFromChat(input),
    // M47.4: "+1" or "wrong: ..." under an agent's answer there is feedback on that run.
    feedback: (input) => feedbackFromChat(input),
    ...(chatOptions ?? {}),
  });
  // Kept across the service's life: when housekeeping last ran, and the alerts the last round saw.
  let lastPrune = 0;
  let lastModelCheck = 0;
  let previousAlerts = null;
  let droppedRuns = 0;
  let stopModelRequested = false;
  // Step kinds whose output the model is given, numbered T1, T2 ... in the order they happened.
  const outputKinds = ["tool", "memory", "proposal", "note", "notify", "handoff", "action"];
  const outputsSoFar = (runId) => store.countOutputs(runId, outputKinds);
  /** Every call a run has made, refused ones too: what its cap on tool calls counts, and its usage says. */
  const callsSoFar = (runId) => outputKinds.reduce((sum, kind) => sum + store.countSteps(runId, kind), 0) - store.countCarried(runId);

  // ---- settings ----

  function moduleSettings() {
    const saved = state.getSetting?.(agentsSettingKey, null) ?? {};
    return { ...defaultModuleSettings, ...saved, quietHours: saved.quietHours ?? defaultQuietHours };
  }
  function runtimeSettings() {
    return { ...defaultRuntimeSettings(), ...(state.getSetting?.(agentsRuntimeKey, null) ?? {}) };
  }
  function knowledgeSettings() {
    return { docs: true, registry: true, catalog: true, notes: true, documents: true, ...(state.getSetting?.(agentsKnowledgeKey, null) ?? {}) };
  }
  /** Paused now: by the switch, until a time that has not come yet, or by the kill switch, which no time ends. */
  function modulePaused(settings = moduleSettings()) {
    if (!settings.paused) return false;
    if (settings.killedAt) return true;
    return !settings.pausedUntil || Date.parse(settings.pausedUntil) > now().getTime();
  }
  const agentPaused = (agent) => agent.paused && (!agent.pausedUntil || Date.parse(agent.pausedUntil) > now().getTime());

  // ---- who may do what ----

  // What a past run was about, from its own first words, where every one was "A run on <date>"
  // beside the same date again (Stage 3 R2.1).
  const episodeTitle = (text) => {
    const first = String(text ?? "").replace(/\s+/g, " ").trim().match(/^(Asked "[^"]{0,90}"?|[^.?!]{0,90})/)?.[0] ?? "";
    return first.length > 3 ? (first.length >= 90 ? `${first.trimEnd()}…` : first) : "A past run";
  };
  const personOf = (caller) => {
    if (!caller?.id) refuse(401, "Sign in first", "unauthorized");
    return { id: caller.id, role: ["owner", "operator", "viewer"].includes(caller.role) ? caller.role : "viewer" };
  };
  const canEdit = (caller, agent) => caller.role === "owner" || (caller.role === "operator" && agent.createdBy === caller.id);
  const canAsk = (caller, agent) => Boolean(agent.spec?.triggers?.ask) && (agent.spec?.audience ?? []).includes(caller.role);
  /**
   * Another account's work is the owner's to see (M29.4): runs follow the jobs rule. An operator
   * sees the unattended runs of the agents they made, but only those that read as an operator at
   * most: a run that read as the owner holds the owner's facts (2026-10 sweep 2).
   */
  function canSeeRun(caller, run, agent = store.getAgent(run.agentId, { includeDeleted: true })) {
    if (caller.role === "owner") return true;
    if (run.requestedBy && run.requestedBy === caller.id) return true;
    return caller.role === "operator" && !run.requestedBy && agent?.createdBy === caller.id && roleAtLeast("operator", run.readRole);
  }
  /** Another account's id is the owner's to see (M29.4): anyone else sees their own, or nothing. */
  const ownActor = (caller, id) => (caller.role === "owner" || id === caller.id ? id ?? null : null);
  const canSeeProposal = (caller, proposal) => caller.role === "owner" || (proposal.requestedBy && proposal.requestedBy === caller.id)
    || (caller.role === "operator" && proposal.source === "agent" && !proposal.requestedBy && roleAtLeast("operator", proposal.forRole) && store.getAgent(proposal.agentId, { includeDeleted: true })?.createdBy === caller.id);

  function agentFor(caller, id, { edit = false } = {}) {
    const agent = store.getAgent(id);
    if (!agent) refuse(404, "There is no agent with that id", "agent_not_found");
    if (edit && !canEdit(caller, agent)) refuse(403, caller.role === "operator" ? "Operators change the agents they made; the owner changes any" : "Only the owner and operators change agents", "forbidden");
    if (!edit && caller.role === "viewer" && !canAsk(caller, agent)) refuse(404, "There is no agent with that id", "agent_not_found");
    return agent;
  }

  // ---- processors while someone waits (M40, ADR-009) ----

  let physical = physicalCoreCount ?? null;
  if (physicalCoreCount === undefined) void physicalCores().then((count) => { physical = count; });
  // What BoxPilot last set on the runner's unit: processors, whether that is the raised number,
  // when, when its timer takes it back, and the last failure. Unknown (null) until first set.
  const cpu = { applied: null, burst: false, at: null, resetAt: null, error: null };
  const cpuNow = () => ({ processors: cpu.applied, burst: cpu.burst, at: cpu.at, resetAt: cpu.resetAt, error: cpu.error });
  const coresNow = () => effectiveCores(moduleSettings().cores, { processors });
  /** A run's processors: the owner's "while you wait" number when a person waits on it, the background one otherwise. */
  const coresFor = (run) => (personWaiting(run) ? coresNow().waiting : coresNow().background);
  /** The caps the pages show: the unit's, with the owner's two processor numbers as the quotas (M40). */
  const capsNow = () => {
    const cores = coresNow();
    return { ...runnerCaps, cpuQuotaPercent: cores.background * 100, waitingQuotaPercent: cores.waiting * 100, modelThreads: threadsFor(cores.background, physical), unit: runnerUnit };
  };
  let cpuChanging = Promise.resolve(false);

  /**
   * Set the runner's processors through the root helper (agents.runtime.cpu), one change at a
   * time. A raise is re-armed for every run it serves, so its timer covers that run; lowering to
   * what is already set asks nothing. False when it could not be set: the run then goes with the
   * background number's threads, which the quota already allows.
   */
  function applyCpu(target, { resetAfterSeconds = 1_200, force = false } = {}) {
    const change = cpuChanging.then(async () => {
      const { background } = coresNow();
      const burst = target > background;
      if (!force && !burst && cpu.applied === target) return true;
      if (!helper) { cpu.error = { at: now().toISOString(), message: "BoxPilot's admin service is not available" }; return false; }
      try {
        const result = await helper.request("agents.runtime.cpu", { processors: target, background, resetAfterSeconds: Math.min(7_200, Math.max(60, Math.round(resetAfterSeconds))) }, { timeoutMs: limits.cpuChangeTimeoutMs });
        Object.assign(cpu, { applied: target, burst, at: now().toISOString(), resetAt: result?.resetAt ?? null, error: null });
        audit("agents.runtime.cpu", { details: { processors: target, background, burst } });
        return true;
      } catch (error) {
        cpu.error = { at: now().toISOString(), message: clip(String(error?.message ?? error), 200) };
        // A failed lowering leaves it unknown, so the next one is tried again.
        if (!burst) cpu.applied = null;
        return false;
      }
    });
    cpuChanging = change.catch(() => false);
    return change;
  }

  /** The background number once nobody waits on the runner: after a person's run, a pause, the kill switch, at start. */
  async function settleCpu({ force = false } = {}) {
    if (!force && !cpu.burst) return false;
    if (store.activeRuns().some((run) => personWaiting(run))) return false;
    return applyCpu(coresNow().background, { force });
  }

  // ---- the runner's presence and usage ----

  let runner = { id: null, version: null, lastSeenAt: null, usage: null, hostBusy: false, startedAt: null };
  const runnerOnline = () => Boolean(runner.lastSeenAt && now().getTime() - Date.parse(runner.lastSeenAt) < limits.runnerOnlineMs);
  function noteRunner(runnerId, usage = null, hostBusy = undefined) {
    if (runnerId !== runner.id) runner = { id: runnerId, version: null, lastSeenAt: null, usage: null, hostBusy: false, startedAt: now().toISOString() };
    runner.lastSeenAt = now().toISOString();
    if (usage && typeof usage === "object") runner.usage = sanitizeUsage(usage);
    if (typeof hostBusy === "boolean") runner.hostBusy = hostBusy;
  }
  function sanitizeUsage(usage) {
    return {
      state: ["idle", "starting", "loading", "running", "stopping"].includes(usage.state) ? usage.state : "idle",
      cpuPercent: Math.round(finite(usage.cpuPercent, 1600) * 10) / 10,
      memoryBytes: finite(usage.memoryBytes, 64 * 1024 ** 3),
      memoryPeakBytes: finite(usage.memoryPeakBytes, 64 * 1024 ** 3),
      cpuQuotaPercent: usage.cpuQuotaPercent === null ? null : finite(usage.cpuQuotaPercent, 1600) || null,
      memoryMaxBytes: usage.memoryMaxBytes === null ? null : finite(usage.memoryMaxBytes, 256 * 1024 ** 3) || null,
      throttledMs: finite(usage.throttledMs, 1e12),
      modelLoaded: usage.modelLoaded === true,
      model: typeof usage.model === "string" ? usage.model.slice(0, 160) : null,
      cgroup: usage.cgroup === true,
      readAt: now().toISOString(),
    };
  }
  function runnerStatus() {
    return { online: runnerOnline(), lastSeenAt: runner.lastSeenAt, version: runner.version, startedAt: runner.startedAt, hostBusy: runner.hostBusy, usage: runner.usage };
  }

  // ---- waking the runner's long poll ----

  const waiters = new Set();
  function wake() { for (const resolve of [...waiters]) resolve(); waiters.clear(); }

  // ---- live traces ----

  const subscribers = new Map();
  function emit(runId, event, data) {
    for (const listener of subscribers.get(runId) ?? []) { try { listener(event, data); } catch { /* a broken page must not stop a run */ } }
  }
  function subscribeRun(caller, runId, listener) {
    const person = personOf(caller);
    const run = store.getRun(runId);
    if (!run || !canSeeRun(person, run)) refuse(404, "There is no run with that id", "run_not_found");
    if (!subscribers.has(runId)) subscribers.set(runId, new Set());
    subscribers.get(runId).add(listener);
    return () => { subscribers.get(runId)?.delete(listener); if (!subscribers.get(runId)?.size) subscribers.delete(runId); };
  }

  // ---- budgets ----

  /**
   * An agent's use today. The nightly evaluation's questions take none of its runs: they measure
   * the agent rather than do its work, and the Environment Scout's seven took its four, so its
   * Sunday routine was refused every week (2026-10 sweep). Their model time still counts, and every
   * agent's runs together still count them.
   */
  function usedToday(agentId) {
    const used = store.usageSince(agentId, startOfLocalDay(now()).toISOString());
    return { ...used, runs: used.runs - used.nightlyEvals };
  }
  /**
   * Why `person` may not ask `agent` again today though its own day is not used up, or null (M113,
   * security F2): one viewer asked Tech Support its 60 runs and every account, the owner's included,
   * was refused until midnight. Someone who cannot change the agent may use a third of its runs and
   * of its model time; all such people together two thirds, so a third stays for the owner and the
   * agent's maker, whose asks only the whole day refuses.
   */
  function shareRefusal(person, agent) {
    if (canEdit(person, agent)) return null;
    const { runsPerDay, modelSecondsPerDay } = agent.spec.budget;
    const editor = (id) => id === agent.createdBy || state.findOwnerById?.(id)?.role === "owner";
    let others = { runs: 0, modelMs: 0 };
    let mine = { runs: 0, modelMs: 0 };
    for (const [id, used] of store.usageByAskerSince(agent.id, startOfLocalDay(now()).toISOString())) {
      if (editor(id)) continue;
      others = { runs: others.runs + used.runs, modelMs: others.modelMs + used.modelMs };
      if (id === person.id) mine = used;
    }
    const part = (whole, share) => Math.max(1, Math.floor(whole * share));
    if (mine.runs >= part(runsPerDay, 1 / 3) || mine.modelMs >= modelSecondsPerDay * 1000 / 3) return `You have asked ${agent.name} your share of its day: a third of its runs and its model time. Ask again tomorrow`;
    if (others.runs >= part(runsPerDay, 2 / 3) || others.modelMs >= modelSecondsPerDay * 1000 * 2 / 3) return `${agent.name} has answered all the questions it takes from other people today. Ask again tomorrow`;
    return null;
  }
  function budgetOf(agent, module = null) {
    const own = budgetState(agent.spec.budget, usedToday(agent.id));
    const all = module ?? moduleBudget();
    // One budget across all agents: whichever runs out first stops the run.
    return { ...own, modelMsLeft: Math.min(own.modelMsLeft, all.modelMsLeft), refusal: own.refusal ?? all.refusal };
  }
  /** Every agent's use today against the module's own budget. */
  function moduleBudget() {
    const used = store.usageSince(null, startOfLocalDay(now()).toISOString());
    const { runsPerDay, modelSecondsPerDay } = moduleSettings().budget ?? defaultModuleSettings.budget;
    const modelMsLeft = Math.max(0, modelSecondsPerDay * 1000 - used.modelMs);
    const refusal = used.runs >= runsPerDay ? `All agents together have used their ${runsPerDay} runs for today`
      : modelMsLeft <= 0 ? `All agents together have used their ${Math.round(modelSecondsPerDay / 60)} minutes of model time for today` : null;
    return { runsUsed: used.runs, runsPerDay, modelMsUsed: used.modelMs, modelSecondsPerDay, modelMsLeft, refusal };
  }

  // ---- queueing ----

  function queueCounts() {
    const active = store.activeRuns();
    return { queued: active.filter((run) => run.state === "queued").length, running: active.filter((run) => run.state === "running").length, active };
  }

  /** A run nobody is waiting on: a schedule, an event, a learning pass. Skipped quietly when it cannot run. */
  function enqueueSystem(agent, kind, trigger = {}) {
    const settings = moduleSettings();
    if (!settings.enabled || modulePaused(settings) || agentPaused(agent)) return { skipped: "paused" };
    const creator = agent.createdBy ? state.findOwnerById?.(agent.createdBy) : null;
    const role = creator?.role;
    const { active, queued } = queueCounts();
    // One waiting reads the server as it is when it runs, so a second would find nothing more - but a
    // change to another part of the server is another page of the Writer's.
    const samePart = (run) => trigger.event !== "server.changed" || run.trigger?.subject === trigger.subject;
    if (active.some((run) => run.agentId === agent.id && run.kind === kind && run.state === "queued" && samePart(run))) return { skipped: "already-queued" };
    const recordRefusal = (reason) => {
      const last = store.listRuns({ agentId: agent.id, limit: 5, states: ["refused"] })[0];
      if (last && now().getTime() - Date.parse(last.queuedAt) < limits.refusedEveryMs) return { skipped: "refused" };
      return { refused: store.enqueueRun({ agentId: agent.id, version: agent.version, kind, trigger, requestedBy: null, readRole: role ?? "viewer", readAs: agent.createdBy, state: "refused", reason }) };
    };
    if (!["owner", "operator"].includes(role)) return recordRefusal("The person who made this agent can no longer change the server, so it does not run on its own");
    const budget = budgetOf(agent);
    if (budget.refusal) return recordRefusal(budget.refusal);
    // What starts it leaves its routine the runs it still needs today, up to half the day's: four
    // alerts by noon took the Resource Watch's four runs, and its evening reading was refused.
    if (kind === "event" || kind === "webhook") {
      const kept = Math.min(scheduledRunsLeft(agent.spec.triggers?.schedule, now()), Math.floor(agent.spec.budget.runsPerDay / 2));
      if (kept && budget.runsLeft <= kept) return recordRefusal(`Its last ${kept === 1 ? "run" : `${kept} runs`} of the day ${kept === 1 ? "is" : "are"} kept for its schedule`);
    }
    // Its evaluation's questions are not its work: seven waiting at night took both its places, and
    // its morning routine was dropped for the day (2026-10 sweep 2).
    if (queued >= limits.queueMax || active.filter((run) => run.agentId === agent.id && run.kind !== "eval").length >= limits.queuePerAgent) {
      // A routine is not dropped: it stays due and is tried again at the next tick (tick).
      if (kind !== "schedule") droppedRuns += 1;
      return { skipped: "queue-full" };
    }
    const run = store.enqueueRun({ agentId: agent.id, version: agent.version, kind, trigger, requestedBy: null, readRole: role, readAs: agent.createdBy });
    wake();
    return { run };
  }

  /**
   * A person's run: an ask, or a run from the test console. Refused with a reason rather than dropped.
   * `trigger` is BoxPilot's own note of where it was asked (M40.5: a Zulip thread), never the caller's.
   */
  function startRun(caller, agentId, body = {}, { trigger = {} } = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    const kind = body.kind === "manual" ? "manual" : "ask";
    const settings = moduleSettings();
    if (!settings.enabled) refuse(409, "Agents are off. The owner turns them on in the Agents section.", "agents_off");
    if (modulePaused(settings)) refuse(409, settings.pausedUntil ? `Agents are paused until ${new Date(settings.pausedUntil).toLocaleString()}` : "Agents are paused", "agents_paused");
    if (agentPaused(agent)) refuse(409, `${agent.name} is paused`, "agent_paused");
    if (kind === "manual" && !canEdit(person, agent)) refuse(403, "Only the owner and the person who made this agent run it from the console", "forbidden");
    if (kind === "ask" && !canAsk(person, agent)) refuse(403, `${agent.name} does not take questions from you`, "forbidden");
    let question = typeof body.question === "string" ? body.question.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim() : "";
    if (kind === "ask" && !question) refuse(400, "Ask a question", "invalid_question");
    if (question.length > limits.questionChars) refuse(400, `Keep the question under ${limits.questionChars} characters`, "question_too_long");
    // A password pasted into a question is not kept, and never reaches the model.
    question = question ? redact(question) : null;
    // What the question is about (M107): a run, card or job the person may see, as BoxPilot recorded it.
    const asked = body.about == null ? null : aboutOf(person, body.about);
    const { active, queued } = queueCounts();
    if (active.some((run) => run.requestedBy === person.id && personKinds.has(run.kind) && run.kind !== "eval")) refuse(429, "One of your questions is already waiting or being answered. Wait for it, then ask again.", "agent_busy");
    const budget = budgetOf(agent);
    if (budget.refusal) refuse(429, `${agent.name} cannot run again today: ${budget.refusal.toLowerCase()}.`, "agent_budget");
    const share = shareRefusal(person, agent);
    if (share) refuse(429, `${share}.`, "agent_share");
    if (queued >= limits.queueMax) refuse(503, "Agents have too much waiting right now. Try again in a few minutes.", "agents_backlog");
    if (!askLimit.take(person.id)) refuse(429, `You have asked ${limits.asksPerHour} times in the last hour. Wait a little.`, "agent_rate_limited");
    // The asker's role, kept apart from readRole, which "notes for everyone" lowers to a viewer's:
    // Tech Support says who can make a change, and could not tell a viewer from the owner (Stage 3 U2.1).
    const run = store.enqueueRun({ agentId: agent.id, version: agent.version, kind, question, trigger: { ...trigger, ...(asked ? { about: asked.about } : {}), askerRole: person.role }, requestedBy: person.id, readRole: person.role, readAs: person.id });
    if (asked?.taint) flagInjection(run.id, asked.taint);
    wake();
    return presentRun(person, run, { steps: [] });
  }

  function cancelRun(caller, runId) {
    const person = personOf(caller);
    const run = store.getRun(runId);
    if (!run || !canSeeRun(person, run)) refuse(404, "There is no run with that id", "run_not_found");
    if (person.role === "viewer" && run.requestedBy !== person.id) refuse(403, "Viewers cancel only their own questions", "forbidden");
    const finished = store.finishRun(run.id, { state: "cancelled", reason: "Canceled by a person" });
    if (!finished) refuse(409, "That run has already finished", "run_finished");
    runEnded(finished);
    return presentRun(person, finished);
  }

  /**
   * Everything that follows a run's end, however it ended: the runner's finish, a person's cancel,
   * a pause, the kill switch, a deadline, a lost lease, a restart, a deleted agent, a budget at
   * hand-out. Before the 2026-10 sweep only the runner's finish did this, so a hand-off the server
   * ended left its supervisor waiting for good, a question asked in Zulip went unanswered there, and
   * a live trace showed the run going forever. Whoever watches the run sees how it ended; the team
   * chat gets what it would from the runner's finish; and a supervisor whose hand-offs have all
   * ended gets its follow-up - unless `tree` is false: after the kill switch nothing new is queued.
   */
  function runEnded(run, { tree = true } = {}) {
    if (!run) return;
    emit(run.id, "state", { state: run.state });
    if (["index", "describe"].includes(run.kind)) return;
    try {
      const agent = store.getAgent(run.agentId, { includeDeleted: true });
      chat.afterRun(agent, store.getVersion(run.agentId, run.version)?.spec ?? agent?.spec, store.getRun(run.id) ?? run);
      if (tree) continueTree(run);
      // A plan's check that ended, however it ended, lets its plan go on (M45.6).
      if (tree) planRunEnded(run);
    } catch { /* what follows a run's end is never a reason to fail the call that ended it */ }
  }

  // ---- the claim ----

  /**
   * Why a run may not start now for want of budget, or null. Checked again as it is handed out
   * (2026-10 sweep: two waiting questions both ran on one run a day), since the room a run was queued
   * with may be gone by then. A supervisor's follow-up is spared - the question it finishes was
   * counted, and the follow-up is not counted again (store.usageSince) - and so is a person's evaluation, started whole: a question refused here would be
   * graded wrong for want of budget rather than for its answer.
   */
  function handOutRefusal(run) {
    if (run.kind === "continue" || (run.kind === "eval" && run.requestedBy)) return null;
    if (["index", "describe"].includes(run.kind)) return moduleBudget().refusal;
    const agent = store.getAgent(run.agentId);
    if (!agent) return null;
    // A nightly question is given only what is left above the half of the day kept for people: less
    // than a question's worth, and it ran to end degraded and be graded wrong, a false drop in
    // accuracy (sweep 3). It is refused, and left out of the score (store.settleEvalRun).
    if (run.kind === "eval" && nightlyModelMs(agent) < limits.evalSecondsPerQuestion * 1000) return budgetOf(agent).refusal ?? "Not enough model time left tonight for an evaluation question: half of the day's is kept for people";
    return budgetOf(agent).refusal;
  }

  /**
   * Whether a queued run has waited longer than it may: a person's two hours, background work's
   * eighteen. A run that waits for quiet hours waits from when they begin: counted from when it was
   * queued, one queued just after they ended was cancelled before the next began (2026-10 sweep).
   */
  function waitedTooLong(run, at = now(), quietHours = moduleSettings().quietHours) {
    const ttl = personWaiting(run) ? limits.askTtlMs : limits.systemTtlMs;
    const waitingSince = run.trigger?.quietHours ? nextQuietStart(new Date(run.queuedAt), quietHours).getTime() : Date.parse(run.queuedAt);
    return at.getTime() - waitingSince > ttl;
  }
  const tooLongReason = "It waited too long to start";

  /** The run to hand out next, or null. Runs it ends on the way (cancelled, refused) go in `ended`. */
  function chooseRun(queued, { hostBusy = false, ended = [] } = {}) {
    const at = now();
    const quietHours = moduleSettings().quietHours;
    const quiet = inQuietHours(at, quietHours);
    const finish = (run, state, reason) => { const finished = store.finishRun(run.id, { state, reason }); if (finished) ended.push(finished); };
    const eligible = [];
    for (const run of queued) {
      if (!["index", "describe"].includes(run.kind)) {
        const agent = store.getAgent(run.agentId);
        if (!agent) { finish(run, "cancelled", "The agent was deleted"); continue; }
        if (agentPaused(agent)) continue;
      }
      if (waitedTooLong(run, at, quietHours)) { finish(run, "cancelled", tooLongReason); continue; }
      if (run.trigger?.quietHours && !quiet) continue;
      // The server is busy: people's questions still go, everything else waits.
      if ((hostBusy || hostLoad() > 0.85) && !personWaiting(run)) continue;
      eligible.push(run);
    }
    // A nightly evaluation, which nobody waits on, goes after everything else (M40).
    const rank = (run) => (run.kind === "eval" && !run.requestedBy ? 6 : kindRank[run.kind] ?? 9);
    eligible.sort((a, b) => rank(a) - rank(b) || a.queuedAt.localeCompare(b.queuedAt));
    for (const run of eligible) {
      const refusal = handOutRefusal(run);
      if (!refusal) return run;
      finish(run, "refused", refusal);
    }
    return null;
  }

  /**
   * The knowledge a run may read: each source only when the agent's spec and the owner's switch for
   * every agent both allow it, and the owner's documents only for the owner or an operator, as the
   * library's own page (2026-10 sweep: both were read regardless).
   */
  const sourcesFor = (spec, readRole, run = null) => {
    const sources = readableSources({ spec, sources: knowledgeSettings(), readRole });
    // A run on Claude (M45.3) reads the owner's documents - the library, connector imports and
    // Zulip files - only when its agent says so by name: they stay on the box otherwise.
    return keepsDocumentsHome(spec, run) ? { ...sources, documents: false } : sources;
  };
  const keepsDocumentsHome = (spec, run) => Boolean(run && cloudRuns.has(run.id) && spec?.model?.claudeReadsDocuments !== true);

  /** The account that made an agent, while it has a role that reads anything. */
  const makerOf = (agent) => {
    const maker = agent?.createdBy ? state.findOwnerById?.(agent.createdBy) : null;
    return maker && ["owner", "operator", "viewer"].includes(maker.role) ? maker : null;
  };

  /**
   * The specialists a supervisor's run may hand work to: only those whose maker may read at least
   * what the run reads (2026-10 sweep 3), and whose audience takes the run's reader (sweep 4)
   * (handoffRefusal). Work is never handed down: an owner's run's task - its words, the notes and
   * the finding the specialist keeps from it - would land where an operator reads it. Each with
   * whether its words are trusted: the owner's, or the supervisor's own maker's; any other
   * account's name and job are data, held to their words (claimPayload).
   */
  function specialistsForRun(spec, agent, readRole) {
    const eligible = store.listAgents().filter((entry) => !handoffRefusal({ readRole }, entry));
    const byId = new Map(eligible.map((entry) => [entry.id, entry]));
    return specialistsFor(spec, eligible, agent.id).map((entry) => ({ ...entry, trusted: writerTrusted(byId.get(entry.id), agent) }));
  }

  /** The tools a run is offered: the agent's permissions, the run's role, and what is switched on. */
  function offeredTools(run, spec, agent) {
    const settings = moduleSettings();
    const specialists = specialistsForRun(spec, agent, run.readRole);
    const sources = sourcesFor(spec, run.readRole, run);
    return toolCatalog.filter((tool) => {
      if (!toolAllowed(tool, spec.tools?.[tool.id], { kind: run.kind, readRole: run.readRole })) return false;
      if (tool.id === "docs.search") return sources.docs || sources.registry || sources.catalog || sources.documents;
      if (tool.id === "document.read") return sources.documents;
      if (tool.id === "web.search") return settings.webSearch?.enabled === true && Boolean(settings.webSearch?.endpoint);
      if (tool.id === "memory.search") return spec.memory?.enabled === true;
      // Notes are knowledge the agent's switch and the owner's both allow (2026-10 sweep 2).
      if (tool.id === "notes.read") return sources.notes;
      // A follow-up run writes the answer; it hands nothing further.
      if (tool.id === "agents.handoff") return specialists.length > 0 && run.kind !== "continue" && (run.depth ?? 0) < (spec.orchestration?.maxDepth ?? 2);
      // M45.5: only to an agent with leave to carry something out, on a run that may act.
      if (tool.id === "operations.run" || tool.id === "operations.plan") return mayAct(run, spec).ok && actable(spec).length > 0;
      // Not to a run that would be refused (M66.2): its schema is read on every call, and a small
      // model spent a step finding out.
      if (tool.id === "plan.propose") return !proposalRefusal(run, spec);
      if (tool.id === "notify.owner") return !noticeRefusal(run, spec);
      return true;
    });
  }

  /**
   * What the runtime is, for the runner: the model, the name to ask for, thinking, embeddings, and
   * (M40) the threads for the processors this run was given, with those processors.
   */
  function runtimeClaim(spec, cpuInfo = null) {
    const runtime = runtimeSettings();
    const thinking = spec?.model?.thinking === true;
    const threads = cpuInfo?.threads ?? threadsFor(coresNow().background, physical);
    return {
      cpu: cpuInfo ? { processors: cpuInfo.processors, threads, waiting: cpuInfo.waiting } : null,
      driver: runtime.driver,
      // Unsloth loads "repo:quant"; every request names the repo, since once Unsloth has unloaded
      // the model its /v1/models lists every GGUF in the cache, not only this one (the spike).
      model: runtime.driver === "unsloth" ? unslothModelSpec({ repo: runtime.repo, quant: runtime.quant }) : null,
      requestModel: ["unsloth", "llama-server"].includes(runtime.driver) ? runtime.repo : null,
      repo: runtime.repo, file: runtime.file, projector: runtime.projector,
      endpoint: runtime.driver === "external" ? runtime.endpoint : null,
      // One thread a processor (never more than the physical cores): a change of threads restarts
      // the model server, since llama-server's --threads is fixed when it starts (ADR-009).
      contextTokens: runtime.contextTokens, threads, idleStopMs: runtime.idleStopMinutes * 60_000,
      maxTokens: runtime.maxTokens, temperature: runtime.temperature,
      // Qwen's thinking is off unless the agent asks for it: on a CPU the spike's 4B spent 1,500
      // tokens thinking without answering. An agent may turn it on for hard tasks, within budget.
      extra: runtime.driver === "unsloth" || runtime.driver === "fake" ? { enable_thinking: thinking }
        : runtime.driver === "llama-server" ? { chat_template_kwargs: { enable_thinking: thinking } } : {},
      // Meaning search: Unsloth answers /v1/embeddings beside the chat model (its RAG embedder).
      // llama.cpp's server alone does not, so memory search falls back to words there.
      embeddings: moduleSettings().embeddings !== false && runtime.driver !== "llama-server",
      // How fast this model reads and writes on this server at these threads, as the runner last
      // measured it: what it works out a call's time from before its first call has been measured.
      speed: modelSpeed({ current: true, threads }),
    };
  }

  /**
   * The model's speed on this server, from the runner's runs: tokens a second reading a prompt and
   * writing an answer, with the model and threads it was measured at - the latest, and (M40) the
   * latest at each thread count. `current` gives it only for the runtime's model at `threads`.
   */
  function modelSpeed({ current = false, threads = null } = {}) {
    const saved = state.getSetting?.(modelSpeedKey, null);
    if (!saved || !(saved.promptPerSecond > 0) || !(saved.generatePerSecond > 0)) return null;
    if (!current) return saved;
    if (saved.model !== runtimeSettings().repo) return null;
    const wanted = threads ?? runnerCaps.modelThreads;
    const measured = saved.byThreads ?? (saved.threads ? { [String(saved.threads)]: saved } : {});
    // At these threads; else at the most threads below them (slower, so a call is never planned too
    // short); else at the fewest measured. The run's own first call measures it at these threads.
    const counts = Object.keys(measured).map(Number).filter((count) => Number.isInteger(count) && count > 0).sort((a, b) => a - b);
    const threadsMeasured = counts.includes(wanted) ? wanted : counts.filter((count) => count < wanted).at(-1) ?? counts[0];
    const entry = threadsMeasured ? measured[String(threadsMeasured)] : null;
    return entry && entry.promptPerSecond > 0 && entry.generatePerSecond > 0 ? { ...entry, model: saved.model, threads: threadsMeasured } : null;
  }

  /** This server's own measured speed for a library model, when the last runs were on it; null for a model it has not run lately. */
  function measuredSpeedOf(model) {
    const saved = modelSpeed();
    if (!saved || saved.model !== model.repo) return null;
    return { promptPerSecond: saved.promptPerSecond, generatePerSecond: saved.generatePerSecond, threads: saved.threads ?? null, measuredAt: saved.measuredAt ?? null };
  }

  /** Whether this runtime's model can see images, as it last said (M40.6); null when it has not, or it was another model. */
  function visionNow() {
    const saved = state.getSetting?.(visionKey, null);
    const runtime = runtimeSettings();
    return saved && saved.model === runtime.repo && saved.driver === runtime.driver ? saved : null;
  }

  /** A finished run's measurement, kept for the Usage tab and the next run's first call. */
  function noteModelSpeed(measured) {
    if (!measured || typeof measured !== "object") return null;
    const promptPerSecond = finite(measured.promptPerSecond, 100_000);
    const generatePerSecond = finite(measured.generatePerSecond, 10_000);
    if (!(promptPerSecond > 0) || !(generatePerSecond > 0)) return null;
    const previous = modelSpeed();
    const model = runtimeSettings().repo;
    const threads = Number.isInteger(measured.threads) && measured.threads > 0 && measured.threads <= 64 ? measured.threads : runnerCaps.modelThreads;
    const entry = { promptPerSecond: Math.round(promptPerSecond * 100) / 100, generatePerSecond: Math.round(generatePerSecond * 100) / 100, source: measured.source === "server" ? "server" : "runner", measuredAt: now().toISOString() };
    // Each thread count keeps its own, so the next run at eight threads plans with eight threads' speed.
    const earlier = previous?.model === model ? previous.byThreads ?? (previous.threads ? { [String(previous.threads)]: { promptPerSecond: previous.promptPerSecond, generatePerSecond: previous.generatePerSecond, source: previous.source, measuredAt: previous.measuredAt } } : {}) : {};
    const kept = { ...entry, model, threads, runs: (previous?.runs ?? 0) + 1, byThreads: { ...earlier, [String(threads)]: entry } };
    state.setSetting?.(modelSpeedKey, kept, { updatedBy: null });
    return kept;
  }

  const stale = (item) => Boolean(item.freshUntil && Date.parse(item.freshUntil) < now().getTime());

  /**
   * An agent's own notes that a run reading as `readRole` may see. A note carries the role of the
   * run that wrote it - the Server Keeper's owner runs read every account's jobs - so an operator's
   * question to the same agent is not answered from what only the owner may read. With `run`, a note
   * learned in someone else's question is left out below the owner, as an episode is, unless the
   * agent shares its notes: a shared one is read by everyone, held to its words.
   */
  function ownNotes(agentId, readRole, { limit, run = null }) {
    return store.listNotes(agentId, { limit }).filter((note) => roleAtLeast(readRole, note.readRole) && !(run && note.source?.localWords && cloudRuns.has(run.id)) && !(run && readRole !== "owner" && learnedForSomeoneElse(note, run)));
  }

  /** Whether a note its agent does not share was learned in the question of a person other than the one `run` answers. */
  function learnedForSomeoneElse(note, run) {
    const asker = note.shared ? null : learnedFor(note.source, state);
    return asker !== null && asker !== (run.requestedBy ?? null);
  }

  /** Whether an episode's run was asked by a person other than the one `run` answers. */
  function askedBySomeoneElse(episode, run) {
    const asker = episode.runId ? store.getRun(episode.runId)?.requestedBy ?? null : null;
    return asker !== null && asker !== (run.requestedBy ?? null);
  }

  /**
   * What an agent may remember in a run reading as `readRole`: its own facts, other agents' shared
   * facts learned by runs that read no more than this one may, its episodes, and pinned knowledge.
   * The facts are notes, read only while the notes switch, the agent's and the owner's, is on
   * (2026-10 sweep 2: memory search and recall read them regardless).
   */
  function memoryItems(agent, spec, readRole, run = null) {
    const items = [];
    const agents = new Map(store.listAgents().map((entry) => [entry.id, entry]));
    const sources = sourcesFor(spec, readRole, run);
    if (spec.memory?.enabled) {
      // `injectionHop`: a note kept by a run that had read something that looked like an instruction,
      // and how far from it, for this run (null for one that was not, or that someone whose word
      // holds for it trusted), and `injectionFrom`, the notes that flag came from; `held`: words
      // another account wrote, held to them (wordsHeld); `runId`: the run an episode came from,
      // looked up when one is used; `own`: this agent's own memory (rememberedFlag). The owner's
      // documents carry none of these: they are the owner's (sweep 3).
      if (sources.notes) {
        for (const note of ownNotes(agent.id, readRole, { limit: 200, run })) items.push({ ...noteItem(note, agent, readRole, { own: true, from: agent.name, readAs: run?.readAs ?? null, agents }), tier: note.pinned ? "pinned" : "fact", at: note.updatedAt, freshUntil: note.freshUntil, weight: note.pinned ? 1.3 : 1 });
        const toCloud = Boolean(run && runGoesToCloud(run, spec));
        for (const note of store.listSharedNotes({ exceptAgentId: agent.id })) {
          // An agent kept on the local model wrote it on the promise that nothing of its leaves (M48.3).
          if (toCloud && (note.source?.localWords || staysLocal(agents.get(note.agentId)))) continue;
          if (roleAtLeast(readRole, note.readRole)) items.push({ ...noteItem(note, agent, readRole, { own: false, from: agents.get(note.agentId)?.name ?? "another agent", readAs: run?.readAs ?? null, agents }), tier: note.pinned ? "pinned" : "fact", at: note.updatedAt, freshUntil: note.freshUntil, weight: 0.9 });
        }
      }
      // An episode a run reading less kept is its person's words to this one (sweep 5: an operator's
      // question to the owner's Server Keeper reached the owner's runs unflagged).
      for (const episode of store.listEpisodes(agent.id, { limit: 100 })) {
        // A past run someone asked holds their question and what was found for them: below the owner,
        // it is that person's alone (2026-12-03: Tech Support, asked by every viewer, recalled one
        // viewer's question and jobs into another's run, since the role alone matched).
        if (readRole !== "owner" && run && askedBySomeoneElse(episode, run)) continue;
        if (roleAtLeast(readRole, episode.readRole)) items.push({ key: `episode:${episode.id}`, tier: "episode", title: episodeTitle(episode.text), text: episode.text, from: agent.name, at: episode.createdAt, freshUntil: null, weight: 0.8, runId: episode.runId, own: true, held: learnedBelow(episode, readRole) });
      }
    }
    if (sources.documents) {
      // The owner's own uploads are the owner's words. A document a folder or a connector brings in
      // is whoever wrote it there - anyone who may post in that channel or edit that page - and it is
      // read again as it changes, pin and all: held to its words (sweep 4).
      for (const document of store.listDocuments({ enabled: true, pinned: true })) {
        const owners = ownersDocument(document);
        chunksOf(document).forEach((text, index) => items.push({ key: `doc:${document.id}#${index}`, tier: "pinned", title: document.title, text, from: owners ? "the owner" : `a document from ${document.source}`, at: document.createdAt, freshUntil: null, weight: 1.2, held: !owners }));
      }
    }
    return items;
  }

  /** Whether a document is the owner's own words: pasted or uploaded by them, not brought in by a folder or a connector. */
  const ownersDocument = (document) => ["upload", "pdf"].includes(document.source) && state.findOwnerById?.(document.createdBy)?.role === "owner";

  /** The memory items with their vectors, for one embedding model. */
  function withVectors(items, model) {
    // By the items' own keys: reading every vector of their kinds loaded every agent's, and every document's, for one search.
    const vectors = items.length ? store.vectorsFor(items.map((item) => item.key)) : new Map();
    return items.map((item) => {
      const stored = vectors.get(item.key);
      return stored && stored.model === model ? { ...item, vector: decodeVector(stored.vector) } : item;
    });
  }

  const embedModelName = () => { const runtime = runtimeSettings(); return runtime.driver === "unsloth" || runtime.driver === "llama-server" ? runtime.repo : runtime.driver; };

  function memoryLine(item) {
    // Its title and who it is from are someone's words too - a document's title, another account's
    // agent's name - made safe like its text (2026-10 sweep 4: they went in as they were).
    return `<memory kind="${item.tier}" from="${boxAttribute(item.from)}" written="${boxAttribute(String(item.at ?? "").slice(0, 10))}"${stale(item) ? " stale=\"true\"" : ""} trust="untrusted">\n${boxLine(redact(String(item.title ?? "")), 160)}: ${sanitizeUntrusted(item.text, { maxChars: 600, redact }).text}\n</memory>`;
  }

  // ---- findings (M44, ADR-012) ----

  /** An agent's two switches: its spec's, or - saved before M44 - its template's defaults. */
  const sharingFor = (agent, spec = agent?.spec) => sharingOf(spec, agent?.template ?? null);

  /** A finding as the Memory tab shows it. */
  const presentFinding = (finding, names) => ({
    id: finding.id, kind: finding.finding, title: finding.title, body: finding.body, from: names.get(finding.agentId) ?? finding.source?.agentName ?? "another agent", agentId: finding.agentId,
    updatedAt: finding.updatedAt, freshUntil: finding.freshUntil, stale: stale(finding), readRole: finding.readRole, runId: finding.source?.runId ?? null,
    unsure: Boolean(finding.source?.unsure), partial: Boolean(finding.source?.partial),
  });

  /**
   * What a run is shown from memory beside its task: its notes, what it recalls and the other
   * agents' findings, each as far as the room the context leaves allows (M66), with how many of
   * each were left out. Flags the run on what it reads, as it goes.
   */
  function selectMemory(run, agent, spec) {
    const latestNotes = spec.memory?.enabled && spec.knowledge?.notes !== false && knowledgeSettings().notes !== false ? ownNotes(agent.id, run.readRole, { limit: limits.notesInPrompt, run }) : [];
    // What it remembers is recalled by the request's words (the query's vector comes later, from
    // the runner, when the model searches memory itself).
    const query = [run.question, run.trigger?.title, spec.job].filter(Boolean).join(" ");
    // M66: its notes, what it recalls and the other agents' findings share the room the model's
    // context leaves them, in that order, each whole or not at all. The notes the owner pinned
    // first, always; then the ones that bear on the request, ranked as recall ranks; then the
    // latest. A learning run reads every note: it is there to replace the ones no longer true.
    const fits = roomFor(taskRoomChars(runtimeSettings().contextTokens));
    const noteText = new Map(latestNotes.map((note) => [note.id, wrapNote({ ...note, stale: stale(note), editedBy: note.source?.editedBy?.role ?? null }, { redact })]));
    // The request is what someone or something asked in its own words: a question, a hand-off's
    // task, an event's title. "Its schedule" and "A webhook" are BoxPilot's names for how the run
    // began, and the agent's job is the same at every run: ranked by those, the same old notes
    // came first every morning and the newest were the ones left out.
    const request = [run.question, run.kind === "event" ? run.trigger?.title : null].filter(Boolean).join(" ");
    const bearing = request
      ? hybridSearch(latestNotes.map((note) => ({ key: note.id, title: note.title, text: note.body })), { query: request, limit: latestNotes.length }).map((item) => item.key)
      : [];
    const preferred = [...new Set([...latestNotes.filter((note) => note.pinned).map((note) => note.id), ...bearing, ...latestNotes.map((note) => note.id)])];
    const shown = new Set(preferred.filter((id) => fits(noteText.get(id), { whatever: run.kind === "learn" })));
    // In the order they were first written, not last changed: one note edited does not move the
    // others, so the model server reuses what it read of them for the run before.
    const promptNotes = latestNotes.filter((note) => shown.has(note.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const notes = promptNotes.map((note) => noteText.get(note.id));
    // Its own note kept by a flagged run: flagged, by where the note came from and never by its own
    // words (sweep 3) - unless they are another account's, which are held to them (sweep 4), each
    // named, and news to the owner once (sweep 5: told of at every run, unnamed).
    const fromNotes = rememberedFlag(promptNotes.map((note) => noteItem(note, agent, run.readRole, { own: true, from: agent.name, readAs: run.readAs })));
    if (fromNotes.flagged) flagInjection(run.id, { hop: fromNotes.hop, from: fromNotes.items, detail: rememberedDetail(fromNotes.items) });
    // What it remembers that bears on this request, by words, as far as there is room. Recorded in
    // the trace as a memory read. Not the notes pasted above; a note left out for room may come
    // back here, as the line recall gives it, when it bears on the request.
    const noteKeys = new Set(promptNotes.map((note) => `note:${note.id}`));
    const remembered = spec.memory?.enabled ? hybridSearch(memoryItems(agent, spec, run.readRole, run).filter((item) => !noteKeys.has(item.key)), { query, limit: limits.memoryInPrompt }) : [];
    const recalled = remembered.filter((item) => fits(memoryLine(item)));
    // Words it trusts by where they came from - the owner's own documents, its own notes - that read
    // like an instruction (M45.7): not a mark on the run, which the owner's runbook would earn every
    // time (sweep 3), but nothing is carried out on them.
    if ([...recalled, ...promptNotes.map((note) => ({ title: note.title, text: note.body }))].some((item) => detectInjection(`${item.title ?? ""}\n${item.text ?? ""}`).suspected)) holdFromActing(run.id);
    if (recalled.length) {
      const carried = rememberedFlag(recalled);
      const step = store.addStep(run.id, { kind: "recall", name: "recall", input: { query: clip(query, 200) }, output: recalled.map((item) => `${item.tier}: ${item.title} (${item.from}, ${String(item.at ?? "").slice(0, 10)}${stale(item) ? ", may be out of date" : ""})`).join("\n"), flags: { read: recalled.length, ...(carried.flagged ? { injection: true } : {}) } });
      if (step) emit(run.id, "step", step);
      if (carried.items.length) flagInjection(run.id, { hop: carried.hop, from: carried.items, detail: rememberedDetail(carried.items) });
    }
    // What the other agents found that bears on it (M44): before it plans, so it need not look again.
    const usesFindings = sharingFor(agent, spec).useFindings;
    // Only the ones there is room for are offered: one left out is no step of the trace, no flag
    // on the run and nothing the answer can cite.
    const { findings, leftOut: findingsLeftOut } = offerFindings(run, spec, agent, { fits: (finding) => fits(finding.wrapped) });
    // A note left out and then recalled with no room for its line either is one thing left out, not two.
    const notesOut = new Set(latestNotes.filter((note) => !shown.has(note.id)).map((note) => `note:${note.id}`));
    const leftOut = { notes: notesOut.size, memories: remembered.filter((item) => !recalled.includes(item) && !notesOut.has(item.key)).length, findings: findingsLeftOut };
    return { notes, recalled, findings, leftOut, usesFindings, roomLeft: fits.left() };
  }

  /**
   * A follow-up begins from what its first run did (audit 2026-12-03 function 3.2): its answer
   * without that run's T numbers and, each whole while the room its notes left allows, what its
   * tools read, as tool output it can cite. The follow-up's answer is the one people see and the team
   * chat posts; without these it dropped the half the supervisor had answered itself, or read it all
   * again. After jobs it staged ran, what it read before is out of date by design and the follow-up
   * is told to read again, so only the answer goes. Carried reads are no read of now (acting.mjs,
   * readLive), and not calls of this run (callsSoFar).
   */
  function carryFirstRun(run, room) {
    const first = store.getRun(run.parentRunId);
    if (!first) return;
    const fits = roomFor(room);
    const answer = first.answer ? sanitizeUntrusted(`What you answered before this follow-up: ${withoutToolCitations(first.answer)}`, { maxChars: limits.toolOutputChars, redact }) : null;
    // The answer first in line for the room: it is what the follow-up builds on.
    const keepAnswer = Boolean(answer && fits(answer.text));
    const reads = run.trigger?.acted ? [] : store.listSteps(first.id).filter((entry) => entry.kind === "tool" && entry.state === "done" && entry.output && !["agents.handoff", "operations.run", "operations.plan"].includes(entry.name));
    for (const step of reads) {
      const cleaned = sanitizeUntrusted(`Read in your first run, before this follow-up.\n${step.output}`, { maxChars: limits.toolOutputChars, redact });
      if (!fits(cleaned.text)) continue;
      store.addStep(run.id, { kind: "tool", name: step.name, input: step.input, output: cleaned.text, flags: { carried: true, fromRunId: first.id, ...(step.flags?.injection || cleaned.flags.injection ? { injection: true } : {}) } });
    }
    if (keepAnswer) store.addStep(run.id, { kind: "tool", name: "agents.first_answer", input: { runId: first.id }, output: answer.text, flags: { carried: true, firstAnswer: true, fromRunId: first.id, ...(answer.flags.injection ? { injection: true } : {}) } });
    // What it carries came from that run: a flag it had goes with it.
    if (first.flags?.injection) flagInjection(run.id, { hop: runHop(first), from: flaggedBy(first), detail: "Its first run had read something that looked like an instruction, and it is given what that run read." });
  }

  /**
   * A follow-up's tool output before any it reads: a plan's steps so far (M45.6), or each
   * specialist's answer and what became of each job its supervisor staged, kept as steps of this run.
   * Returns them as the prompt has them and as the runner checks against them.
   */
  function foldHandoffs(run, { room = 0 } = {}) {
    // A supervisor's follow-up: what each specialist answered, as tool output it can cite, in the
    // order it handed them over - a hand-off a specialist's fresh finding answered (M44) as well as
    // one it ran for. A specialist's run that was flagged flags its answer, and so this run.
    // What a job reported is read like any tool's output, and flags the run by its words as one does.
    const outcome = (name, input, text, flags = {}) => {
      const cleaned = sanitizeUntrusted(text, { maxChars: limits.toolOutputChars, redact });
      store.addStep(run.id, { kind: "tool", name, input, output: cleaned.text, flags: { ...flags, ...(cleaned.flags.injection ? { injection: true } : {}) } });
      if (cleaned.flags.injection) flagInjection(run.id, { hop: 0 });
    };
    // A plan's run (M45.6): the plan so far, step by step, as tool output; nothing of the hand-offs or acts.
    const planRun = run.kind === "continue" && run.trigger?.plan?.id ? store.getPlan(run.trigger.plan.id) : null;
    if (planRun) {
      for (const entry of planOutputs(planRun)) outcome(entry.name, entry.input, entry.output);
    } else if (run.kind === "continue") {
      const children = store.listChildren(run.parentRunId).filter((entry) => entry.kind === "handoff");
      let tainted = false;
      let taintHop = null;
      // Only remembered items flagged every flagged specialist: those, so the owner hears of each once (sweep 4).
      let taintFrom = [];
      const answered = (child) => {
        const name = store.getAgent(child.agentId, { includeDeleted: true })?.name ?? "A specialist";
        // A specialist that handed work on answered in its own follow-up (2026-10 sweep 2).
        const final = followUpOf(child) ?? child;
        const text = final.answer ? `${name} was asked: ${child.question}\n${name} answered: ${final.answer}` : `${name} was asked: ${child.question}\nIt did not answer (${final.state}).`;
        const cleaned = sanitizeUntrusted(text, { maxChars: limits.toolOutputChars, redact });
        const flagged = Boolean(cleaned.flags.injection || child.flags?.injection || final.flags?.injection);
        tainted ||= flagged;
        taintHop = nearest(taintHop, cleaned.flags.injection ? 0 : null, runHop(child), runHop(final));
        for (const ran of [child, final].filter((entry) => entry.flags?.injection)) taintFrom = taintFrom && flaggedBy(ran) ? [...taintFrom, ...flaggedBy(ran)] : null;
        if (cleaned.flags.injection) taintFrom = null;
        store.addStep(run.id, { kind: "tool", name: "agents.handoff", input: { agent: name, runId: child.id }, output: cleaned.text, flags: flagged ? { injection: true } : {} });
      };
      const shown = new Set();
      for (const step of store.listSteps(run.parentRunId).filter((entry) => entry.kind === "handoff" && entry.state === "done")) {
        if (step.flags?.reused) {
          // A finding's words, read by the supervisor itself.
          if (step.flags.injection) { tainted = true; taintHop = 0; taintFrom = null; }
          store.addStep(run.id, { kind: "tool", name: "agents.handoff", input: step.input, output: step.output, flags: { reused: true, finding: step.flags.finding ?? null, ...(step.flags.injection ? { injection: true } : {}) } });
          continue;
        }
        const child = children.find((entry) => entry.id === step.flags?.childRunId);
        if (child && !shown.has(child.id)) { shown.add(child.id); answered(child); }
      }
      for (const child of children.filter((entry) => !shown.has(entry.id))) answered(child);
      if (tainted) flagInjection(run.id, { hop: taintHop, from: taintFrom?.length ? taintFrom : null, detail: "A specialist's answer it was given came from a run that read something that looked like an instruction." });
      // What became of each job it staged (M45.5): read as tool output, then checked with a read of its own.
      for (const act of store.actionSteps(run.parentRunId)) {
        const job = state.getJob?.(act.flags.jobId) ?? null;
        outcome("operations.run", { operationId: act.flags.operationId, jobId: act.flags.jobId }, jobOutcome(act, job), { jobId: act.flags.jobId, jobState: job?.state ?? null });
      }
      // After the specialists' answers and the jobs, which stay T1, T2 ...: what it is here to put together.
      carryFirstRun(run, room);
    }
    // The specialists' answers, T1, T2 ...: in the prompt, and to the runner, which numbers its tool
    // outputs after them, checks the answer against them and falls back on them (sweep 3: it had
    // none, so an answer citing T1 was "not sure", and one with no words of its own lost them).
    const handoffSteps = run.kind === "continue" ? store.listSteps(run.id).filter((step) => step.kind === "tool" && (step.flags?.carried || ["agents.handoff", "operations.run", "operations.plan"].includes(step.name))) : [];
    const handoffOutputs = handoffSteps.map((step, index) => wrapToolOutput({ index: index + 1, tool: step.name.replace(".", "_"), text: step.output ?? "", flags: step.flags }));
    const titleOf = (step) => (step.flags?.firstAnswer ? "Your first answer" : step.flags?.carried ? `What ${clip(String(step.name), 60)} read in your first run`
      : step.name === "operations.run" ? `What became of ${clip(String(step.input?.operationId ?? "a job"), 60)}`
      : step.name === "operations.plan" ? `Step ${step.input?.step ?? "?"} of the plan` : `${clip(String(step.input?.agent ?? "A specialist"), 60)}'s answer`);
    const handoffs = handoffSteps.map((step, index) => ({ id: `T${index + 1}`, title: titleOf(step), text: step.output ?? "" }));
    return { handoffSteps, handoffOutputs, handoffs };
  }

  /** The prompt a run was shown, kept as a step once per run, and what was left out for room said in words. */
  function recordPrompt(run, taskContent, { notes, recalled, findings, leftOut, handoffSteps, context, plannedBy = [] }) {
    // M46.8: what the run was shown beside its task - its notes, what it recalled, the other agents'
    // findings, a specialist's answers - kept as a step, once per run (a lapsed lease ends the run as
    // interrupted rather than claiming it again, so the count is a guard, not a path): the trace can show what the model saw, and the acting conversation's training record
    // is the prompt itself rather than one rebuilt without them. With how many of each were left
    // out for room (M66), so the trace can say that too.
    if (!store.countSteps(run.id, "prompt")) {
      const truncated = taskContent.length > limits.promptChars;
      store.addStep(run.id, { kind: "prompt", name: "task", output: redact(truncated ? `${taskContent.slice(0, limits.promptChars - 1)}…` : taskContent), flags: { notes: notes.length, memories: recalled.length, findings: findings.length, notesLeftOut: leftOut.notes, memoriesLeftOut: leftOut.memories, findingsLeftOut: leftOut.findings, handoffs: handoffSteps.length, thread: Boolean(context), ...(truncated ? { truncated: true } : {}) } });
      // Said in words too, as a line of the trace of its own: the step above is the prompt as the
      // model read it, which the training record is made from, so nothing is added to its text.
      const left = leftOutWords(leftOut);
      if (left) { const step = store.addStep(run.id, { kind: "system", name: "prompt", flags: { detail: left } }); if (step) emit(run.id, "step", step); }
      if (plannedBy.length) { const step = store.addStep(run.id, { kind: "system", name: "plan", flags: { detail: `Planned by its steps, which name ${listWords(plannedBy)}: no planning call.` } }); if (step) emit(run.id, "step", step); }
    }
  }

  function claimPayload(run, lease, { cpu: cpuInfo = null } = {}) {
    if (run.kind === "index") return indexPayload(run, lease, { cpu: cpuInfo });
    if (run.kind === "describe") return describePayload(run, lease, { cpu: cpuInfo });
    const agent = store.getAgent(run.agentId, { includeDeleted: true });
    const version = store.getVersion(run.agentId, run.version) ?? { spec: agent.spec };
    const spec = version.spec;
    // Which model runs it, decided first (M45.3): a run that may reach Claude is offered and recalls less.
    const { runtime, router } = claimedModel(spec, run, cpuInfo);
    const offered = offeredTools(run, spec, agent);
    // The specialists it is told of, when it may hand work on. Another account's words about one
    // that read like an instruction are read here, by this run itself (sweep 3).
    const specialists = offered.some((tool) => tool.id === "agents.handoff") ? specialistsForRun(spec, agent, run.readRole) : [];
    if (specialists.some((entry) => !entry.trusted && detectInjection(`${entry.name}\n${entry.job}`).suspected)) {
      flagInjection(run.id, { hop: 0, detail: "A specialist's name or job, written by another account, reads like an instruction." });
    }
    // A specialist's task came from its supervisor's run: one that had read something looking like
    // an instruction by the time it ended taints the task it handed over (2026-10 sweep 2).
    const supervisor = run.kind === "handoff" && run.parentRunId ? store.getRun(run.parentRunId) : null;
    if (supervisor?.flags?.injection) flagInjection(run.id, { hop: runHop(supervisor), from: flaggedBy(supervisor), detail: "The agent that handed it this task had read something that looked like an instruction, so this run is treated as if it had read it too." });
    const { notes, recalled, findings, leftOut, usesFindings, roomLeft } = selectMemory(run, agent, spec);
    // The conversation with this person, when the agent keeps one.
    const thread = spec.memory?.threads && run.requestedBy && ["ask", "manual"].includes(run.kind) ? store.getThread(agent.id, run.requestedBy) : null;
    // Not flagged by its words (sweep 3): an answer in it came from a run that was not flagged (a
    // flagged run's answer is not kept), the person's own words are theirs, and its box holds.
    const turns = router ? thread?.turns.map((turn) => (turn.localWords ? { ...turn, text: localAnswerTurn } : turn)) : thread?.turns;
    const context = thread ? foldThread({ summary: thread.summary, turns }, { keep: spec.memory.turns ?? 6 }) : null;
    const repeats = !router && !staysLocal({ spec }) ? context?.turns.find((turn) => turn.localWords)?.localWords : null;
    if (repeats) store.mergeRunFlags(run.id, { localWords: repeats });
    const { handoffSteps, handoffOutputs, handoffs } = foldHandoffs(run, { room: roomLeft });
    const budget = budgetOf({ ...agent, spec });
    const deadlineAt = new Date(Date.parse(run.startedAt) + spec.budget.runSeconds * 1000).toISOString();
    // An evaluation plans too (M40): it measures what a person asking gets, and the plan is where
    // a tool is chosen. A supervisor's follow-up does not: it writes up what it was handed. Nor does a
    // run no person asked for whose agent's steps name the tools it reads (M66.2): the planning call
    // restated those steps, some 25 s of the owner's processor on every scheduled run.
    const named = toolsNamedIn(spec.prompt?.steps ?? []).filter((id) => offered.some((tool) => tool.id === id));
    const plannedBy = unaskedKinds.includes(run.kind) && named.some((id) => !toolById(id)?.always) ? named : [];
    const understand = run.kind !== "continue" && !plannedBy.length;
    const candidates = understand ? exampleCandidates(agent, run, offered) : [];
    const taskContent = [taskMessage({ kind: run.kind, question: run.question, trigger: run.trigger, notes, memories: recalled.map(memoryLine), findings: findings.map((finding) => finding.wrapped), thread: context, openCards: openCardsFor(run, spec), dismissedCards: dismissedCardsFor(run, spec), now: now() }), ...handoffOutputs].join("\n\n");
    recordPrompt(run, taskContent, { notes, recalled, findings, leftOut, handoffSteps, context, plannedBy });
    return {
      run: { id: run.id, kind: run.kind, question: run.question, trigger: run.trigger, readRole: run.readRole, startedAt: run.startedAt, deadlineAt },
      lease,
      // Its purpose, job and steps are what the planner reads (intent.mjs), before the long prompt.
      agent: { id: agent.id, name: spec.name, version: run.version, outputs: spec.outputs, purpose: spec.purpose ?? "", job: spec.job ?? "", steps: spec.prompt?.steps ?? [], useFindings: usesFindings },
      messages: [
        { role: "system", content: systemMessage(spec, { specialists, chat: chat.promptConnection(), useFindings: usesFindings, offered: offered.map((tool) => tool.id) }) },
        { role: "user", content: taskContent },
      ],
      // The findings it was offered, F1, F2 ...: what the runner's check holds a claim citing one to.
      findings: findings.map(({ id, title, text }) => ({ id, title, text })),
      // M47.3: whether the runner may ask for more findings by meaning once it has embedded the request.
      findingsByMeaning: usesFindings && findingReaderKinds.includes(run.kind) && findings.length < limits.findingsInPrompt && !leftOut.findings,
      // A follow-up's specialists' answers, T1, T2 ...: tool output already, before any it reads (sweep 3).
      handoffs,
      // M66.2: the tools a call that acts carries are fixed per agent and run kind: these first, and
      // the cheap reads after them unless its steps planned the run.
      toolsNamed: named, plannedBySteps: plannedBy.length > 0,
      tools: offered.map((tool) => ({ id: tool.id, ...toModelTool(["operations.run", "operations.plan"].includes(tool.id) ? actTool(tool, spec) : tool.id === "plan.propose" ? proposeTool(tool, spec) : tool) })),
      // Intent, then plan, then act: the runner asks for the structured understanding first, shown a
      // few of the agent's examples (M46), which it picks from these where the model is.
      // M48.2: the planner's own request - the question or the trigger, the findings' titles, the conversation in a line - in place of the whole task message.
      understand: understand ? { tools: offered.map((tool) => ({ fn: tool.fn, title: tool.title, ...(tool.use ? { use: tool.use } : {}) })), task: plannerTaskMessage({ kind: run.kind, question: run.question, trigger: run.trigger, findings, thread: context, now: now() }), ...(candidates.length ? { examples: { candidates, limit: limits.examplesInPrompt } } : {}) } : null,
      output: outputFor(spec, run),
      runtime,
      // M45.4: both models, when the run may change from one to the other.
      ...(router ? { router } : {}),
      limits: {
        steps: spec.budget.stepsPerRun,
        tokens: spec.budget.tokensPerRun,
        runSeconds: spec.budget.runSeconds,
        // A person's evaluation is given the agent's whole day, within what every agent together has
        // left: none left is none (2026-10 sweep), not the agent's whole day. The nightly one only
        // what is left above the half of the day kept for people (2026-10 sweep 2).
        remainingModelMs: run.kind === "eval" && !run.requestedBy ? nightlyModelMs({ ...agent, spec })
          : run.kind === "eval" ? Math.min(spec.budget.modelSecondsPerDay * 1000, moduleBudget().modelMsLeft) : budget.modelMsLeft,
        toolCallsPerStep: limits.toolCallsPerStep,
        maxToolCalls: Math.min(limits.maxToolCallsPerRun, spec.budget.stepsPerRun * limits.toolCallsPerStep),
        heartbeatMs: limits.heartbeatMs,
      },
    };
  }

  /**
   * A claimed run's processors (M40): the number it should have, set on the runner's unit, and the
   * model's threads for what was set. A raise that could not be set leaves the run the background
   * number's threads, and the trace says so.
   */
  async function cpuForRun(run) {
    const wanted = coresFor(run);
    const { background } = coresNow();
    const spec = ["index", "describe"].includes(run.kind) ? null : store.getVersion(run.agentId, run.version)?.spec;
    const runSeconds = spec?.budget?.runSeconds ?? budgetCeilings.runSeconds.default;
    const applied = await applyCpu(wanted, { resetAfterSeconds: runSeconds + limits.runGraceMs / 1000 + 60 });
    const processorsForRun = applied ? wanted : background;
    const threads = threadsFor(processorsForRun, physical);
    const waiting = wanted > background;
    const words = applied
      ? `The runner took this run, with ${processorsForRun} processors and ${threads} model threads${waiting ? " while you wait" : ""}.`
      : waiting ? `The runner took this run. It could not be given ${wanted} processors (${cpu.error?.message ?? "BoxPilot's admin service did not answer"}), so it runs with ${background}.` : "The runner took this run.";
    return { processors: processorsForRun, wanted, threads, waiting: waiting && applied, applied, words };
  }

  /**
   * The runner's long poll: the next run, or null after `waitMs` with nothing to do. Nothing is
   * handed out while Agents are off or paused, while another run holds a live lease, or to a runner
   * that has hung up (`signal`): a run claimed for it would never reach it, and be marked
   * interrupted a minute later.
   */
  async function runnerNext(runnerId, { usage = null, hostBusy = false, waitMs = limits.pollWaitMs, signal = null } = {}) {
    noteRunner(runnerId, usage, hostBusy);
    const deadline = now().getTime() + Math.min(Math.max(Number(waitMs) || 0, 0), limits.pollWaitMs);
    while (true) {
      expireLeases();
      const settings = moduleSettings();
      if (settings.enabled && !modulePaused(settings) && !signal?.aborted) {
        const ended = [];
        const claimed = store.claimNext({ runnerId, leaseMs: limits.leaseMs, choose: (queued) => chooseRun(queued, { hostBusy, ended }) });
        for (const run of ended) runEnded(run);
        if (claimed) {
          // Its processors first (M40): raised while a person waits, the background number otherwise.
          const cpuInfo = await cpuForRun(claimed.run);
          // Cancelled or killed while they were set: it is not handed out, or its trace went from
          // cancelled back to running and, after the kill switch, the model started (2026-10 sweep
          // 2). The runner polls again, and is told with this answer whether to stop its model.
          if (store.getRun(claimed.run.id)?.state !== "running") { void settleCpu().catch(loopLog("agents.cpu")); return null; }
          // It hung up while they were set: the run goes back in the queue, as it was, for its next poll.
          if (signal?.aborted) { store.releaseRun(claimed.run.id); return null; }
          store.addStep(claimed.run.id, { kind: "system", name: "claimed", output: "The runner took this run.", flags: { detail: cpuInfo.words } });
          emit(claimed.run.id, "state", { state: "running" });
          return claimPayload(claimed.run, claimed.lease, { cpu: cpuInfo });
        }
      }
      const left = deadline - now().getTime();
      if (left <= 0 || signal?.aborted) return null;
      await /** @type {Promise<void>} */ (new Promise((resolve) => {
        const timer = setTimeout(done, Math.min(left, 5_000));
        timer.unref?.();
        function done() { clearTimeout(timer); waiters.delete(done); signal?.removeEventListener?.("abort", done); resolve(); }
        waiters.add(done);
        signal?.addEventListener?.("abort", done, { once: true });
      }));
    }
  }

  function runnerHello(runnerId, { version = null, usage = null } = {}) {
    noteRunner(runnerId, usage);
    runner.version = typeof version === "string" ? version.slice(0, 40) : null;
    // A run another runner held is one this runner will never finish: say so, and never retry it.
    let interrupted = 0;
    for (const run of store.activeRuns().filter((entry) => entry.state === "running" && entry.runnerId !== runnerId)) {
      const ended = store.finishRun(run.id, { state: "interrupted", reason: "The agents runner restarted while this run was going. It was not tried again." });
      if (ended) { interrupted += 1; runEnded(ended); }
    }
    return { interrupted, pollWaitMs: limits.pollWaitMs, heartbeatMs: limits.heartbeatMs };
  }

  /** Runs whose runner stopped answering, or that ran past their own deadline. */
  function expireLeases() {
    const at = now().getTime();
    for (const run of store.activeRuns().filter((entry) => entry.state === "running")) {
      const spec = store.getVersion(run.agentId, run.version)?.spec;
      const deadline = Date.parse(run.startedAt) + (spec?.budget?.runSeconds ?? budgetCeilings.runSeconds.default) * 1000 + limits.runGraceMs;
      if (at > deadline) {
        runEnded(store.finishRun(run.id, { state: "timeout", reason: "It ran past its time limit and was stopped." }));
      } else if (run.leaseExpiresAt && Date.parse(run.leaseExpiresAt) < at) {
        runEnded(store.finishRun(run.id, { state: "interrupted", reason: "The agents runner stopped answering during this run. It was not tried again." }));
      }
    }
  }

  // ---- tools ----

  async function runnerTool(runId, lease, name, rawInput, extras = {}) {
    const run = heldRun(runId, lease);
    const spec = store.getVersion(run.agentId, run.version)?.spec;
    const tool = toolById(String(name ?? ""));
    const toolCount = callsSoFar(run.id);
    const started = now();
    const given = outputsSoFar(run.id);
    // `words`: whether what came back is held to its words - not what it remembers (its notes, the
    // owner's documents), which carries a flag by where it came from (`flags.injection`, `hop`) (sweep 3).
    // `from`: the remembered items that alone brought the flag ({ key, title, from }), named in the trace (sweep 4).
    const answer = (stepKind, { state: stepState = "done", text, input = null, flags = {}, title = tool?.title ?? String(name), words = true, hop = null, from = null }) => {
      const cleaned = sanitizeUntrusted(text, { maxChars: limits.toolOutputChars, redact });
      const byWords = words && cleaned.flags.injection;
      // Remembered words (its notes, the owner's documents) that read like an instruction: no mark, no acting (M45.7).
      if (!words && cleaned.flags.injection) holdFromActing(run.id);
      const allFlags = { ...flags, ...(byWords ? { injection: true, matches: cleaned.flags.matches } : {}), ...(cleaned.flags.truncated ? { truncated: true } : {}) };
      const step = store.addStep(run.id, { kind: stepKind, name: tool?.id ?? clip(String(name), 80), state: stepState, input, output: cleaned.text, flags: allFlags, startedAt: started.toISOString(), durationMs: now().getTime() - started.getTime() });
      // What it read looked like an instruction (it read that itself), or came from a run that read such a thing.
      if (allFlags.injection) flagInjection(run.id, byWords || !from?.length ? { hop: byWords ? 0 : hop } : { hop, from, detail: rememberedDetail(from) });
      if (step) emit(run.id, "step", step);
      const index = stepState === "done" ? given + 1 : null;
      const content = stepState === "done"
        ? wrapToolOutput({ index, tool: tool?.fn ?? String(name), text: cleaned.text, flags: allFlags })
        : `<tool_output tool="${tool?.fn ?? "unknown"}" trust="untrusted">\nThe tool did not run: ${cleaned.text}\n</tool_output>`;
      return { ok: stepState === "done", index, title, content, flags: allFlags };
    };
    if (!tool) return answer("tool", { state: "refused", text: `There is no tool called ${clip(String(name), 60)}.`, flags: { refused: true } });
    if (!toolAllowed(tool, spec?.tools?.[tool.id], { kind: run.kind, readRole: run.readRole })) {
      const why = !roleAtLeast(run.readRole, tool.role) ? `it needs an ${tool.role}, and this run reads as a ${run.readRole}` : spec?.tools?.[tool.id] === "ask" ? "it is only used when a person asks" : "it is off for this agent";
      return answer("tool", { state: "refused", text: `${tool.title} was refused: ${why}.`, flags: { refused: true } });
    }
    if (toolCount >= Math.min(limits.maxToolCallsPerRun, (spec?.budget?.stepsPerRun ?? budgetCeilings.stepsPerRun.default) * limits.toolCallsPerStep)) return answer("tool", { state: "refused", text: "This run has used all its tool calls. Answer with what you have.", flags: { refused: true, limit: true } });
    const { value, problem } = readToolInput(tool, rawInput);
    if (problem) return answer("tool", { state: "refused", text: problem, input: { raw: redact(clip(typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput ?? {}), 400)) }, flags: { refused: true } });
    // `sources`: the owner's knowledge switches for every agent, which the tools hold the agent's own to.
    // `vector`: the request's embedding where the runner made one (memory.search and help.where), and the model it is under.
    const context = { readRole: run.readRole, readAs: run.readAs, spec, run, sources: keepsDocumentsHome(spec, run) ? { ...knowledgeSettings(), documents: false } : knowledgeSettings(), vector: readVector(extras.vector), embedModel: embedModelName() };
    if (tool.id === "web.search" && !(moduleSettings().webSearch?.enabled && moduleSettings().webSearch?.endpoint)) return answer("tool", { state: "refused", text: "Web search is off on this server.", flags: { refused: true } });
    try {
      if (tool.id === "memory.search") {
        const found = searchMemory(run, spec, value, extras.vector);
        return answer("memory", { text: found.text, input: { query: value.query, tier: value.tier ?? "any", byMeaning: Boolean(readVector(extras.vector)) }, words: false, flags: found.flagged ? { injection: true } : {}, hop: found.hop, from: found.items });
      }
      if (tool.id === "agents.handoff") return handoffFor(run, spec, value, answer);
      if (tool.id === "notes.read") {
        const read = readNotes(run, spec, value);
        return answer("tool", { text: read.text, input: value, words: false, flags: read.flagged ? { injection: true } : {}, hop: read.hop, from: read.items });
      }
      if (tool.id === "notes.write") return writeNoteFor(run, spec, value, answer);
      if (tool.id === "plan.propose") return await proposeFor(run, spec, value, answer);
      if (tool.id === "operations.run") return await actFor(run, spec, value, answer);
      if (tool.id === "operations.plan") return await planFor(run, spec, value, answer);
      if (tool.id === "notify.owner") return await notifyFor(run, spec, value, answer);
      const result = await Promise.race([
        tools.run(tool.id, value, context),
        new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new ToolError(`${tool.title} did not answer within ${Math.round(limits.toolTimeoutMs / 1000)} seconds`)), limits.toolTimeoutMs); timer.unref?.(); }),
      ]);
      // A tool answers in text. An object reached the model as "[object Object]" and the run went on (audit 2026-12-23).
      if (typeof result !== "string") throw new ToolError("it gave nothing that can be read as text");
      return answer("tool", { text: result, input: value });
    } catch (error) {
      return answer("tool", { state: "failed", text: `${tool.title} failed: ${error?.expose || error instanceof ToolError ? error.message : "it could not be read"}`, input: value, flags: { failed: true } });
    }
  }

  /**
   * notes.read: { text, flagged, hop } - the flag the notes it read (its own) bring the run: by
   * where they came from, or by their words when another account wrote them (rememberedFlag).
   */
  /** @returns {{ text: string, flagged: boolean, hop: any, items?: object[] }} */
  function readNotes(run, spec, { query = null }) {
    if (!spec.memory?.enabled) return { text: "This agent keeps no notes.", flagged: false, hop: null };
    if (!sourcesFor(spec, run.readRole).notes) return { text: "Notes are switched off as knowledge for this agent.", flagged: false, hop: null };
    const words = query ? new Set(query.toLowerCase().split(/\W+/).filter((word) => word.length > 2)) : null;
    const notes = ownNotes(run.agentId, run.readRole, { limit: 50, run }).filter((note) => !words || [...words].some((word) => `${note.title} ${note.body}`.toLowerCase().includes(word))).slice(0, 10);
    if (!notes.length) return { text: query ? `No notes about "${clip(query, 60)}".` : "No notes yet.", flagged: false, hop: null };
    const text = notes.map((note) => {
      const stale = note.freshUntil && Date.parse(note.freshUntil) < now().getTime();
      return `## ${note.title}${stale ? " (may be out of date)" : ""}\nWritten ${note.updatedAt.slice(0, 10)}${note.source?.tools?.length ? ` from ${note.source.tools.join(", ")}` : ""}.\n${note.body}`;
    }).join("\n\n");
    const agent = store.getAgent(run.agentId, { includeDeleted: true });
    return { text, ...rememberedFlag(notes.map((note) => noteItem(note, agent, run.readRole, { own: true, from: agent?.name, readAs: run.readAs }))) };
  }

  /**
   * Memory search: hybrid retrieval over what this agent may remember. `vector` is the query's
   * embedding, made by the runner with the model server's /v1/embeddings; without it (or with no
   * stored vectors from the same model) the search is by words alone. { text, flagged, hop }: the
   * flag what it found brings the run, by where it came from (rememberedFlag).
   *
   * @returns {{ text: string, flagged: boolean, hop: any, items?: object[] }}
   */
  function searchMemory(run, spec, { query, tier = "any", limit = 5 }, vector) {
    const agent = store.getAgent(run.agentId, { includeDeleted: true });
    let items = memoryItems(agent, spec, run.readRole, run);
    if (tier !== "any") items = items.filter((item) => item.tier === tier);
    if (!items.length) return { text: "Nothing is remembered yet.", flagged: false, hop: null };
    const queryVector = readVector(vector);
    const found = hybridSearch(queryVector ? withVectors(items, embedModelName()) : items, { query, queryVector, limit });
    if (!found.length) return { text: `Nothing remembered about "${clip(query, 80)}".`, flagged: false, hop: null };
    const text = found.map((item) => `## ${item.title} (${memoryTiers[item.tier]?.toLowerCase() ?? item.tier}; from ${item.from}; ${String(item.at ?? "").slice(0, 10)}${stale(item) ? "; may be out of date" : ""}; matched by ${item.via.join(" and ")})\n${item.text}`).join("\n\n");
    return { text, ...rememberedFlag(found) };
  }

  /**
   * Why a specialist may not take work from this run, or null: its maker's account is gone (there
   * is nobody whose run it is), or reads less than this run does (2026-10 sweeps 2 and 3). Sweep 2
   * ran it as its maker instead, but the task the owner's run wrote still became its question, its
   * notes and its finding's title, all where that operator reads them: work is never handed down.
   */
  function handoffRefusal(run, target) {
    const maker = makerOf(target);
    if (!maker) return `${target.name}'s maker no longer has an account here, so it does not take work from other agents`;
    if (!roleAtLeast(maker.role, run.readRole)) return `${target.name} was made by ${maker.role === "operator" ? "an operator" : "a viewer"}, and this run reads what only ${run.readRole === "owner" ? "the owner" : "an operator"} may, so it hands it nothing`;
    // Whom it answers, as its maker or the owner set it (sweep 4: an operator's supervisor handed work
    // to an agent the owner kept to themselves, spent its runs and showed the operator its answer).
    const audience = target.spec?.audience ?? [];
    if (!audience.includes(run.readRole)) return `${target.name} takes work only for ${audience.length ? audience.map((role) => (role === "owner" ? "the owner" : `${role}s`)).join(" and ") : "nobody"}, and this run is for ${run.readRole === "owner" ? "the owner" : run.readRole === "operator" ? "an operator" : "a viewer"}`;
    return null;
  }

  /**
   * A supervisor hands a subtask to a specialist: the specialist's run is queued as the same person,
   * one level deeper under this run - only to a specialist whose maker may read what this run reads
   * - and its answer comes back in the supervisor's follow-up run.
   */
  function handoffFor(run, spec, { agent: name, task }, answer) {
    const agent = store.getAgent(run.agentId, { includeDeleted: true });
    // The name is looked for among the specialists this run may hand to - not paused, its own to
    // hand to, made by someone who reads as much, for this run's reader - and only there are two of
    // one name refused (sweep 3); every agent is looked through only to say why one is not among
    // them. Sweep 4: an operator's agent, or a paused copy, of the same name blocked the owner's
    // supervisor from the one it meant.
    const delegates = spec.orchestration?.delegates;
    const reachable = store.listAgents().filter((entry) => entry.id !== agent.id && !agentPaused(entry) && (delegates === "*" || (Array.isArray(delegates) && delegates.includes(entry.id))) && !handoffRefusal(run, entry));
    const named = agentsNamed(reachable, name);
    if (named.length > 1) return answer("handoff", { state: "refused", text: `More than one agent is called ${clip(name, 60)}, so none was handed it. Ask the owner to give them different names.`, input: { agent: clip(name, 60) }, flags: { refused: true } });
    const target = named[0] ?? agentsNamed(store.listAgents(), name)[0] ?? null;
    const handed = store.listChildren(run.id).filter((entry) => entry.kind === "handoff").length;
    const check = checkHandoff({ agent, spec, run, target, chain: chainOf(run, (id) => store.getRun(id)), handedSoFar: handed });
    if (check.problem) return answer("handoff", { state: "refused", text: `${check.problem}.`, input: { agent: clip(name, 60) }, flags: { refused: true } });
    const refusal = handoffRefusal(run, target);
    if (refusal) return answer("handoff", { state: "refused", text: `${refusal}.`, input: { agent: target.name }, flags: { refused: true } });
    if (!named.length) return answer("handoff", { state: "refused", text: `${target.name} cannot take work from this run.`, input: { agent: target.name }, flags: { refused: true } });
    const sanitizedTask = sanitizeUntrusted(task, { maxChars: 1_000, redact });
    const cleanTask = sanitizedTask.text;
    // M44: a specialist that already found this, recently, is not run again: its finding is its
    // answer, here and now, unless the person asked for a fresh check.
    const finding = findingForHandoff(run, spec, agent, target, cleanTask);
    if (finding) {
      const age = findingAge(finding);
      audit("agents.handoff.reused", { actorId: run.requestedBy, subjectId: run.id, details: { from: agent.id, to: target.id, finding: finding.id, findingAt: finding.updatedAt } });
      // Held to the task's words and the finding's, as offered findings are (sweep 3).
      const flagged = sanitizedTask.flags.injection || findingReadsLikeInstruction(finding, run);
      return answer("handoff", {
        text: `${target.name} was asked: ${cleanTask}\nIt was not run again: its finding from ${age} answers this.\n${finding.source?.kind === "routine" ? `${target.name}'s last routine run` : target.name} found:\n${finding.body}`,
        input: { agent: target.name, task: cleanTask, finding: finding.id, findingAt: finding.updatedAt },
        flags: { reused: true, finding: finding.id, from: target.id, age, ...(flagged ? { injection: true } : {}) }, words: false, hop: 0,
      });
    }
    const targetBudget = budgetOf(target);
    if (targetBudget.refusal) return answer("handoff", { state: "refused", text: `${target.name} cannot run again today: ${targetBudget.refusal.toLowerCase()}.`, input: { agent: target.name }, flags: { refused: true } });
    // The person's own question goes with the task, as data (audit 2026-12-03 function 3.2): "since
    // Tuesday" was in what they asked and not in the task the supervisor wrote, so the specialist
    // never saw it. Only a person's question: a schedule's or an event's run has none of its own.
    const root = run.rootRunId ? store.getRun(run.rootRunId) : run;
    const asked = ["ask", "manual"].includes(root?.kind) && root.question ? sanitizeUntrusted(root.question, { maxChars: 1_000, redact }) : null;
    const askedText = asked && asked.text.trim() !== cleanTask.trim() ? asked.text : null;
    const child = store.enqueueFollowUp(run, {
      agentId: target.id, version: target.version, kind: "handoff", question: cleanTask, trigger: { title: `Handed over by ${agent.name}`, ...(askedText ? { asked: askedText } : {}) }, depth: check.depth,
    });
    // The task carries the flag: its words read like an instruction, or the run that wrote it had read
    // something that did (2026-10 sweep 2). What the supervisor reads after this is checked at claim.
    const handing = store.getRun(run.id);
    if (sanitizedTask.flags.injection) flagInjection(child.id, { hop: 0, detail: "The task it was handed reads like an instruction." });
    else if (askedText && asked.flags.injection) flagInjection(child.id, { hop: 0, detail: "The question it was handed with its task reads like an instruction." });
    else if (handing?.flags?.injection) flagInjection(child.id, { hop: runHop(handing), from: flaggedBy(handing), detail: "The agent that handed it this task had read something that looked like an instruction, so this run is treated as if it had read it too." });
    audit("agents.handoff",{ actorId: run.requestedBy, subjectId: child.id, details: { from: agent.id, to: target.id, parentRunId: run.id, depth: check.depth } });
    wake();
    return answer("handoff", { text: `Handed to ${target.name}. It runs after this run, and its answer comes back to you in a follow-up; finish this run with what you have.`, input: { agent: target.name, task: cleanTask }, flags: { childRunId: child.id } });
  }

  function writeNoteFor(run, spec, { title, body, freshDays }, answer) {
    if (!spec.memory?.enabled || !spec.outputs?.notes) return answer("note", { state: "refused", text: "This agent keeps no notes.", flags: { refused: true } });
    // An evaluation question checks what the agent knows; what it writes would replace a real note
    // (2026-12-03: a nightly question rewrote the Documentation Writer's shared page).
    if (run.kind === "eval") return answer("note", { state: "refused", text: "Not kept: this run is an evaluation question. Answer it.", flags: { refused: true } });
    // Only kept notes count: a refused write (a bad title, a page another role owns) used to spend the cap.
    if (store.countSteps(run.id, "note", "done") >= limits.noteWritesPerRun) return answer("note", { state: "refused", text: `A run writes at most ${limits.noteWritesPerRun} notes.`, flags: { refused: true } });
    const cleanTitle = sanitizeUntrusted(title, { maxChars: 120, redact }).text.replace(/\n/g, " ");
    // [T2] names this run's second tool output: to the run or person reading the note later it is
    // nothing, or worse, their own T2 (Stage 3 A3.1). The note's source keeps which tools it came from.
    const cleanBody = sanitizeUntrusted(withoutToolCitations(body), { maxChars: 2_000, redact });
    const toolsUsed = [...new Set(store.listSteps(run.id).filter((step) => step.kind === "tool" && step.state === "done").map((step) => step.name))];
    const days = freshDays ?? spec.memory.freshDays;
    // Flagged when this run is - at its hop, or without one at how far what flagged it was (runReach)
    // - never by the note's own words (sweep 4: sweep 3 kept the notes of a run flagged only by its
    // memory clean, and the words it copied from a flagged note came back clean once that note was
    // gone). A flagged note it rewrites stays flagged: rewriting is not the owner trusting it. A run
    // flagged only by remembered notes says which notes its flag came from (`injectionFrom`), so its
    // new notes are not news to the owner told of those (sweep 5: a new note each run, an alert each run).
    const earlier = store.listNotes(run.agentId, { limit: 200 }).find((note) => note.title.toLowerCase() === cleanTitle.toLowerCase() && note.readRole === run.readRole);
    // The weekly rewrite used to replace a page the owner had corrected (audit 2026-12-03 U1.3).
    const editor = earlier?.source?.editedBy?.role;
    if (editor) return answer("note", { state: "refused", text: `Not kept: the ${editor} edited "${earlier.title}" and it stays as they wrote it. Put anything new under another title.`, flags: { refused: true } });
    // Learned for someone who reads less than the owner: their words, held to them in a run that reads more (sweep 5).
    const wordsBy = run.requestedBy && run.readRole !== "owner" ? { wordsBy: { id: run.requestedBy, role: run.readRole } } : {};
    // A page everyone reads on Docs is not rewritten at one person's request (audit 2026-12-23).
    if (spec.memory.forEveryone && learnedFor(wordsBy, state) !== null && earlier && learnedFor(earlier.source, state) === null) return answer("note", { state: "refused", text: `Not kept: "${earlier.title}" is a page everyone reads, and a question does not rewrite it. Put anything new under another title.`, flags: { refused: true } });
    const writing = store.getRun(run.id);
    const flagged = Boolean(writing?.flags?.injection);
    const earlierHop = noteHopFor(earlier?.source, run.readRole);
    const hop = nearest(flagged ? runReach(writing) : null, earlierHop);
    const carried = flaggedBy(writing);
    // A run that read such text itself makes its note news of its own; else where its flag came from, and the earlier note's.
    const origins = hop === null || (flagged && !carried) ? [] : [...new Set([...(carried ?? []).flatMap(originsOf), ...(earlierHop !== null ? earlier.source?.injectionFrom ?? [] : [])])].slice(0, 12);
    const note = store.writeNote(run.agentId, {
      title: cleanTitle, body: cleanBody.text,
      source: { runId: run.id, by: "agent", tools: toolsUsed, injection: hop !== null, ...(hop === null ? {} : { injectionHop: hop }), ...(origins.length ? { injectionFrom: origins } : {}), ...(writing?.flags?.localWords ? { localWords: writing.flags.localWords } : {}), ...wordsBy },
      freshUntil: new Date(now().getTime() + days * 86_400_000).toISOString(), maxNotes: spec.memory.maxNotes, readRole: run.readRole, shared: spec.memory.share === true,
    });
    return answer("note", { text: `Kept the note "${note.title}", fresh for ${days} days.`, input: { title: cleanTitle } });
  }

  /**
   * Why a run cannot propose a plan, whatever it proposes, or null. offeredTools leaves the tool out
   * of such a run (M66.2), so these are said only to a model that calls it by name all the same.
   */
  function proposalRefusal(run, spec) {
    if (!spec.outputs?.proposals) return "This agent does not propose plans.";
    if (!["owner", "operator"].includes(run.readRole)) return "Plans are proposed only for someone who could approve them.";
    // An evaluation is read on the Evaluation tab: its card stood on the owner's page as a real one.
    if (run.kind === "eval") return "Not proposed: this run is an evaluation question. Answer it.";
    return null;
  }

  /** The apps and services on this server by name, for a card's steps; null for what could not be read. */
  async function namesHere(spec = null) {
    const [apps, units] = await Promise.all([tools.readApps().catch(() => null), tools.readUnits().catch(() => null)]);
    const installed = Array.isArray(apps?.applications) ? apps.applications.filter((app) => app?.installed) : null;
    const stops = state.getSetting?.("appStops", {}) ?? {};
    return {
      apps: installed ? installed.map((app) => String(app.id)) : null,
      stopped: Object.fromEntries((installed ?? []).filter((app) => stopReasonOf(app, stops)?.kind === "owner").map((app) => [app.id, stops[app.id]])),
      // What a refusal may name to it: an agent held to some apps is not told the others.
      nameable: spec?.allow?.apps ?? "*",
      units: Array.isArray(units?.units) ? units.units.map((unit) => String(unit.unit)) : null,
    };
  }

  async function proposeFor(run, spec, { title, reason, steps }, answer) {
    const refused = proposalRefusal(run, spec);
    if (refused) return answer("proposal", { state: "refused", text: refused, flags: { refused: true } });
    // Said so a small model stops trying (M44): every step spent proposing is one not spent reading.
    if (store.countSteps(run.id, "proposal", "done") >= limits.proposalsPerRun) return answer("proposal", { state: "refused", text: `A run proposes at most ${limits.proposalsPerRun} plans, and this one has. Propose nothing more: read what your plan still needs, then answer.`, flags: { refused: true } });
    const here = await namesHere(spec);
    const checked = await checkPlan(steps, {
      registry, role: run.readRole, secretEnvNamesFor, allowed: spec.allow?.operations ?? "*",
      // A hand-off and a follow-up carry whoever asked first; a schedule, an event and their follow-ups carry no one.
      asked: Boolean(run.requestedBy), here,
    });
    if (!checked.steps.length) return answer("proposal", { state: "refused", text: `Not saved: ${checked.dropped.map((entry) => `step ${entry.index + 1} (${entry.operationId ?? "no operation"}): ${entry.reason}`).join("; ") || "the plan has no steps"}.`, flags: { refused: true } });
    // The same plan already waiting is that card, kept open longer; the agent is told so, and that
    // a second one would say nothing new (M108).
    const cardTitle = sanitizeUntrusted(checked.title, { maxChars: 160, redact }).text.replace(/\n/g, " ");
    // The model's own name for the plan is its words, so it goes with its reason, not over the card.
    const itsTitle = String(title ?? "").trim().replace(/[.:]$/, "");
    const words = !itsTitle || itsTitle.toLowerCase() === checked.title.toLowerCase() ? String(reason ?? "") : `${itsTitle}: ${reason}`;
    const cardReason = sanitizeUntrusted(words, { maxChars: 700, redact }).text;
    const flags = { ...(store.getRun(run.id)?.flags?.injection ? { afterSuspiciousOutput: true } : {}), ...alertFlags(run, words, here.apps ?? []) };
    const repeated = keepRepeat(run, checked.steps, { title: cardTitle, reason: cardReason, flags });
    if (repeated) return answer("proposal", { text: `This plan is already waiting as a card from ${repeated.createdAt.slice(0, 10)}, "${repeated.title}". It stays open until ${repeated.expiresAt.slice(0, 10)}; nothing new was saved. Do not propose it again.`, input: { title, steps: checked.steps.map((step) => step.operationId) }, flags: { proposalId: repeated.id, repeated: true } });
    // M68: the same plan a person dismissed lately is not a card again until its quiet days are over.
    const dismissed = dismissedRepeat(run, checked.steps);
    if (dismissed) return answer("proposal", { state: "refused", text: `Not proposed: ${dismissed.lapsed ? `this plan waited three weeks and nobody took it, until ${dismissed.decidedAt.slice(0, 10)}` : `a person dismissed this plan on ${dismissed.decidedAt.slice(0, 10)}`} ("${dismissed.title}"), and it is not proposed again before ${dismissed.quietUntil.slice(0, 10)}. If it still matters, say so in your answer.`, input: { title, steps: checked.steps.map((step) => step.operationId) }, flags: { refused: true, dismissedId: dismissed.id } });
    const proposal = store.createProposal({
      agentId: run.agentId, runId: run.id, source: "agent",
      title: cardTitle, reason: cardReason, steps: checked.steps, dropped: checked.dropped, flags, forRole: run.readRole, requestedBy: run.requestedBy,
      expiresAt: new Date(now().getTime() + limits.proposalTtlMs).toISOString(),
    });
    audit("agents.proposal.created", { actorId: run.requestedBy, subjectId: proposal.id, details: { agentId: run.agentId, runId: run.id, steps: checked.steps.map((step) => step.operationId), dropped: checked.dropped.length } });
    const tiers = checked.steps.map((step) => `${step.operationId} (${step.risk})`).join(", ");
    return answer("proposal", { text: `Saved as an approval card: ${tiers}.${checked.dropped.length ? ` Left out: ${checked.dropped.map((entry) => `${entry.operationId ?? "a step"} - ${entry.reason}`).join("; ")}.` : ""} Nothing runs until a person approves each step.`, input: { title, steps: checked.steps.map((step) => step.operationId) }, flags: { proposalId: proposal.id, ...(flags.afterSuspiciousOutput ? { afterSuspiciousOutput: true } : {}) } });
  }

  /**
   * Why a run cannot tell the owner now, or null: the switches, an evaluation, the agent's cooldown
   * and the day's cap. offeredTools leaves the tool out of such a run (M66.2).
   */
  function noticeRefusal(run, spec) {
    if (spec.outputs?.notify !== "important" || moduleSettings().notify === false) return "This agent does not send notifications.";
    // An evaluation question is graded on its answer; its notice reached the owner as a real one.
    if (run.kind === "eval") return "Not sent: this run is an evaluation question. Put it in your answer.";
    const history = state.getSetting?.("agentsNotified", {}) ?? {};
    const at = now().getTime();
    const recent = Object.values(history).flat().filter((entry) => at - Date.parse(entry) < 86_400_000);
    const mine = (history[run.agentId] ?? []).filter((entry) => at - Date.parse(entry) < limits.notifyCooldownMs);
    if (mine.length || recent.length >= limits.notifyPerDay || store.getRun(run.id)?.flags?.notify) return "The owner was told something recently; put it in your answer instead.";
    return null;
  }

  async function notifyFor(run, spec, { title, message }, answer) {
    const refused = noticeRefusal(run, spec);
    if (refused) return answer("notify", { state: "refused", text: refused, flags: { refused: true } });
    const notice = { title: sanitizeUntrusted(title, { maxChars: 80, redact }).text.replace(/\n/g, " "), message: sanitizeUntrusted(message, { maxChars: 400, redact }).text };
    const weighed = await notices.weigh(run, notice);
    if (weighed.refusal) return answer("notify", { state: "refused", text: weighed.refusal, input: notice, flags: { refused: true, ...(weighed.mismatch ? { mismatch: true } : {}) } });
    if (weighed.unsure) notice.message = `${clip(notice.message, 320)} (BoxPilot could not match all of this to what the agent read.)`;
    store.mergeRunFlags(run.id, { notify: notice });
    return answer("notify", { text: "The owner will be told when this run finishes.", input: notice });
  }

  // ---- finishing ----

  /**
   * A finished run's answer as it is kept: its question when it asked one, its own boxes taken out,
   * a structured answer read against its fields, and the check before answering done again on what
   * is left (M40, A-1). A made-up tool output or citation is said as a step of the run.
   */
  function readAnswer(run, spec, result, outcome) {
    // The agent asked before guessing: its question is the answer, and a card for the person.
    const clarify = outcome === "completed" && typeof result.clarify === "string" && result.clarify.trim() ? sanitizeUntrusted(result.clarify, { maxChars: 300, redact }).text : null;
    // Its scratch notes and any tool output it wrote itself are not its answer (A-1): taken out here
    // too, whatever the runner did, before the answer is kept, shown, shared or posted.
    const unboxed = !clarify && result.answer ? stripWrapperBlocks(String(result.answer)) : { text: null, removed: [] };
    const madeUpOnly = "The model's answer held only text written as if a tool or BoxPilot had written it, so it was left out.";
    let answer = clarify ?? (result.answer ? (unboxed.text ? redact(clip(unboxed.text, limits.answerChars)) : madeUpOnly) : null);
    // A structured answer is checked against the fields the owner named, and kept as their JSON.
    const output = outputFor(spec, run);
    const format = output.format ?? "text";
    let structured = null;
    // A plan's check (M45.6): passed only when it said so, in the fields it was given.
    let planCheck = null;
    if (!clarify && answer && format === "json" && outcomeIsAnswer(outcome)) {
      const read = readStructuredAnswer(answer, output.fields ?? []);
      structured = read.value ? { ok: true } : { ok: false, problem: read.problem };
      if (read.value) answer = JSON.stringify(read.value, null, 1);
      if (read.value && run.trigger?.plan?.purpose === "check") planCheck = { passed: /^\s*pass/i.test(read.value.verdict), found: clip(redact(read.value.found), 300) };
    }
    const toolOutputs = outputsSoFar(run.id);
    const findings = offeredFindings(run.id);
    const citations = checkCitations(answer, toolOutputs, { findings: findings.length });
    // The check before answering (M40), done again here on what was kept: the runner's report says
    // whether the model corrected anything; what still does not match is counted from the answer.
    let checked = answer && outcomeIsAnswer(outcome) && !clarify ? checkKept(run.id, answer, result.usage?.check, findings) : null;
    // A tool output or finding it wrote itself, and a citation of one the run never read (A-1): each
    // counts as a statement that does not match, and the check says it is not sure of the answer.
    const madeUp = madeUpBoxes(run.id, [...unboxed.removed, ...readBoxes(result.boxes)], findings);
    const fabricated = [...new Set([...madeUp, ...citations.unknown])];
    if (fabricated.length && answer && outcomeIsAnswer(outcome) && !clarify) {
      const base = checked ?? { claims: 0, checked: 0, mismatches: 0, corrected: false, found: 0, unsure: false };
      checked = { ...base, mismatches: base.mismatches + madeUp.length + (checked ? 0 : citations.unknown.length), unsure: true };
    }
    if (fabricated.length) {
      const words = madeUp.length ? `The answer held ${madeUp.length === 1 ? "a tool output" : "tool outputs"} the model wrote itself (${madeUp.join(", ")}), not ${madeUp.length === 1 ? "one" : "ones"} a tool returned: taken out, and counted as not matching.` : "";
      const cites = citations.unknown.length ? `It cites ${citations.unknown.join(", ")}, which this run never read: not evidence.` : "";
      const step = store.addStep(run.id, { kind: "system", name: "answer", state: "failed", output: [words, cites].filter(Boolean).join(" "), flags: { detail: clip([words, cites].filter(Boolean).join(" "), 300), fabricated } });
      if (step) emit(run.id, "step", step);
    }
    return { clarify, answer, structured, planCheck, citations, checked, fabricated };
  }

  /** What a finished run used, from the runner's report checked figure by figure, and where it ran (M44, M45.3). */
  function usageOf(run, result, { checked, citations }) {
    /** @type {Record<string, any>} the counters below, then what this run adds (runsSaved, route, speed ...) */
    const usage = {
      modelMs: Math.round(finite(result.usage?.modelMs, 3_600_000)),
      loadMs: Math.round(finite(result.usage?.loadMs, 3_600_000)),
      promptTokens: Math.round(finite(result.usage?.promptTokens, 1e7)),
      completionTokens: Math.round(finite(result.usage?.completionTokens, 1e7)),
      // Of the prompt tokens: those the model server had cached, and those it read.
      cachedTokens: Math.round(finite(result.usage?.cachedTokens, 1e7)),
      readTokens: Math.round(finite(result.usage?.readTokens ?? result.usage?.promptTokens, 1e7)),
      modelCalls: Math.round(finite(result.usage?.modelCalls, 1000)),
      // Every call the cap counted, not the reads alone: a memory search, a note, a notice, a
      // hand-off, a plan and an operation are tool calls too (M66: they were left out).
      toolCalls: callsSoFar(run.id),
      wallMs: Math.max(0, now().getTime() - Date.parse(run.startedAt)),
      // M67.2: the tool rounds it took, and the largest prompt it sent the local model against that
      // model's context; a run on Claude alone reports neither of the two.
      ...(Number.isFinite(result.usage?.rounds) ? { rounds: Math.round(finite(result.usage.rounds, 100)) } : {}),
      ...(result.usage?.contextPeak > 0 && result.usage?.contextTokens > 0 ? { contextPeak: Math.round(finite(result.usage.contextPeak, 1e7)), contextTokens: Math.round(finite(result.usage.contextTokens, 1e7)) } : {}),
      // What the check before answering cost: the text check itself, and the model's correction.
      ...(checked ? { checkMs: Math.round(finite(result.usage?.check?.checkMs, 60_000) * 100) / 100, correctionMs: Math.round(finite(result.usage?.check?.correctionMs, 3_600_000)) } : {}),
    };
    // M44: hand-offs answered from a specialist's finding rather than a run of it, and findings cited.
    const runsSaved = store.listSteps(run.id).filter((step) => step.kind === "handoff" && step.state === "done" && step.flags?.reused).length;
    const findingsCited = citations.cited.filter((id) => id.startsWith("F")).length;
    if (runsSaved) usage.runsSaved = runsSaved;
    if (findingsCited) usage.findingsCited = findingsCited;
    // A run that reached Claude (M45.3): its model and what it cost, as this service counted it, and
    // (M45.4) whether the local model answered part of it and why it moved. The runner reports the
    // local model's speed only from the local model's own calls, so Claude's never teaches it.
    const cloudRun = cloudRuns.get(run.id);
    cloudRuns.delete(run.id);
    const reachedClaude = Boolean(cloudRun?.calls);
    if (reachedClaude) {
      Object.assign(usage, {
        route: usage.modelCalls > cloudRun.calls ? "both" : "claude", model: cloudRun.model, costUsd: cloudRun.costUsd, cloudCalls: cloudRun.calls,
        standIns: cloudRun.dataPolicy === "redacted" ? Object.values(cloudRun.standIns.counts()).reduce((sum, value) => sum + value, 0) : null,
        ...(cloudRun.reason ? { routeReason: cloudRun.reason } : {}),
      });
    }
    const measured = reachedClaude && usage.route === "claude" ? null : noteModelSpeed(result.usage?.speed);
    if (measured) usage.speed = { promptPerSecond: measured.promptPerSecond, generatePerSecond: measured.generatePerSecond, threads: measured.threads };
    return { usage, runsSaved, findingsCited, reachedClaude };
  }

  /** Everything a finished run sets going: its notice, grade, notes, finding, second opinion, escalation and the watchers told. */
  async function afterFinish(agent, spec, run, finished, { clarify, checked, degradedReason, reachedClaude }) {
    // A notice asked for by a run that read something that looked like an instruction may be that
    // instruction's own words: it is held back, and the owner warned of it instead (escalate).
    const heldNotice = Boolean(finished.flags?.notify && finished.flags?.injection);
    if (finished.flags?.notify && !heldNotice && finished.state !== "failed") await deliverNotice(agent, finished);
    if (run.kind === "eval" && run.eval?.evalId) await gradeEvalRun(finished);
    rememberRun(agent, spec, finished);
    // What it found, for the other agents (M44).
    rememberFinding(agent, spec, finished);
    // An auto agent's shaky answer from the local model, asked again on Claude (M45.4).
    askSecondOpinion(agent, spec, finished, { clarify, checked, degradedReason, reachedClaude });
    await escalate(agent, spec, finished, { clarify, heldNotice });
    // Its end to whoever watches, its answer, cards, trace and notes to the team chat when Zulip is
    // connected (M38), and a supervisor's follow-up once every hand-off has ended.
    runEnded(finished);
    // Nobody waits any more (no follow-up, no other question): back to the background number (M40).
    void settleCpu().catch(loopLog("agents.cpu"));
    wake();
  }

  async function runnerFinish(runId, lease, result = {}) {
    const run = heldRun(runId, lease);
    if (run.kind === "index") return finishIndex(run, result);
    if (run.kind === "describe") return finishDescribe(run, result);
    const agent = store.getAgent(run.agentId, { includeDeleted: true });
    const spec = store.getVersion(run.agentId, run.version)?.spec ?? agent.spec;
    const outcome = ["completed", "degraded", "failed"].includes(result.outcome) ? result.outcome : "failed";
    const { clarify, answer, structured, planCheck, citations, checked, fabricated } = readAnswer(run, spec, result, outcome);
    const { usage, runsSaved, findingsCited, reachedClaude } = usageOf(run, result, { checked, citations });
    const outputKind = clarify ? "question" : run.kind === "eval" ? "eval" : run.kind === "learn" ? "notes" : run.kind === "schedule" && spec.outputs?.digest ? "digest" : "answer";
    const degradedReason = typeof result.degradedReason === "string" ? result.degradedReason.slice(0, 40) : null;
    const limitReached = Boolean(degradedReason === "budget" || degradedReason === "timeout" || result.limitReached);
    // Which: its steps, its tool calls or its tokens (M44), so the card can say what to raise.
    // "answer" and "time" are an answer cut short by the longest answer the model may write, or
    // by the time left to write it: neither is the run's tokens, and no budget is raised for them.
    const limitKind = limitReached && ["steps", "toolCalls", "tokens", "context", "repeat", "answer", "time"].includes(result.limit) ? result.limit : null;
    // The runner's word that the answer is its tools' lines, pasted because the model wrote none.
    const fallback = outcome === "degraded" && result.fallback === true;
    const finished = store.finishRun(run.id, {
      state: outcome,
      reason: outcome === "failed" ? clip(redact(String(result.error ?? "The run failed")), 300) : degradedReason ? `degraded: ${degradedReason}` : null,
      answer, outputKind, usage,
      flags: {
        citations: { cited: citations.cited.length, unknown: citations.unknown }, ...(degradedReason ? { degraded: degradedReason } : {}),
        ...(checked ? { check: checked } : {}), ...(fabricated.length ? { fabricated } : {}),
        ...(clarify ? { clarify: true } : {}), ...(structured ? { structured } : {}), ...(limitReached ? { limitReached: true } : {}), ...(limitKind ? { limit: limitKind } : {}),
        ...(fallback ? { fallback: true } : {}),
        model: embedModelName(),
        ...(planCheck ? { planCheck } : {}),
      },
    });
    if (!finished) refuse(409, "The run has already finished", "run_finished");
    store.markAgentRan(run.agentId, finished.finishedAt);
    if (run.kind === "schedule" && limitReached) followTheWork(run, { limit: limitKind, degraded: degradedReason });
    audit("agents.run.finished", {
      actorId: run.requestedBy, subjectId: run.id,
      details: { agentId: run.agentId, version: run.version, kind: run.kind, outcome: finished.state, readRole: run.readRole, toolCalls: usage.toolCalls, modelMs: usage.modelMs, loadMs: usage.loadMs, tokens: usage.promptTokens + usage.completionTokens, durationMs: usage.wallMs, injectionSuspected: Boolean(finished.flags?.injection), degraded: degradedReason, parentRunId: run.parentRunId, clarify: Boolean(clarify), runsSaved, findingsCited },
    });
    await afterFinish(agent, spec, run, finished, { clarify, checked, degradedReason, reachedClaude });
    return { state: finished.state };
  }

  const outcomeIsAnswer = (outcome) => outcome === "completed";

  /** The answer a plan's check gives (M45.6): a verdict and what it found. */
  const planCheckOutput = Object.freeze({ format: "json", fields: [{ name: "verdict", description: 'Exactly "passed" or "failed"' }, { name: "found", description: "What your read showed, citing it like [T2]" }] });
  /** How a run answers: the owner's format, or a plan's check's. */
  const outputFor = (spec, run) => (run?.trigger?.plan?.purpose === "check" ? planCheckOutput : spec?.prompt?.output ?? { format: "text", fields: [] });

  /** The runs whose answer someone reads: a second opinion is worth its cost only there. */
  const secondOpinionKinds = new Set(["ask", "manual", "schedule", "event", "webhook"]);

  /**
   * A second opinion (M45.4): an auto agent's run that stayed on the local model and ended cut short
   * or with part of its answer not matching its tools is asked again on Claude, once, as a run of its
   * own that names the first. Not when Claude may not take it, the agent cannot run again today, the
   * queue is full, or the run read something that looked like an instruction: that is the owner's to
   * look at, not a reason to read it again with a stronger model.
   */
  function askSecondOpinion(agent, spec, finished, { clarify, checked, degradedReason, reachedClaude }) {
    // A run that carried something out is not asked again: the second could carry it out twice (M45.5).
    if (spec?.model?.route !== "auto" || reachedClaude || !secondOpinionKinds.has(finished.kind) || finished.flags?.injection || finished.flags?.acted) return null;
    const wanted = secondOpinion({ outcome: finished.state, degradedReason, check: checked, clarify: Boolean(clarify), secondOpinion: Boolean(finished.trigger?.secondOpinionOf) });
    if (!wanted.ask || !claudeAllowed(spec, finished).ok) return null;
    const settings = moduleSettings();
    if (!settings.enabled || modulePaused(settings) || agentPaused(agent) || budgetOf(agent).refusal) return null;
    const { queued } = queueCounts();
    if (queued >= limits.queueMax) return null;
    const trigger = { ...(finished.trigger ?? {}), secondOpinionOf: finished.id };
    const again = store.enqueueRun({ agentId: finished.agentId, version: finished.version, kind: finished.kind, question: finished.question, trigger, requestedBy: finished.requestedBy, readRole: finished.readRole, readAs: finished.readAs, threadId: finished.threadId });
    store.mergeRunFlags(finished.id, { secondOpinion: { runId: again.id, reason: wanted.reason } });
    audit("agents.run.second-opinion", { actorId: finished.requestedBy, subjectId: again.id, details: { agentId: finished.agentId, of: finished.id, reason: wanted.reason } });
    wake();
    return again;
  }

  /**
   * The check, from what BoxPilot kept: the run's tool outputs numbered as the model saw them, and
   * the answer without the runner's own "not sure" note. `reported` is the runner's account, of
   * which only whether the model corrected something is taken.
   */
  function checkKept(runId, answer, reported, findings = []) {
    const sources = [...store.listSteps(runId).filter((step) => outputKinds.includes(step.kind) && step.state === "done").map((step, index) => ({ id: `T${index + 1}`, title: step.name, text: step.output ?? "" })), ...findings];
    if (!sources.length) return null;
    const [body, note] = String(answer).split(/\n\nChecked against the tools, some of this does not match/);
    const found = verifyAnswer(body, sources);
    if (!found.claims) return null;
    return {
      claims: found.claims, checked: found.checked, mismatches: found.issues.length,
      corrected: reported?.corrected === true, found: Math.round(finite(reported?.found, 50)), unsure: note !== undefined,
    };
  }

  /** The boxes the runner took out of the answer (A-1), as it reported them: bounded, and only their names. */
  function readBoxes(list) {
    if (!Array.isArray(list)) return [];
    const word = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
    return list.slice(0, 10).filter((entry) => entry && typeof entry === "object").map((entry) => ({ tag: String(entry.tag ?? "").toLowerCase().slice(0, 40), id: word(entry.id, 20), tool: word(entry.tool, 80) }));
  }

  /**
   * Of the boxes the model wrote into its answer, the tool outputs and findings it made up: an id
   * this run never gave it, or a real output's id with another tool's name. A real one copied back
   * whole is taken out of the answer but is not made up. Their ids, "?" for one with none.
   */
  function madeUpBoxes(runId, removed, findings) {
    const fn = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const real = new Map(store.listSteps(runId).filter((step) => outputKinds.includes(step.kind) && step.state === "done").map((step, index) => [`T${index + 1}`, step.name]));
    for (const finding of findings) real.set(finding.id, null);
    const ids = removed.filter((box) => ["tool_output", "finding"].includes(box.tag)).flatMap((box) => {
      const id = /^[TF]\d{1,3}$/.test(box.id ?? "") ? box.id : "?";
      const copied = real.has(id) && (box.tag !== "tool_output" || !box.tool || !real.get(id) || fn(box.tool) === fn(real.get(id)));
      return copied ? [] : [id];
    });
    return [...new Set(ids)];
  }

  /**
   * What a finished run leaves in memory: an episode (what it found, for later runs to recall) and,
   * for a person's question, the conversation with that person, folded to fit the model.
   */
  function rememberRun(agent, spec, run) {
    try {
      // A run that handed work to specialists answers in its follow-up run: that one is remembered,
      // once, rather than the interim "I asked them" as well.
      if (run.kind !== "continue" && store.listChildren(run.id).some((entry) => entry.kind === "handoff")) return;
      // A run that read something like an instruction leaves nothing to be read back later as if it
      // were clean: no episode, and not its answer in the conversation (2026-10 sweep 2).
      const flagged = Boolean(run.flags?.injection);
      // Nor does one that holds the words of an agent kept on the local model: the next run may be on Claude.
      if (!flagged && !run.flags?.localWords && spec.memory?.enabled && outcomeIsAnswer(run.state) && !["eval", "handoff"].includes(run.kind)) {
        const text = episodeOf(run);
        if (text) store.addEpisode({ agentId: agent.id, runId: run.id, text, readRole: run.readRole });
      }
      // The person's conversation: their question and the final answer. A supervisor's answer to a
      // hand-off comes in its follow-up run, so that is the turn kept, against the root's question -
      // at the root only: a second supervisor's follow-up answers the supervisor that asked it, not
      // the person (sweep 3: it kept the root's question in its own conversation with them).
      if (run.kind === "continue" && (run.depth ?? 0) > 0) return;
      const root = run.kind === "continue" ? store.getRun(run.rootRunId ?? run.parentRunId) : run;
      if (spec.memory?.threads && run.requestedBy && ["ask", "manual", "continue"].includes(run.kind) && root?.question && run.answer) {
        const thread = store.getThread(agent.id, run.requestedBy) ?? { summary: "", turns: [] };
        // A flagged run's question is kept, so the conversation moves on and old turns age out as
        // any other; its answer is not, BoxPilot's words in its place (sweep 3: keeping no turn at
        // all froze the conversation once every run was flagged, the turn behind it kept for good).
        // Nor is what the tools found, pasted in place of an answer (M66): it came back in the
        // next run as "You answered:". A degraded run the model did answer keeps its answer, cut
        // short as it may be: the person's next question is about it.
        const said = flagged
          ? { role: "agent", text: heldAnswerTurn, at: run.finishedAt, runId: run.id, held: true }
          : { role: "agent", text: run.flags?.fallback ? noAnswerTurn : clip(run.answer, 2_000), at: run.finishedAt, runId: run.id, ...(run.flags?.localWords ? { localWords: run.flags.localWords } : {}) };
        const turns = [...thread.turns, { role: "user", text: root.question, at: root.queuedAt }, said];
        const folded = foldThread({ summary: thread.summary, turns }, { keep: (spec.memory.turns ?? 6) * 2 });
        store.saveThread(agent.id, run.requestedBy, { summary: folded.summary, turns: folded.turns });
      }
    } catch { /* memory is a help, never a reason for a run to fail */ }
  }

  /**
   * Escalation: the agent hands a matter to a person rather than acting or guessing. Low
   * confidence, a limit reached, or tool output that looked like an instruction becomes a card; the risky ones also tell the owner, and so does a notice held back because the
   * run read such output (`heldNotice`), whatever the agent's own rules. Never an action.
   */
  async function escalate(agent, spec, run, { clarify, heldNotice = false }) {
    const rules = spec.escalation ?? {};
    const forRole = ["owner", "operator"].includes(run.readRole) ? run.readRole : "owner";
    const card = (kind, title, reason, extra = {}) => store.createProposal({
      agentId: agent.id, runId: run.id, source: "agent", kind, title, reason, forRole, requestedBy: run.requestedBy,
      expiresAt: new Date(now().getTime() + limits.proposalTtlMs).toISOString(), ...extra,
    });
    try {
      // A run flagged only by remembered items is news to the owner once for each of them (sweep 4):
      // every run a flagged note reaches is still flagged and its notice held, but a card and a
      // high-priority alert at every run (sweep 3's storm) told the owner nothing new.
      // News is a note the owner was not told of, by where its flag came from (sweep 5: each new note
      // a flagged run kept was news, so the owner was told at every run).
      const remembered = flaggedBy(run);
      const news = remembered ? newsIn(remembered) : null;
      const toldBefore = Boolean(remembered) && !news.length;
      // An agent's own rule to keep quiet about such text is its maker's: never for a run that read
      // more than its maker may (sweep 5: an operator's agent with it off silenced the owner's warning
      // on the owner's own runs).
      const maker = makerOf(agent);
      const riskRule = Boolean(rules.risk) || !maker || !roleAtLeast(maker.role, run.readRole);
      const risky = riskRule && run.flags?.injection && !toldBefore;
      const confidence = run.flags?.confidence;
      const reasons = [];
      let raise = null;
      // A question asked back is the asker's answer and no card: the runner asks back only on a run a
      // person started and waits on. A card put it on the owner's page too, in words a viewer's
      // question steered, and "Answer it" started an owner run, not a reply to them (M113, security F4).
      if (!clarify) {
        if (rules.lowConfidence && typeof confidence === "number" && confidence < limits.lowConfidence && ["ask", "manual", "event", "schedule", "webhook"].includes(run.kind)) reasons.push(`It was only ${Math.round(confidence * 100)}% sure it understood the request.`);
        // A run that measures the agent (an evaluation) or writes up another's work leaves no card
        // for a limit it reached: the owner's Environment Scout raised one every night its
        // evaluation question ran into its step limit (the owner's server, 2026-10-07 and 2026-10-09), though
        // the answer passed. Evaluations are read on the Evaluation tab, never as cards.
        if (rules.limits && run.flags?.limitReached && ["ask", "manual", "event", "schedule", "webhook"].includes(run.kind)) {
          reasons.push(limitWords(run.flags, spec));
          raise = limitRaise(agent, run.flags);
        }
      }
      // A run that asked back is no less one that read something like an instruction: its question
      // may be those words (sweep 3: the card and the warning were skipped for it).
      const ofNotes = news?.length ? `read ${rememberedWhy(news)}. Until you trust or forget ${news.length === 1 ? "it" : "them"} on the Memory tab, every run that reads ${news.length === 1 ? "it" : "them"} is flagged and what it asks to tell you is held back; you are told this once for each.` : null;
      if (risky) reasons.push(ofNotes ? `It ${ofNotes}` : "Something it read looked like an instruction to it. It was told to treat it as data; check what it read and what it did.");
      if (reasons.length) {
        // An agent that met its step limit every night left a card a night (28 of them on the owner's
        // server, 2026-11-10). Its limits and doubts land on one rolling card per agent (M58), moved on
        // to the latest run with its fix; a card that said exactly this before M58 is taken over. The
        // escalation is still audited, and a run that read something like an instruction always gets
        // a card of its own.
        const text = reasons.join(" ");
        const open = risky ? null : store.findOpenHealthCard(agent.id, forRole) ?? store.findOpenEscalation(agent.id, text, forRole);
        if (open) {
          const runs = (Number.isInteger(open.flags?.runs) ? open.flags.runs : 1) + 1;
          const since = open.flags?.since ?? open.createdAt;
          // The fix is the latest run's: a raise offered for an earlier limit may no longer be the one.
          const kept = { ...open.flags };
          delete kept.raise;
          store.refreshProposal(open.id, {
            runId: run.id, reason: `${runs} runs since ${String(since).slice(0, 10)} needed you. The latest: ${text}`,
            flags: { ...kept, health: true, runs, since, ...(raise ? { raise } : {}) }, expiresAt: new Date(now().getTime() + limits.proposalTtlMs).toISOString(),
          });
        } else card("escalation", `${agent.name} needs you to look`, text, { flags: { ...(risky ? {} : { health: true, runs: 1, since: now().toISOString() }), ...(raise ? { raise } : {}) } });
        audit("agents.escalated", { actorId: run.requestedBy, subjectId: run.id, details: { agentId: agent.id, lowConfidence: !clarify && typeof confidence === "number" && confidence < limits.lowConfidence, limit: Boolean(run.flags?.limitReached), risk: Boolean(risky) } });
      }
      // Nothing proves the agent did not act on what it read (it may have proposed a plan or kept a
      // note), so the warning does not say it did not (2026-10 sweep).
      const told = (risky || (heldNotice && !toldBefore)) && moduleSettings().notify !== false;
      if (told) {
        const message = `${ofNotes ? `An agent ${ofNotes}` : "An agent read something that looked like an instruction. It was told to treat it as data; check what it did in the run's trace."}${heldNotice ? " It also asked to tell you something, which BoxPilot held back: those words may have come from what it read." : ""}`;
        await healthAlerts?.tell?.({ key: `agent.important:${agent.id}:risk`, title: neutralizeLinks(`${agent.name}: check what it read`), message: neutralizeLinks(message), priority: "high" });
      }
      if (news?.length && (risky || told)) noteWarned(news);
    } catch { /* a card that could not be made is not worth failing the run over */ }
  }

  /**
   * Which limit a run reached, in the card's words, and what to raise if it keeps happening (M44):
   * the owner's Server Keeper twice said only "It ran out of time before it finished".
   */
  function limitWords(flags, spec) {
    const raise = (field) => ` If that keeps happening, raise "${field}" on its Build tab, under Limits.`;
    const budget = spec?.budget ?? {};
    if (flags.degraded === "budget") return "It ran out of its model time for today before it finished.";
    if (flags.degraded === "timeout") return `It ran out of time before it finished${budget.runSeconds ? ` (its longest run is ${Math.round(budget.runSeconds / 60)} minutes)` : ""}.${raise("Time limit")}`;
    if (flags.limit === "steps") return `It reached its limit of ${budget.stepsPerRun === 1 ? "one tool round" : `${budget.stepsPerRun ?? "its"} tool rounds`} a run before it finished.${raise("Tool rounds")}`;
    if (flags.limit === "tokens") return `It reached its limit of ${budget.tokensPerRun ?? "its"} tokens a run and had to answer early.${raise("Reading room")}`;
    if (flags.limit === "toolCalls") return `It reached the most tool calls a run may make before it finished.${raise("Tool rounds")}`;
    // M48.1: the model's context and a model asking for the same output over and over.
    if (flags.limit === "context") return `What it had read filled the model's context (${runtimeSettings().contextTokens ?? "its"} tokens), so it answered with what it had. A larger context is set on the Usage tab, under Settings.`;
    if (flags.limit === "repeat") return "It kept asking for the same tool output, so it was told to answer with what it had.";
    // M66: an answer the model server stopped part-way. Not the run's tokens: raising those changes nothing.
    if (flags.limit === "answer") return `Its answer stops short: it reached the longest answer the model may write (${runtimeSettings().maxTokens ?? "its"} tokens).`;
    if (flags.limit === "time") return "Its answer stops short: there was too little time left to write the rest.";
    return "It reached a limit before it finished.";
  }

  /**
   * The limit a card offers to raise for a run that reached it (M67.2): the field, where it stood,
   * and half as much again. None for a limit that is no agent's (the context, the longest answer),
   * one at its ceiling, or a day's model time that ran out for all agents together.
   */
  function limitRaise(agent, flags) {
    const field = stoppedAt(flags);
    if (!field) return null;
    if (field === "modelSecondsPerDay" && budgetState(agent.spec.budget, usedToday(agent.id)).modelMsLeft > moduleBudget().modelMsLeft) return null;
    const from = agent.spec.budget?.[field];
    const to = budgetRaise(field, from);
    return to === null ? null : { field, from, to };
  }

  /**
   * The orchestrator's join: when every specialist a supervisor handed work to has finished, the
   * supervisor gets one follow-up run with their answers, as the same person.
   */
  function continueTree(run) {
    // A supervisor whose hand-offs all ended while it still ran (one was cancelled, or its agent
    // paused) is continued as it ends: no hand-off is left to end after it (2026-10 sweep).
    if (run.kind !== "continue") continueSupervisor(run.id);
    // Then each supervisor above it, nearest first. A specialist that is a supervisor itself
    // answers in its own follow-up, so the one above goes on when that ends, or when none is coming
    // (2026-10 sweep 2).
    let current = run;
    for (let hops = 0; current?.parentRunId && ["handoff", "continue"].includes(current.kind) && hops < 8; hops += 1) {
      continueSupervisor(current.parentRunId);
      current = store.getRun(current.parentRunId);
    }
  }

  /** A run's own follow-up, when it handed work on and has one. */
  const followUpOf = (run) => store.listChildren(run.id).find((entry) => entry.kind === "continue") ?? null;

  /**
   * Whether a hand-off is over, its answer final: ended, and - when it handed work on itself, two
   * supervisors deep - its own follow-up ended too, or none is coming. Before, the root's follow-up
   * ran on the second supervisor's interim answer and never saw its last (2026-10 sweep 2).
   */
  function handoffSettled(child) {
    if (!finishedStates.has(child.state)) return false;
    if (!store.listChildren(child.id).some((entry) => entry.kind === "handoff")) return true;
    const followUp = followUpOf(child);
    if (followUp) return finishedStates.has(followUp.state);
    // No follow-up yet: one comes once its hand-offs end, if it ended with an answer and still exists.
    return !(["completed", "degraded"].includes(child.state) && !child.flags?.continued && store.getAgent(child.agentId));
  }

  function continueSupervisor(parentId) {
    const parent = store.getRun(parentId);
    if (!parent || parent.flags?.continued) return;
    const children = store.listChildren(parent.id).filter((entry) => entry.kind === "handoff");
    // M45.5: a run that staged jobs is followed up too, once every one of them has ended.
    const acted = store.actionSteps(parent.id).length > 0;
    if (!children.length && !acted) return;
    if (children.some((entry) => !handoffSettled(entry)) || (acted && !actsSettled(parent.id))) return;
    if (!["completed", "degraded"].includes(parent.state)) return;
    // Nothing new after the kill switch, a follow-up of a job it dropped included: written down, or
    // the next start of BoxPilot after the owner resumes would make it up.
    if (moduleSettings().killedAt) { store.mergeRunFlags(parent.id, { continued: true }); return; }
    const agent = store.getAgent(parent.agentId);
    if (!agent) return;
    store.mergeRunFlags(parent.id, { continued: true });
    store.enqueueFollowUp(parent, {
      agentId: agent.id, version: agent.version, kind: "continue", question: parent.question,
      trigger: acted ? { title: children.length ? "The specialists answered and its jobs ended" : "Its jobs ended", acted: true, ...(children.length ? { handedOff: true } : {}) } : { title: "The specialists answered" },
    });
    wake();
  }

  async function deliverNotice(agent, run) {
    try {
      state.updateSetting?.("agentsNotified", {}, (history) => {
        const at = now().toISOString();
        const kept = Object.fromEntries(Object.entries(history ?? {}).map(([key, list]) => [key, (list ?? []).filter((entry) => now().getTime() - Date.parse(entry) < 86_400_000)]));
        return { value: { ...kept, [agent.id]: [...(kept[agent.id] ?? []), at] }, result: null };
      }, null);
      // A link in a notice is shown, never linked: what the model wrote can be steered by what it read.
      await healthAlerts?.tell?.({ key: `agent.important:${agent.id}`, title: neutralizeLinks(`${agent.name}: ${run.flags.notify.title}`), message: neutralizeLinks(run.flags.notify.message), priority: "high" });
      await notices.noteTold(agent.id, run.flags.notify);
    } catch { /* an undelivered notice is kept by the ledger or shown on the page; never fatal */ }
  }

  // ---- what the pages read ----

  /**
   * The module's settings as `person` may see them. Where the agents learn from - the owner's folder,
   * the SearXNG address, the connectors' credential names and Slack channels - is for the owner and
   * operators, who set and use them; a viewer, who sees the Agents page to ask, is not shown them
   * (2026-10 sweep 2).
   */
  function presentModule(person) {
    const settings = moduleSettings();
    const sources = roleAtLeast(person?.role, "operator") ? {
      webSearch: { enabled: settings.webSearch?.enabled === true, endpoint: settings.webSearch?.endpoint ?? null },
      folder: { enabled: settings.folder?.enabled === true, path: settings.folder?.path ?? null },
      connectors: {
        notion: { enabled: settings.connectors?.notion?.enabled === true, credential: settings.connectors?.notion?.credential ?? null },
        slack: { enabled: settings.connectors?.slack?.enabled === true, credential: settings.connectors?.slack?.credential ?? null, channels: settings.connectors?.slack?.channels ?? [] },
      },
    } : {};
    return {
      enabled: settings.enabled, paused: modulePaused(settings), pausedUntil: modulePaused(settings) ? settings.pausedUntil : null,
      killedAt: settings.killedAt, quietHours: settings.quietHours, inQuietHours: inQuietHours(now(), settings.quietHours), notify: settings.notify !== false,
      budget: moduleBudget(), embeddings: settings.embeddings !== false,
      raiseCeiling: { ...defaultModuleSettings.raiseCeiling, ...(settings.raiseCeiling ?? {}) },
      // M45.7: whether the nightly evaluation compares the routes.
      evaluation: { compareNightly: settings.evaluation?.compareNightly === true },
      // M40: processors while someone waits and in the background, this machine's ceiling, and what is set now.
      cores: { ...effectiveCores(settings.cores, { processors }), processors, physical: physical ?? null, limits: coreLimits, now: cpuNow() },
      ...sources,
    };
  }

  function presentAgent(caller, agent, { detail = false, module = null } = {}) {
    const budget = budgetOf(agent, module);
    const active = store.activeRuns().filter((run) => run.agentId === agent.id);
    const last = store.listRuns({ agentId: agent.id, limit: 10 }).find((run) => finishedStates.has(run.state) && canSeeRun(caller, run, agent));
    // Its last fourteen runs of work, oldest first, as a strip on its row (M67.2); not its evaluations.
    const work = store.listRuns({ agentId: agent.id, limit: 40, kinds: workKinds, states: [...finishedStates] }).filter((run) => canSeeRun(caller, run, agent)).slice(0, 14);
    const settings = moduleSettings();
    const status = !settings.enabled ? "off" : modulePaused(settings) ? "module-paused" : agentPaused(agent) ? "paused" : active.some((run) => run.state === "running") ? "running" : active.some((run) => run.state === "queued") ? "queued" : "idle";
    const spec = agent.spec;
    const summary = {
      id: agent.id, name: agent.name, template: agent.template, version: agent.version, purpose: spec.purpose,
      paused: agentPaused(agent), pausedUntil: agentPaused(agent) ? agent.pausedUntil : null, status,
      canEdit: canEdit(caller, agent), canAsk: canAsk(caller, agent) && status !== "off", createdAt: agent.createdAt, updatedAt: agent.updatedAt,
      lastRun: last ? { id: last.id, kind: last.kind, state: last.state, finishedAt: last.finishedAt } : null,
      recent: work.map((run) => ({ id: run.id, kind: run.kind, state: run.state, finishedAt: run.finishedAt, stoppedAt: stoppedAt(run.flags) })).reverse(),
      nextRunAt: spec.triggers?.schedule ? agent.nextRunAt : null,
      waitsForQuietHours: Boolean(spec.triggers?.schedule?.quietHours),
      budgetToday: { runsUsed: budget.runsUsed, runsPerDay: spec.budget.runsPerDay, modelSecondsUsed: Math.round(budget.modelMsUsed / 1000), modelSecondsPerDay: spec.budget.modelSecondsPerDay, tokensUsed: budget.tokensUsed },
      toolsOn: Object.values(spec.tools).filter((permission) => permission !== "off").length,
      triggers: { ask: spec.triggers.ask, schedule: spec.triggers.schedule, events: spec.triggers.events },
      audience: spec.audience,
    };
    // Its latest evaluation score and whether it dropped (M40), for the owner and operators; and how
    // its runs ended this week, so the row says whether it has been doing its job (audit Q3.1).
    if (caller.role !== "viewer") {
      // Made and left as it was (M67.2): one version and no work ever, queued or done, which its row
      // offers to delete. Three untouched "New agent" rows stood on the owner's server.
      if (summary.canEdit && agent.version === 1 && !store.listRuns({ agentId: agent.id, limit: 1, kinds: workKinds }).length) summary.neverSetUp = true;
      const ended = store.runStatesSince(agent.id, new Date(now().getTime() - 7 * 86_400_000).toISOString());
      summary.week = { answered: ended.completed ?? 0, factsOnly: ended.degraded ?? 0, failed: (ended.failed ?? 0) + (ended.timeout ?? 0) + (ended.killed ?? 0) + (ended.interrupted ?? 0) };
      const history = historyOf(store.listEvalRuns(agent.id, 6));
      if (history.length) summary.accuracy = { score: history.at(-1).score, at: history.at(-1).at, dropped: Boolean(accuracyDrop(history)) };
    }
    if (!detail || caller.role === "viewer") return summary;
    return {
      // The findings switches as the server reads them, so the form never guesses a template's default (code audit item 10).
      ...summary, spec: { ...spec, sharing: sharingFor(agent) }, versions: store.listVersions(agent.id).map((version) => ({ ...version, createdBy: ownActor(caller, version.createdBy) })), createdBy: ownActor(caller, agent.createdBy),
      prompt: systemMessage(spec, { specialists: specialistsFor(spec, store.listAgents(), agent.id), chat: chat.promptConnection() }),
      warnings: scopeWarnings(spec),
      // Each limit against what its last runs used (M67.2), and the context those runs filled.
      use: limitUse(work),
      webhook: { enabled: Boolean(spec.triggers?.webhook), minted: Boolean(agent.webhookHash) },
      specialists: specialistsFor(spec, store.listAgents(), agent.id).map(({ id, name }) => ({ id, name })),
      // M69: what its template changed that its maker changed too, field by field, for the maker to settle.
      behindTemplate: summary.canEdit ? templateSync.changesOf(agent) : [],
      parameters: agent.template ? templateSync.parametersOf(agent) : {},
    };
  }

  const agentNameOf = (agentId) => (agentId === memoryIndexAgentId ? "Memory index" : agentId === imageDescribeAgentId ? "Image describer" : store.getAgent(agentId, { includeDeleted: true })?.name ?? "A deleted agent");

  function presentRun(caller, run, { steps = null, tree = false } = {}) {
    const feedback = store.getFeedback(run.id);
    const root = run.rootRunId ?? run.id;
    return {
      id: run.id, agentId: run.agentId, agentName: agentNameOf(run.agentId), version: run.version, kind: run.kind, trigger: run.trigger,
      question: run.question, state: run.state, reason: run.reason, readRole: run.readRole,
      queuedAt: run.queuedAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
      answer: run.answer, outputKind: run.outputKind, usage: run.usage, flags: run.flags, eval: run.eval,
      requestedBy: caller.role === "owner" || run.requestedBy === caller.id ? run.requestedBy : null,
      // Asked by this person, which `requestedBy` cannot say to the owner, who is given everyone's (M108).
      mine: Boolean(run.requestedBy) && run.requestedBy === caller.id,
      parentRunId: run.parentRunId, rootRunId: root, depth: run.depth ?? 0,
      feedback: feedback ? { verdict: feedback.verdict, note: feedback.note, mine: feedback.givenBy === caller.id } : null,
      proposals: store.listProposalsForRun(run.id).map((proposal) => presentProposal(caller, proposal)),
      // M45.6: the plan it made, step by step.
      ...(run.flags?.planId ? { plan: presentPlan(store.getPlan(run.flags.planId)) } : {}),
      ...(steps ? { steps } : {}),
      // An orchestrated request is one tree: every run under the same root, as the person may see them.
      ...(tree ? { tree: treeOf(store.listTree(root).filter((entry) => canSeeRun(caller, entry)), agentNameOf) } : {}),
    };
  }

  /** The jobs a card's decision staged, as a person may see them (M29.4's rule, M50): the owner's all, anyone else their own. */
  function visibleJobIds(caller, jobIds) {
    if (!Array.isArray(jobIds) || caller.role === "owner" || typeof state.getJob !== "function") return jobIds;
    return jobIds.filter((id) => state.getJob(id)?.createdBy === caller.id);
  }

  /** A limit card's raise as this person is offered it (M67.2): only to whoever may edit the agent, and only while it still raises the limit. */
  function cardRaise(caller, proposal, agent) {
    const raise = proposal.flags?.raise;
    if (proposal.state !== "open" || !raise || !agent || agent.deletedAt || !canEdit(caller, agent)) return null;
    const ceiling = typeof raise.field === "string" && Object.hasOwn(budgetCeilings, raise.field) ? budgetCeilings[raise.field] : null;
    const current = ceiling ? agent.spec.budget?.[raise.field] : null;
    return typeof current === "number" && Number.isInteger(raise.to) && raise.to <= ceiling.max && current < raise.to ? { field: raise.field, from: current, to: raise.to } : null;
  }

  function presentProposal(caller, read) {
    // Settled as it is read: a step approved where nothing told the card is counted here (sweep 3).
    const proposal = settleProposal(read);
    const agent = proposal.agentId ? store.getAgent(proposal.agentId, { includeDeleted: true }) : null;
    return { ...proposal, raise: cardRaise(caller, proposal, agent), jobIds: visibleJobIds(caller, proposal.jobIds), steps: proposal.steps.map((step) => presentStep(caller, step)), agentName: agent?.name ?? (proposal.source === "runtime" ? "BoxPilot" : "A deleted agent"), requestedBy: ownActor(caller, proposal.requestedBy), decidedBy: ownActor(caller, proposal.decidedBy) };
  }

  function overview(caller) {
    const person = personOf(caller);
    // One reading of every agent's day for the whole list (M48.5): it scanned the day's runs once per agent, every 5 s while anything ran.
    const module = moduleBudget();
    const agents = store.listAgents().filter((agent) => person.role !== "viewer" || canAsk(person, agent)).map((agent) => presentAgent(person, agent, { module }));
    const { queued, running } = queueCounts();
    return {
      module: presentModule(person),
      runner: runnerStatus(),
      agents,
      queue: { queued, running, dropped: droppedRuns },
      cardsWaiting: person.role === "viewer" ? 0 : store.listProposals().filter((proposal) => canSeeProposal(person, proposal)).length,
      can: { create: ["owner", "operator"].includes(person.role), configure: person.role === "owner", pause: ["owner", "operator"].includes(person.role) },
    };
  }

  async function catalog() {
    // Each template's app, read once for all of them (M110): the Builder says when it is missing. A
    // template that asks which app (M69) has each of its choices read, and its needs follow the choice.
    const choiceApps = (template) => (template.parameters ?? []).filter((parameter) => parameter.kind === "app").flatMap((parameter) => parameter.choices.map((choice) => choice.id));
    const apps = [...new Set(agentTemplates.flatMap((template) => (template.parameters?.length ? choiceApps(template) : [template.needs?.app])).filter(Boolean))];
    const present = new Map(await Promise.all(apps.map(async (app) => /** @type {[string, boolean | null]} */ ([app, await appNeeds.present(app)]))));
    const parametersOf = (template) => (template.parameters ?? []).map((parameter) => ({
      id: parameter.id, kind: parameter.kind, label: parameter.label, default: parameter.default ?? null,
      ...(parameter.kind === "app" ? { choices: parameter.choices.map((choice) => ({ id: choice.id, name: choice.name, present: present.get(choice.id) ?? null })) } : {}),
    }));
    return {
      templates: agentTemplates.map((template) => {
        const { id, title, summary, spec, needs } = template;
        const fixed = needs && !template.parameters?.length;
        return { id, title, summary, spec, questions: templateQuestions[id] ?? [], parameters: parametersOf(template), needs: fixed ? { app: needs.app, title: needs.title, present: present.get(needs.app) ?? null } : null };
      }),
      tools: describeTools(),
      events: Object.entries(agentEvents).map(([id, title]) => ({ id, title })),
      limits: { budget: budgetCeilings, module: moduleBudgetCeilings },
      categories: toolCategories,
      outputFormats,
      memoryTiers,
      // M45.5: the operations an agent may be given leave to carry out, each with the most it may have.
      grantable: registry.list().filter((operation) => !grantProblem(operation, "ask")).map((operation) => ({ id: operation.id, title: operation.title, risk: operation.risk, most: grantProblem(operation, "run") ? "ask" : "run" })),
      // M111 (audit QoL 2.1): the Builder's operations are picked by name (its apps, from the app catalog); typed
      // ids saved a typo silently as an id that matched nothing. A plan proposes what changes
      // something, never BoxPilot's own plumbing (validatePlan drops it).
      operations: registry.list().filter((operation) => !operation.internal && !operation.readOnly).map((operation) => ({ id: operation.id, title: operation.title, risk: operation.risk })),
    };
  }

  function getAgent(caller, agentId) {
    const person = personOf(caller);
    return presentAgent(person, agentFor(person, agentId), { detail: true });
  }

  /**
   * An agent's runs, newest first, as far as `caller` may see them. The owner sees every run, so no
   * more are read than asked for; anyone else sees some, so twice as many are read, and the rest
   * only when those do not fill the list (M48.8: it read two hundred for every list of thirty).
   */
  /**
   * @param {any} caller
   * @param {string} agentId
   * @param {{ limit?: number, before?: string | null, kinds?: string[] | null, text?: string | null }} [options]
   *   `before` pages back from a run the caller may see; `kinds` and `text` narrow the list (M107).
   */
  function listRuns(caller, agentId, { limit = 30, before = null, kinds = null, text = null } = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    const wanted = Math.max(1, Math.min(Number(limit) || 30, 200));
    const picked = (Array.isArray(kinds) ? kinds : []).filter((kind) => runKinds.has(kind));
    const words = typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    let cursor = null;
    if (before) {
      const from = store.getRun(String(before));
      if (!from || from.agentId !== agent.id || !canSeeRun(person, from, agent)) refuse(404, "There is no run with that id", "run_not_found");
      cursor = from.id;
    }
    // The owner sees every run and a viewer only their own, which the query says exactly; an
    // operator sees some of the rest, so twice as many are read, then more a batch at a time.
    const exact = person.role !== "operator";
    const query = { agentId: agent.id, ...(picked.length ? { kinds: picked } : {}), ...(words ? { text: words } : {}), ...(person.role === "viewer" ? { requestedBy: person.id } : {}) };
    const visible = [];
    let size = exact ? wanted : Math.min(wanted * 2, 200);
    for (let batch = 0; batch < 5 && visible.length < wanted; batch += 1) {
      const fetched = store.listRuns({ ...query, before: cursor, limit: size });
      visible.push(...fetched.filter((run) => canSeeRun(person, run, agent)));
      if (fetched.length < size) break;
      cursor = fetched.at(-1).id;
      size = 200;
    }
    return visible.slice(0, wanted).map((run) => presentRun(person, run));
  }

  function getRun(caller, runId) {
    const person = personOf(caller);
    const run = store.getRun(runId);
    if (!run || !canSeeRun(person, run)) refuse(404, "There is no run with that id", "run_not_found");
    return presentRun(person, run, { steps: store.listSteps(run.id), tree: true });
  }

  function listNotes(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    if (!canEdit(person, agent) && person.role !== "owner") refuse(403, "An agent's notes are for the owner and the person who made it", "forbidden");
    return ownNotes(agent.id, person.role, { limit: 100 }).map((note) => ({ ...note, stale: note.freshUntil ? Date.parse(note.freshUntil) < now().getTime() : false }));
  }

  /**
   * A note (a finding too) or an episode of `agent`, as far as `person` may read it: one learned by a
   * run that read more than they may is not there for them, to read, change, trust or forget
   * (2026-10 sweep 4: an operator who may change the agent read an owner's run's note back by
   * editing it with nothing, and could trust or forget it).
   */
  function readableItem(person, agent, kind, id) {
    const item = kind === "episode" ? store.listEpisodes(agent.id, { limit: 200 }).find((entry) => entry.id === String(id ?? "")) : store.getNote(agent.id, String(id ?? ""));
    return item && roleAtLeast(person.role, item.readRole) ? item : null;
  }

  function deleteNote(caller, agentId, noteId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    if (!readableItem(person, agent, "note", noteId) || !store.deleteNote(agent.id, noteId)) refuse(404, "There is no such note", "note_not_found");
    audit("agents.note.deleted", { actorId: person.id, subjectId: agent.id });
    return { deleted: true };
  }

  function glance(caller) {
    const person = personOf(caller);
    if (person.role === "viewer") refuse(403, "The digest and cards are for the owner and operators", "forbidden");
    const settings = moduleSettings();
    let digest = null;
    let digestTried = "";
    for (const agent of store.listAgents()) {
      const runs = store.listRuns({ agentId: agent.id, limit: 30 }).filter((entry) => entry.outputKind === "digest" && ["completed", "degraded"].includes(entry.state) && canSeeRun(person, entry, agent));
      const newest = runs[0];
      if (!newest || (digest && newest.finishedAt <= digestTried)) continue;
      // M58: a morning the model did not finish shows the last digest it did write, and says so;
      // only an agent that never wrote one shows the facts BoxPilot composed without its words.
      const good = runs.find((entry) => entry.state === "completed" && !entry.flags?.fallback);
      const shown = good ?? newest;
      const excerpt = composeDigest({ answer: shown.answer, fallback: Boolean(shown.flags?.fallback), steps: store.listSteps(shown.id), cards: store.listProposalsForRun(shown.id) });
      digestTried = newest.finishedAt;
      digest = {
        agentId: agent.id, agentName: agent.name, runId: shown.id, at: shown.finishedAt, excerpt: clip(excerpt || shown.answer || "", 1_200), state: shown.state,
        missed: good && newest.id !== good.id ? { runId: newest.id, at: newest.finishedAt, why: missedWords(newest.flags ?? {}) } : null,
      };
    }
    // queued: runs waiting for the runner, so Home and Ops can say what a stopped runner holds up.
    // killedAt, so they say "Stopped" after the kill switch; digestWriters, so an empty digest line
    // names who writes one, or that none does (audit 2026-12-03 usability 1.1, 1.2).
    const digestWriters = store.listAgents().filter((agent) => agent.spec?.outputs?.digest === true).map((agent) => agent.name);
    return { enabled: settings.enabled, paused: modulePaused(settings), killedAt: settings.killedAt ?? null, runnerOnline: runnerOnline(), queued: queueCounts().queued, digest, digestWriters, cardsWaiting: store.listProposals().filter((proposal) => canSeeProposal(person, proposal)).length };
  }

  /** Why a digest run left no digest of the model's own, in the words the glance uses after "because". */
  function missedWords(flags) {
    if (flags.degraded === "timeout") return "the model took too long";
    if (flags.degraded === "budget") return "the agents' model time for the day ran out";
    if (flags.degraded === "model-unavailable" || flags.degraded === "no-model") return "the model could not be started";
    if (flags.limitReached) return "it reached a limit before it finished";
    return "the model did not finish";
  }

  function usage(caller) {
    const person = personOf(caller);
    // A viewer sees the agents they may ask, as the overview lists them (2026-10 sweep 2).
    const perAgent = store.listAgents().filter((agent) => person.role !== "viewer" || canAsk(person, agent)).map((agent) => {
      const used = usedToday(agent.id);
      return { agentId: agent.id, name: agent.name, runs: used.runs, runsPerDay: agent.spec.budget.runsPerDay, modelSeconds: Math.round(used.modelMs / 1000), modelSecondsPerDay: agent.spec.budget.modelSecondsPerDay, tokens: used.tokens };
    });
    const { queued, running } = queueCounts();
    return {
      runner: runnerStatus(),
      caps: capsNow(),
      // The model's measured speed on this server: { promptPerSecond, generatePerSecond, model, threads, measuredAt }, or null.
      modelSpeed: modelSpeed(),
      today: { runs: perAgent.reduce((sum, entry) => sum + entry.runs, 0), modelSeconds: perAgent.reduce((sum, entry) => sum + entry.modelSeconds, 0), tokens: perAgent.reduce((sum, entry) => sum + entry.tokens, 0), perAgent },
      // M44: this week, the runs a supervisor did not start because a specialist's finding answered,
      // and the answers that cited another agent's finding.
      findings: { days: 7, ...store.findingsUseSince(new Date(now().getTime() - 7 * 86_400_000).toISOString()) },
      // M48.6: the local model's context, and how many runs this week answered early because what they read filled it.
      context: { tokens: runtimeSettings().contextTokens ?? null, days: 7, limitedRuns: store.countRunsWithLimit("context", new Date(now().getTime() - 7 * 86_400_000).toISOString()) },
      queue: { queued, running, dropped: droppedRuns },
      module: presentModule(person),
    };
  }

  // ---- budgets that follow the work (M48.6) ----

  /**
   * Budgets that follow the work (M48.6): a scheduled run that ran out of tokens, steps or time, as
   * the one before it did, has a budget its work has outgrown. The field rises to its template's
   * when lower, once, with a version note. At or above the template's, it rises a step at a time
   * (as a limit card raises it) up to the most the owner set once on the Usage tab (M58), and with no
   * such figure is left to the owner (the Build tab says what to raise). The owner's Steve ran out of tokens every morning
   * on a budget from M43 the template had long outgrown. An answer the model server cut short (the
   * limits "answer" and "time") ran out of none of the three, and raises nothing: read as tokens,
   * two such runs took an agent's tokens a run from 32,000 to 64,000 (M66).
   */
  function followTheWork(run, { limit, degraded }) {
    try {
      const agent = store.getAgent(run.agentId);
      if (!agent || agentPaused(agent)) return;
      const template = agent.template ? templateById(agent.template) : null;
      const field = limit === "tokens" ? "tokensPerRun" : limit === "steps" || limit === "toolCalls" ? "stepsPerRun" : degraded === "timeout" ? "runSeconds" : null;
      if (!field) return;
      const previous = store.listRuns({ agentId: agent.id, limit: 12 }).filter((entry) => entry.kind === "schedule" && entry.id !== run.id && finishedStates.has(entry.state))[0];
      const sameWall = previous && (previous.flags?.limit === limit || (degraded === "timeout" && previous.flags?.degraded === "timeout"));
      if (!sameWall) return;
      const current = agent.spec.budget?.[field] ?? 0;
      const templates = template?.spec.budget?.[field] ?? 0;
      // M58: past the template, a step at a time (as a limit card raises), never past the owner's ceiling.
      const ceiling = moduleSettings().raiseCeiling?.[field];
      const target = current < templates ? templates : Number.isInteger(ceiling) && current < ceiling ? Math.min(ceiling, budgetRaise(field, current) ?? ceiling) : null;
      if (target === null || !(current < target)) return;
      const whose = current < templates ? "the template's" : "within the most you set on the Usage tab";
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, budget: { ...agent.spec.budget, [field]: target }, sharing: sharingFor(agent) }); } catch { return; }
      const words = { tokensPerRun: "reading room (tokens a run)", stepsPerRun: "tool rounds a run", runSeconds: "time limit (seconds a run)" }[field];
      const version = store.addVersion(agent.id, { spec, note: `BoxPilot raised its ${words} from ${current} to ${target}, ${whose}: its last two scheduled runs ran out`, createdBy: null, nextRunAt: agent.nextRunAt ?? nextRunFor(spec) });
      if (version) audit("agents.updated", { subjectId: agent.id, details: { version, fields: [`budget.${field}`], by: "boxpilot", reason: "limit", ...(current < templates ? {} : { past: "template" }) } });
    } catch (error) { loopLog("agents.budget-raise")(error); /* a budget is a help, never a reason for a finish to fail */ }
  }

  // The parts of the service kept in modules of their own, each handed what it uses from here: made
  // last, once everything they are handed exists.

  // ---- the injection flag goes where the text came from (2026-10 sweeps 2 to 5), taint.mjs ----
  const { flagInjection, flaggedBy, itemReach, learnedBelow, nearest, newsIn, noteHopFor, noteItem, noteWarned, originsOf, rememberedDetail, rememberedFlag, rememberedWhy, runHop, runReach, unwarn, wordsHeld, writerTrusted } = createAgentTaint({
    store, state, now, emit, makerOf,
  });

  // ---- the runner's calls on a run: its lease, heartbeat and steps, run-calls.mjs ----
  const { heldRun, runnerHeartbeat, runnerSteps } = createAgentRunCalls({
    store, limits, now, redact, emit, noteRunner, moduleSettings, modulePaused, agentPaused, offeredTools, runEnded,
  });

  // ---- runs on Claude (M45.3), cloud-runs.mjs ----
  const { cloudRuns, houseNamesAll, claimedModel, claudeAllowed, runnerModel } = createCloudRuns({
    state, store, cloud, houseNamesFor, redact, emit, runtimeClaim, runtimeSettings, heldRun, followUpOf,
  });

  // ---- examples: the work a person approved (M46), examples.mjs ----
  const { rememberExample, rememberProposal, seedAgentExamples, syncSeeds, exampleCandidates, examplesOf, exportExamples, forgetExample } = createAgentExamples({
    store, limits, now, audit, redact, personOf, agentFor, canEdit, embedModelName, houseNamesAll,
    // Made below, read only when an owner exports: the questions it is graded on stay out (M70).
    evaluationQuestions: (agent) => evaluationQuestionsOf(agent),
  });

  // ---- findings offered to runs and left by them (M44, ADR-012), findings-service.mjs ----
  const { usableFindings, runGoesToCloud, findingAge, offerFindings, runnerFindings, findingReadsLikeInstruction, offeredFindings, findingForHandoff, rememberFinding } = createAgentFindings({
    store, state, limits, now, audit, redact, emit, cloudRuns, heldRun, flagInjection, makerOf, sharingFor, withVectors, embedModelName, rememberExample,
  });

  // ---- documents, knowledge sources, and the index and describe runs, library.mjs ----
  const { chunksOf, pendingEmbeddings, runnerVectors, queueIndexing, queueDescribing, indexPayload, describePayload, finishIndex, finishDescribe, uploadDocument, syncFolder, syncFolderNow, ingestConnector, reindexMemory, setKnowledgeSources, knowledgeState, addDocument, removeDocument, toggleDocument, pinDocument, relearn } = createAgentLibrary({
    store, state, limits, now, audit, redact, wake, personOf, agentFor, canEdit, ownActor, knowledge, folderScan, moduleSettings, modulePaused, runtimeSettings, knowledgeSettings, moduleBudget, embedModelName, heldRun, runtimeClaim, runEnded, visionNow, presentModule, enqueueSystem,
    platformItems: platformEmbeddingItems,
  });

  // ---- acting under grants (M45.5, ADR-013) and plans (M45.6), acting.mjs ----
  const { mayAct, actable, actTool, proposeTool, holdFromActing, actFor, jobOutcome, actsSettled, dropUnapprovedActs, planFor, finishPlan, advancePlan, planRunEnded, planOutputs, cancelPlan, presentPlan } = createAgentActing({
    store, state, registry, jobs, now, audit, redact, wake, personOf, canSeeRun, moduleSettings, modulePaused, agentPaused,
  });

  // ---- evaluation (M40), evaluation.mjs ----
  const { normalizeQuestions, getEvaluation, setEvaluation, runEvaluation, historyOf, accuracyDrop, nightlyModelMs, queueNightlyEvaluation, gradeEvalRun, evaluationQuestionsOf } = createAgentEvaluation({
    store, state, limits, now, audit, wake, tools, inventory, helper, cloud, personOf, agentFor, ownActor, canEdit, moduleSettings, modulePaused, agentPaused, claudeAllowed, queueCounts, budgetOf, moduleBudget, embedModelName, rememberExample,
  });

  // ---- agents: create, edit, versions; feedback; export and import; webhooks, agent-admin.mjs ----
  const { createAgent, updateAgent, rollbackAgent, deleteAgent, versionDetail, nextRunFor, giveFeedback, exportAgent, importAgent, mintAgentWebhook, clearAgentWebhook, fireAgentWebhook, agentsRaisedByOperators, lowerRaisedModel } = createAgentAdmin({
    store, registry, cloud, limits, now, audit, redact, productVersion, personOf, agentFor, canEdit, canSeeRun, ownActor, presentAgent, runEnded, enqueueSystem, sharingFor, seedAgentExamples, normalizeQuestions, rememberExample,
    accountOf: (id) => { const account = state.findOwnerById?.(id); return account ? { username: account.username, role: account.role } : null; },
  });

  // ---- a card's steps and the jobs staged for them (2026-10 sweep 3), card-steps.mjs ----
  const { listProposals, decideProposal, presentStep, stepTaken, settleProposal, stageProposalStep, getProposal, raiseLimit } = createCardSteps({
    store, state, registry, audit, personOf, canSeeProposal, presentProposal, rememberProposal, updateAgent, sharingFor,
  });

  // ---- the team chat (M38), team-chat.mjs ----
  const { zulipState, zulipPollNow, setZulipPeople, feedbackFromChat, askFromChat } = createTeamChat({
    state, store, helper, chat, audit, personOf, canAsk, agentPaused, makerOf, startRun, giveFeedback,
  });

  // ---- the app a watcher's schedule waits for (M110), app-needs.mjs ----
  const appNeeds = createAppNeeds({ whereRuns: (name) => tools.whereRuns(name), now, audit, parametersOf: (agent) => templateSync.parametersOf(agent) });

  // ---- each agent beside the template it was made from (M69), template-sync.mjs ----
  const templateSync = createTemplateSync({
    store, audit, personOf, agentFor, presentAgent, nextRunFor, sharingFor,
    logFailure: (key, error) => loopLog(`agents.template-sync.${key}`)(error),
  });

  // ---- one-time changes to saved agents, at startup, migrations.mjs ----
  const { migrateDefaults } = createAgentMigrations({
    store, state, now, audit, nextRunFor, sharingFor, seedAgentExamples,
    logFailure: (key, error) => loopLog(`agents.migrations.${key}`)(error),
  });

  // ---- the runner's key, runner-key.mjs ----
  const { ensureRunnerToken, verifyRunnerToken } = createRunnerKey({
    state, now, audit, tokenPath,
  });

  // ---- the module switch, pauses and the kill switch, switch.mjs ----
  const { saveModule, pauseModule, resumeModule, killSwitch, pauseAgent, resumeAgent } = createAgentSwitch({
    store, state, now, audit, wake, personOf, agentFor, moduleSettings, runtimeSettings, presentModule, presentAgent, runEnded, dropUnapprovedActs, finishPlan, setKnowledgeSources, ensureRunnerToken, settleCpu, processors, loopLog,
    // The runner's next heartbeat after the kill switch tells it to stop its model.
    askModelStop: () => { stopModelRequested = true; },
  });

  // ---- asking about a run, a card or a job, and sending an answer to the owner, answers.mjs ----
  const { aboutOf, sendToOwner } = createAgentAnswers({
    store, state, now, audit, redact, limits, personOf, canSeeRun, canSeeProposal, agentNameOf, runHop, flaggedBy, presentProposal,
  });

  // ---- a plan proposed again, open cards named to a scheduled run, the daily notice, card-reach.mjs ----
  const { keepRepeat, dismissedRepeat, openCardsFor, dismissedCardsFor, tellCardsWaiting } = createCardReach({
    store, state, now, audit, limits, healthAlerts, agentNameOf,
    notifyOn: () => moduleSettings().notify !== false,
  });

  // ---- cards whose reason is gone, card-closing.mjs ----
  const { onRound: closeSettledCards, recheck: recheckCards, alertFlags } = createCardClosing({
    store, state, now, audit, limits, stepTaken,
    checkSteps: async (proposal) => checkPlan(proposal.steps, { registry, role: proposal.forRole, secretEnvNamesFor, allowed: "*", asked: Boolean(proposal.requestedBy), here: await namesHere() }),
  });

  // ---- what an agent may tell the owner, notices.mjs ----
  const notices = createAgentNotices({
    state, now, limits,
    installedApps: async () => ((await tools.readApps())?.applications ?? []).filter((app) => app?.installed).map((app) => String(app.id)),
    readsOf: (runId) => store.listSteps(runId).filter((step) => step.kind === "tool" && step.state === "done").map((step, index) => ({ id: `R${index + 1}`, title: step.name, text: step.output ?? "" })),
    doubted: (runId) => store.listSteps(runId).some((step) => step.kind === "notify" && step.flags?.mismatch),
  });

  // ---- memory, as the owner sees and edits it, memory-tab.mjs ----
  const { memoryOf, ownConversation, docsOf, editMemory, forgetMemory } = createAgentMemoryTab({
    store, state, now, audit, redact, personOf, agentFor, canEdit, moduleSettings, runtimeSettings, embedModelName, ownNotes, stale, readableItem, sharingFor, presentFinding, usableFindings, pendingEmbeddings, itemReach, noteHopFor, noteItem, unwarn, wordsHeld,
  });

  // ---- the runtime: what runs the model, runtime-state.mjs ----
  const { runtimeState, noteRuntimeInstalled, useModel, checkForNewerModel } = createAgentRuntime({
    state, store, now, audit, personOf, helper, registry, fetchJson, secretEnvNamesFor, moduleSettings, runtimeSettings, runnerStatus, capsNow, measuredSpeedOf,
  });

  return {
    // people
    overview, catalog, getAgent, createAgent, updateAgent, rollbackAgent, deleteAgent, versionDetail, agentsRaisedByOperators, lowerRaisedModel,
    settleTemplate: templateSync.settleTemplate, syncTemplates: templateSync.sync,
    pauseAgent, resumeAgent, pauseModule, resumeModule, killSwitch, saveModule,
    startRun, cancelRun, listRuns, getRun, subscribeRun, sendToOwner, ownConversation,
    listNotes, deleteNote, listProposals, decideProposal, getProposal, stageProposalStep, raiseLimit, glance, usage,
    memoryOf, docsOf, editMemory, forgetMemory, giveFeedback, exportAgent, importAgent,
    examplesOf, forgetExample, exportExamples,
    mintAgentWebhook, clearAgentWebhook, fireAgentWebhook,
    knowledgeState, addDocument, uploadDocument, removeDocument, toggleDocument, pinDocument, relearn, reindexMemory, syncFolderNow,
    ingestConnector,
    getEvaluation, setEvaluation, runEvaluation,
    // the team chat (M38)
    zulipState, zulipPollNow, setZulipPeople,
    zulipConnected: (result, options) => chat.connected(result, options),
    zulipDisconnected: (options) => chat.disconnected(options),
    chat,
    runtimeState, checkForNewerModel,
    useModel,
    noteRuntimeInstalled,
    currentModel: () => { const runtime = runtimeSettings(); return `${runtime.repo}/${runtime.file}`; },
    // the runner
    runnerHello, runnerNext, runnerHeartbeat, runnerSteps, runnerTool, runnerFinish, runnerVectors, runnerModel, runnerFindings,
    runnerUsage: (runnerId, value) => { noteRunner(runnerId, value?.usage ?? null, value?.hostBusy); return runnerAdvice(); },
    runnerAdvice,
    verifyRunnerToken, ensureRunnerToken,
    // background
    start, tick, recoverAtStartup, migrateDefaults, onJob, onHealthRound, moduleSettings, runtimeSettings, cancelPlan,
    get limits() { return limits; },
  };

  /**
   * What the runner should do with its model while nothing is claimed: stop it now after the kill
   * switch, and whenever Agents are off or paused, rather than waiting for it to idle out.
   */
  function runnerAdvice() {
    const settings = moduleSettings();
    const stopModel = stopModelRequested || !settings.enabled || modulePaused(settings);
    stopModelRequested = false;
    return { stopModel, enabled: settings.enabled, paused: modulePaused(settings) };
  }

  // ---- background ----

  /** At startup: a run that was going when BoxPilot stopped is marked, not retried. */
  function recoverAtStartup() {
    let count = 0;
    for (const run of store.activeRuns().filter((entry) => entry.state === "running")) {
      const ended = store.finishRun(run.id, { state: "interrupted", reason: "BoxPilot restarted while this run was going. It was not tried again." });
      if (ended) { count += 1; runEnded(ended); }
    }
    // A job or a hand-off that ended while BoxPilot was stopped told nobody: the runs that wait for
    // one are looked at again (audit 2026-12-23), oldest first, so a specialist's own goes before its supervisor's.
    const dayAgo = now().getTime() - 86_400_000;
    for (const run of store.listRuns({ states: ["completed", "degraded"], limit: 200 }).reverse()) {
      if (run.kind !== "continue" && !run.flags?.continued && Date.parse(run.finishedAt ?? run.queuedAt) > dayAgo) continueSupervisor(run.id);
    }
    // Plans carry on from their last checkpoint (M45.6): nothing about them was only in memory.
    for (const plan of store.openPlans()) void advancePlan(plan.id).catch(loopLog("agents.plans"));
    return count;
  }

  /**
   * Every minute. Ticks are not held to one at a time: when one tick shared the one going, a single
   * read that never answered (a NAS's readdir, df in D-state) stopped every schedule, evaluation,
   * index and post for good (2026-10 sweep 2). Instead each read it waits on outside this process
   * has a time limit, and the one step two ticks must not take at once - starting the night's
   * evaluation - is held to one at a time itself.
   */
  async function tick() {
    const at = now();
    const settings = moduleSettings();
    if (settings.paused && !settings.killedAt && settings.pausedUntil && Date.parse(settings.pausedUntil) <= at.getTime()) {
      state.setSetting(agentsSettingKey, { ...settings, paused: false, pausedUntil: null, pausedBy: null }, { updatedBy: null });
      audit("agents.module.resumed", { details: { scheduled: true } });
    }
    for (const agent of store.listAgents()) {
      if (agent.paused && agent.pausedUntil && Date.parse(agent.pausedUntil) <= at.getTime()) store.setPaused(agent.id, false);
      const schedule = agent.spec.triggers?.schedule;
      if (!schedule) continue;
      if (!agent.nextRunAt) { store.setNextRun(agent.id, nextScheduledRun(schedule, at)?.toISOString() ?? null); continue; }
      if (Date.parse(agent.nextRunAt) > at.getTime()) continue;
      // Its app is not on this server: it moves on to its next time without a run (M110).
      if (await appNeeds.scheduleWaits(agent).catch(() => null)) { store.setNextRun(agent.id, nextScheduledRun(schedule, at)?.toISOString() ?? null); continue; }
      const queued = enqueueSystem(store.getAgent(agent.id), "schedule", { title: "Its schedule", quietHours: schedule.quietHours });
      // No room in the queue: it stays due, and goes at the next tick with room. Queued, refused
      // with a reason, paused or already waiting, it moves on to its next time (2026-10 sweep 2).
      if (queued.skipped !== "queue-full") store.setNextRun(agent.id, nextScheduledRun(schedule, at)?.toISOString() ?? null);
    }
    expireLeases();
    // What waited too long ends here too, not only when a runner asks for work (sweep 3): with the
    // runner down, a question waited for good, and its person was told "already waiting" by every
    // agent - and one asked in Zulip could not cancel it. Each ends as a cancel does, said in chat.
    for (const run of store.activeRuns().filter((entry) => entry.state === "queued" && waitedTooLong(entry, at, settings.quietHours))) {
      runEnded(store.finishRun(run.id, { state: "cancelled", reason: tooLongReason }));
    }
    store.expireProposals(at);
    if (settings.enabled) await recheckCards().catch(loopLog("agents.cards"));
    // Cards no person asked for, said once a day, never in the agents' quiet hours: a schedule runs
    // there, and its card is told of when the owner is up (M108).
    if (settings.enabled && !inQuietHours(at, settings.quietHours)) await tellCardsWaiting().catch(loopLog("agents.cards"));
    // What an agent staged that no one approved within the hour is dropped (ADR-013).
    dropUnapprovedActs();
    // Plans go on (M45.6): past their day they end, and after a pause they pick up where they were.
    for (const plan of store.openPlans()) void advancePlan(plan.id).catch(loopLog("agents.plans"));
    if (at.getTime() - lastPrune > 86_400_000) { lastPrune = at.getTime(); try { store.prune({ at }); } catch { /* next day */ } }
    if (settings.enabled && at.getTime() - lastModelCheck > 86_400_000) { lastModelCheck = at.getTime(); await checkForNewerModel().catch(loopLog("agents.model-check")); }
    // Background work in quiet hours: the folder the owner named, then meaning search's index.
    if (settings.enabled && !modulePaused(settings) && inQuietHours(at, settings.quietHours)) {
      await syncFolder().catch(loopLog("agents.folder"));
      queueIndexing();
      queueDescribing();
      // Each agent's evaluation, once a night, within the budgets (M40).
      await queueNightlyEvaluation().catch(loopLog("agents.evaluation"));
    }
    // The team chat: what waits is sent, and #agent-files is read every few minutes (M38).
    await chat.tick().catch(loopLog("agents.chat"));
    // A raise nobody needs any more (a run that timed out, was cancelled or was killed) goes (M40).
    await settleCpu().catch(loopLog("agents.cpu"));
    wake();
  }

  /** Whether this agent was already started for this very alert today: gone and back, it is not news to it. */
  function sawAlert(agentId, subject, at) {
    return store.listRuns({ agentId, kind: "event", limit: 50 })
      .some((run) => !["refused", "cancelled"].includes(run.state) && run.trigger?.subject === subject && at.getTime() - Date.parse(run.queuedAt) < limits.sameAlertMs);
  }

  /** @param {string} family @param {{ title: string, subject?: string }} trigger `subject`: what it is about - an alert's key, a part of the server. */
  function onEvent(family, trigger) {
    const at = now();
    for (const agent of store.listAgents()) {
      if (!agent.spec.triggers?.events?.includes(family)) continue;
      // A change to another part of the server is not the one it was just started for (its page would
      // stay wrong until Saturday); any other family is one look at the whole server.
      const cooldownKey = family === "server.changed" && trigger.subject ? `${family}:${trigger.subject}` : family;
      const last = agent.events?.[cooldownKey];
      if (last && at.getTime() - Date.parse(last) < limits.eventCooldownMs) continue;
      if (family === "health.alert" && trigger.subject && sawAlert(agent.id, trigger.subject, at)) continue;
      const queued = enqueueSystem(agent, "event", { event: family, title: clip(trigger.title, 200), ...(trigger.subject ? { subject: clip(trigger.subject, 200) } : {}) });
      if (queued.run && detectInjection(String(trigger.title ?? "")).suspected) flagInjection(queued.run.id, { hop: 0, detail: "The event that started it reads like an instruction." });
      if (queued.run || queued.refused) store.noteEvent(agent.id, cooldownKey, at.toISOString());
    }
  }

  /**
   * The part of the server a finished job changed, in the Documentation Writer's page words, for an
   * operation the runbook says makes it wrong (layoutOperations); null for any other. The Writer
   * rewrote all five pages every Saturday whether anything had changed or not (audit 2026-12-03 A1.2).
   */
  function changedPart(operationId) {
    if (!layoutOperations.includes(operationId)) return null;
    if (operationId === "system.hostname.set" || operationId === "host.snapshot.restore") return "Overview";
    if (operationId.startsWith("app.")) return "Apps";
    if (/^(firewall|tailscale|system\.web)\./.test(operationId)) return "Network";
    return "Storage and backups";
  }

  function onJob(job) {
    // A card's step approved anywhere (its dialog, a push, Activity, Today) may finish the card (sweep 3).
    if (job?.id && job.state !== "awaiting_approval") {
      // Settled again when the card is next read; said, so a card that never settles is seen.
      try { for (const proposal of store.listOpenProposalsForJob(job.id)) settleProposal(proposal); } catch (error) { loopLog("agents.cards")(error); }
    }
    // A job an agent staged has ended (M45.5): its run's follow-up, once its other jobs have too; or,
    // for a plan's step (M45.6), the plan's next step.
    if (job?.id && terminalJobStates.has(job.state)) {
      try {
        const staged = store.runForJob(job.id);
        if (staged?.planId) void advancePlan(staged.planId).catch(loopLog("agents.plans"));
        else if (staged?.runId) continueSupervisor(staged.runId);
      } catch (error) { loopLog("agents.follow-up")(error); }
    }
    const operationId = typeof job?.type === "string" && job.type.startsWith("op:") ? job.type.slice(3) : null;
    const part = job?.state === "completed" && operationId ? changedPart(operationId) : null;
    if (part) onEvent("server.changed", { title: `${job.title ?? operationId} finished: it changes ${part}.`, subject: part });
    if (job?.state !== "failed") return;
    onEvent("job.failed", { title: `A job failed: ${job.title ?? job.type ?? "a job"}` });
  }

  function onHealthRound({ active = [] } = {}) {
    try { closeSettledCards(); } catch (error) { loopLog("agents.cards")(error); }
    const now_ = new Set(active);
    if (previousAlerts === null) { previousAlerts = now_; return; }
    const ledger = state.getSetting?.("healthAlertsState", {}) ?? {};
    for (const key of now_) {
      if (previousAlerts.has(key)) continue;
      const family = key.split(":")[0];
      const title = ledger[key]?.title ?? family;
      if (family === "storage.mount.detached" || family === "storage.mount.readonly") onEvent("drive.dropped", { title });
      else onEvent("health.alert", { title, subject: key });
    }
    previousAlerts = now_;
  }

  function start({ subscribeJobs = null, afterRound = null } = {}) {
    recoverAtStartup();
    // A migration that throws leaves the agents as they were saved and is said, with its key (migrations.mjs).
    try { migrateDefaults(); } catch (error) { loopLog("agents.migrations")(error); }
    // After the hand-written migrations: an agent they brought up to its template starts from there.
    try { templateSync.sync(); } catch (error) { loopLog("agents.template-sync")(error); }
    try { for (const agent of store.listAgents()) if (agent.template) syncSeeds(agent); } catch (error) { loopLog("agents.seeds")(error); }
    const timer = setInterval(() => { void tick().catch(loopLog("agents")); }, limits.tickMs);
    timer.unref?.();
    const unsubscribeJobs = subscribeJobs ? subscribeJobs(onJob) : null;
    const unsubscribeRounds = afterRound ? afterRound(onHealthRound) : null;
    if (moduleSettings().enabled) void ensureRunnerToken().catch(loopLog("agents.runner-token"));
    // A raise from before a restart of BoxPilot is taken back now, not only by its timer (M40).
    if (moduleSettings().enabled) void settleCpu({ force: true }).catch(loopLog("agents.cpu"));
    return () => { clearInterval(timer); unsubscribeJobs?.(); unsubscribeRounds?.(); wake(); };
  }
}
