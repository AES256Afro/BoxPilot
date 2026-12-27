/**
 * The Agents section's client (M37): typed calls to /api/v1/agents and /api/v1/settings/agents.
 * The server decides who may do what; these only ask. Nothing here stages or runs an operation: a
 * card's steps go through the ordinary approval dialog (useOperation), like any other.
 */
import { readJson } from "../../http";
import { finishedRunStates } from "./format";
import type { RiskTier } from "../../ui";

export type ToolPermission = "auto" | "ask" | "off";
export type AgentStatus = "off" | "module-paused" | "paused" | "running" | "queued" | "idle";
export type RunState = "queued" | "running" | "completed" | "degraded" | "failed" | "cancelled" | "killed" | "interrupted" | "refused" | "timeout";
export type RunKind = "ask" | "manual" | "schedule" | "event" | "learn" | "eval" | "webhook" | "handoff" | "continue" | "index" | "describe";
export type Cadence = "hourly" | "every-6-hours" | "daily" | "weekly";

export interface ModuleBudget { runsUsed: number; runsPerDay: number; modelMsUsed: number; modelSecondsPerDay: number; modelMsLeft: number; refusal: string | null }
export interface Connectors { notion: { enabled: boolean; credential: string | null }; slack: { enabled: boolean; credential: string | null; channels: string[] } }
/** M40: processors while someone waits and in the background, this machine's ceiling, and what is set now. */
export interface Cores {
  waiting: number; background: number; ceiling: number; processors: number; physical: number | null; limits: { min: number; max: number; keepFree: number };
  now: { processors: number | null; burst: boolean; at: string | null; resetAt: string | null; error: { at: string; message: string } | null };
}
export interface RaiseCeiling { stepsPerRun: number | null; tokensPerRun: number | null; runSeconds: number | null }

export interface ModuleState {
  enabled: boolean; paused: boolean; pausedUntil: string | null; killedAt: string | null; quietHours: { start: string; end: string }; inQuietHours: boolean; notify: boolean;
  budget?: ModuleBudget; embeddings?: boolean; webSearch?: { enabled: boolean; endpoint: string | null }; folder?: { enabled: boolean; path: string | null }; connectors?: Connectors;
  cores?: Cores;
  /** M58: the most BoxPilot may raise an agent's own limits to, past its template; null is no further than the template. */
  raiseCeiling?: RaiseCeiling;
  /** M45.7: whether the nightly evaluation compares the routes. */
  evaluation?: { compareNightly: boolean };
}
export interface RunnerUsage { state: string; cpuPercent: number; memoryBytes: number; memoryPeakBytes: number | null; cpuQuotaPercent: number | null; memoryMaxBytes: number | null; throttledMs: number; modelLoaded: boolean; model: string | null; cgroup: boolean; readAt: string }
export interface RunnerStatus { online: boolean; lastSeenAt: string | null; version: string | null; startedAt: string | null; hostBusy: boolean; usage: RunnerUsage | null }
export interface Schedule { every: Cadence; minute: number; hour: number | null; weekday: number | null; quietHours: boolean }

export interface OutputField { name: string; description: string }
export interface AgentSpec {
  name: string;
  purpose: string;
  job: string;
  successCriteria: string[];
  prompt: { rules: string[]; steps: string[]; output: { format: "text" | "json"; fields: OutputField[]; style: string }; escalate: string[] };
  instructions: string;
  audience: Array<"owner" | "operator" | "viewer">;
  knowledge: Record<"docs" | "registry" | "catalog" | "notes" | "documents", boolean>;
  tools: Record<string, ToolPermission>;
  triggers: { ask: boolean; schedule: Schedule | null; events: string[]; webhook: boolean };
  budget: { runsPerDay: number; modelSecondsPerDay: number; stepsPerRun: number; tokensPerRun: number; runSeconds: number };
  /** chat (M38): each kind of output to its Zulip channel, on by default; saved before M38, absent. */
  outputs: { notes: boolean; digest: boolean; notify: "important" | "never"; proposals: boolean; chat?: ChatOutputs };
  memory: { enabled: boolean; freshDays: number; maxNotes: number; share: boolean; threads: boolean; turns: number; forEveryone?: boolean };
  /** M44: whether it shares its findings with the other agents, and uses theirs. Saved before M44, absent. */
  sharing?: { shareFindings: boolean; useFindings: boolean };
  escalation: { lowConfidence: boolean; limits: boolean; actions: boolean; risk: boolean };
  /** M45.5: `grants`, what it may carry out itself (Ask or Run), only when it has some. */
  allow: { apps: "*" | string[]; operations: "*" | string[]; grants?: Record<string, GrantLevel> };
  /** M45.3: which model runs it (M45.4: or "auto"), and what may leave this server when Claude does. Older agents have only `thinking`. */
  model: { thinking: boolean; route?: ModelRoute; dataPolicy?: "redacted" | "as-is"; claudeForViewers?: boolean; claudeReadsDocuments?: boolean };
  orchestration: { supervisor: boolean; delegates: "*" | string[]; maxDepth: number };
}

export interface AgentSummary {
  id: string;
  name: string;
  template: string | null;
  version: number;
  purpose: string;
  paused: boolean;
  pausedUntil: string | null;
  status: AgentStatus;
  canEdit: boolean;
  canAsk: boolean;
  createdAt: string;
  updatedAt: string;
  lastRun: { id: string; kind: RunKind; state: RunState; finishedAt: string | null } | null;
  /** M67.2: its last fourteen runs of work, oldest first, and the limit any stopped at. */
  recent?: RecentRun[];
  /** M67.2: made and left as it was, one version and no work; sent only to whoever may delete it. */
  neverSetUp?: boolean;
  nextRunAt: string | null;
  waitsForQuietHours: boolean;
  budgetToday: { runsUsed: number; runsPerDay: number; modelSecondsUsed: number; modelSecondsPerDay: number; tokensUsed: number };
  /** How its runs ended over the last seven days, evaluations left out; the owner's and operators' (audit Q3.1). */
  week?: { answered: number; factsOnly: number; failed: number };
  toolsOn: number;
  triggers: AgentSpec["triggers"];
  audience: AgentSpec["audience"];
  /** M40: its latest evaluation score and whether it dropped; the owner's and operators' only. */
  accuracy?: { score: number; at: string; dropped: boolean };
}

/** The limits a run has, by the field that sets each; "context" is the model's, this server's setting. */
export type LimitField = "runsPerDay" | "modelSecondsPerDay" | "stepsPerRun" | "tokensPerRun" | "runSeconds";
export interface RecentRun { id: string; kind: RunKind; state: RunState; finishedAt: string | null; stoppedAt: LimitField | "context" | null }
/** What its last runs used against a limit (M67.2): the most, the median, how many stopped there, of how many reported it. */
export interface LimitUse { most: number; typical: number; stopped: number; of: number }
export interface AgentUse { runs: number; stepsPerRun: LimitUse | null; tokensPerRun: LimitUse | null; runSeconds: LimitUse | null; context: (LimitUse & { size: number }) | null }
export interface AgentVersion { version: number; note: string | null; createdBy: string | null; createdAt: string }
export interface AgentDetail extends AgentSummary { spec: AgentSpec; versions: AgentVersion[]; createdBy: string | null; prompt: string; warnings: string[]; use?: AgentUse; webhook: { enabled: boolean; minted: boolean }; specialists: Array<{ id: string; name: string }>; behindTemplate?: TemplateChange[]; parameters?: Record<string, string> }
export type SpecChange = { field: string; before?: unknown; after?: unknown; lines?: Array<{ op: "keep" | "add" | "remove"; text: string }> };
export interface VersionDetail { version: AgentVersion & { spec: AgentSpec }; changes: SpecChange[]; againstCurrent: SpecChange[] }

export interface Overview {
  module: ModuleState;
  runner: RunnerStatus;
  agents: AgentSummary[];
  queue: { queued: number; running: number; dropped: number };
  cardsWaiting: number;
  can: { create: boolean; configure: boolean; pause: boolean };
}

export interface ToolInfo { id: string; fn: string; title: string; description: string; category: string; categoryTitle: string; role: "viewer" | "operator" | "owner"; cost: "cheap" | "moderate" | "heavy"; writes: string | null; defaultOff: boolean; params: Array<{ name: string; type: string; required: boolean; description: string }> }
export interface Question { id: string; question: string; expect: { fact?: string; includes?: string[] }; tool?: string; builtIn?: boolean }
/**
 * The app a template's agent watches (M110): `present` false when it is not on this server, null when
 * it could not be told. Its schedule waits while the app is absent. Older servers send none.
 */
export interface TemplateNeeds { app: string; title: string; present: boolean | null }
/** What a template asks when it is made (M69): the app it watches, the drive it reads. */
export interface TemplateParameter { id: string; kind: "app" | "drive"; label: string; default: string | null; choices?: Array<{ id: string; name: string; present: boolean | null }> }
export interface Template { id: string; title: string; summary: string; spec: AgentSpec; questions: Question[]; needs?: TemplateNeeds | null; parameters?: TemplateParameter[] }
/** A field its template changed that its maker changed too (M69), each side as lines. */
export interface TemplateChange { field: string; label: string; mine: string; template: string }
/** What an agent may do with one operation itself (M45.5): ask a person first, or run it at once (low risk only). */
export type GrantLevel = "ask" | "run";
export interface Grantable { id: string; title: string; risk: "low" | "medium"; most: GrantLevel }
export interface Catalog {
  /** M45.5: the operations an agent may be given leave to carry out. Older servers send none. */
  grantable?: Grantable[];
  templates: Template[]; tools: ToolInfo[]; events: Array<{ id: string; title: string }>;
  limits: { budget: Record<keyof AgentSpec["budget"], { min: number; max: number; default: number }>; module: Record<"runsPerDay" | "modelSecondsPerDay", { min: number; max: number }> };
  categories: Record<string, string>; outputFormats: Array<"text" | "json">; memoryTiers: Record<string, string>;
  /** M111: what a plan may propose, picked by name on the Build tab. Older servers send none, and the ids are typed. */
  operations?: Array<{ id: string; title: string; risk: RiskTier }>;
}

export interface AppChoice { id: string; title: string }
type CatalogSummary = { applications?: Array<{ manifest?: { id?: unknown; name?: unknown } | null; live?: { installed?: unknown } | null } | null> };

/**
 * The apps installed now, for the Build tab to pick from by name (M111, audit QoL 2.1); null when the
 * server could not say, and the ids are typed. Read from the app catalog when the Builder opens, not
 * with the agents' catalog, which is kept for the whole page load: an app installed since would be missing.
 */
export async function installedApps(): Promise<AppChoice[] | null> {
  try {
    const read = await readJson<CatalogSummary>(await fetch("/api/v1/catalog?view=summary"));
    if (!Array.isArray(read.applications)) return null;
    return read.applications.flatMap((app) => {
      const id = app?.manifest?.id;
      if (app?.live?.installed !== true || typeof id !== "string" || !id) return [];
      const name = app.manifest?.name;
      return [{ id, title: typeof name === "string" && name.trim() ? name : id }];
    });
  } catch {
    return null;
  }
}

export interface RunStep { seq: number; kind: "model" | "tool" | "proposal" | "note" | "notify" | "system" | "intent" | "plan" | "recall" | "memory" | "handoff" | "finding" | "action" | "prompt"; name: string | null; state: "done" | "failed" | "refused"; input: unknown; output: string | null; flags: Record<string, unknown>; startedAt: string; durationMs: number | null; tokensIn: number | null; tokensOut: number | null }
/**
 * How a card's step stands, from the job it was staged as, as the server keeps it (sweep 3): ready to
 * stage (no job yet, or one cancelled or never started), waiting for approval, approved, or failed
 * after it started. `jobId` is given to the owner and whoever staged it.
 */
export type StepStatus = "ready" | "waiting" | "approved" | "failed";
export interface PlanStep { operationId: string; title: string; risk: RiskTier; readOnly: boolean; approval: string; typedConfirmation: boolean; parameters: Record<string, unknown>; why: string; /** What the operation does, in BoxPilot's own words; the server fills it in as the card is read. */ description?: string | null; jobId?: string | null; jobState?: string | null; status?: StepStatus }
export interface Proposal {
  id: string;
  kind: "plan" | "question" | "escalation";
  question: string | null;
  agentId: string | null;
  agentName: string;
  runId: string | null;
  /** "person": someone sent the owner an answer of theirs (M107). */
  source: "agent" | "runtime" | "person";
  title: string;
  reason: string;
  steps: PlanStep[];
  dropped: Array<{ index: number | null; operationId: string | null; reason: string }>;
  /** `closed`: BoxPilot closed it itself, and why; its state is then "expired". */
  flags: { afterSuspiciousOutput?: boolean; sentBy?: string; sentByName?: string; closed?: { reason: string; at: string } };
  /** M67.2: the limit its run reached, raised in one press; only to whoever may edit the agent, while it still raises it. */
  raise?: { field: LimitField; from: number; to: number } | null;
  state: "open" | "dismissed" | "staged" | "expired";
  forRole: string;
  createdAt: string;
  expiresAt: string;
  jobIds: string[];
}
/** Which model runs an agent: the local one, Claude (M45.3), or the local one moving to Claude when a run needs it (M45.4). */
export type ModelRoute = "local" | "claude" | "auto";
/**
 * What a run used. `route` is set when it reached Claude: "claude" alone, or "both" when the local
 * model answered part of it first; `routeReason` is why it moved (M45.4).
 */
export interface RunUsage {
  modelMs?: number; loadMs?: number; promptTokens?: number; completionTokens?: number; modelCalls?: number; toolCalls?: number; wallMs?: number; checkMs?: number; correctionMs?: number; runsSaved?: number; findingsCited?: number;
  /** M67.2: the tool rounds it took, and its largest prompt against the local model's context (none on Claude alone). */
  rounds?: number; contextPeak?: number; contextTokens?: number;
  route?: "claude" | "both"; model?: string; costUsd?: number; cloudCalls?: number; standIns?: number | null; routeReason?: string;
}
/** M40: the check before answering - statements held to the tool output they cite. */
export interface RunCheck { claims: number; checked: number; mismatches: number; corrected: boolean; found: number; unsure: boolean }
/** M45.6: a plan an agent carries out over hours, one step at a time. */
export interface AgentPlanStep { kind: "operation" | "check"; title: string; operationId: string | null; state: "pending" | "running" | "waiting" | "checking" | "done" | "failed"; note: string | null; jobId: string | null; grant: GrantLevel | null; risk: string | null }
export interface AgentPlan { id: string; title: string; state: "running" | "waiting" | "done" | "failed" | "expired" | "cancelled"; reason: string | null; cursor: number; createdAt: string; deadlineAt: string; steps: AgentPlanStep[] }
/** What a question was asked about (M107), as BoxPilot recorded it; "question" is a reply to one the agent asked back (M108). */
export interface AskAbout { kind: "run" | "card" | "job" | "question"; id: string; title: string; text: string }
/** What a question is about, as it is sent: one run, card or job. */
export type AboutTarget = { runId: string } | { proposalId: string } | { jobId: string };
/** A person's own conversation with an agent (M107). */
export interface Conversation { kept: boolean; turns: number; thread: { summary: string | null; turns: Array<{ role: string; text: string }>; updatedAt: string } | null }
export interface Run {
  id: string;
  agentId: string;
  agentName: string;
  version: number;
  kind: RunKind;
  trigger: { title?: string; event?: string; quietHours?: boolean; secondOpinionOf?: string; about?: AskAbout };
  question: string | null;
  state: RunState;
  reason: string | null;
  readRole: string;
  /** Who asked: given only to the owner and to the person who asked (M29.4). */
  requestedBy?: string | null;
  /** Asked by the person reading it (M108). */
  mine?: boolean;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  answer: string | null;
  outputKind: string | null;
  usage: RunUsage;
  flags: { injection?: boolean; degraded?: string; citations?: { cited: number; unknown: string[] }; check?: RunCheck; secondOpinion?: { runId: string; reason: string }; actHeld?: boolean };
  eval?: { evalId: string; questionId: string } | null;
  parentRunId?: string | null;
  rootRunId?: string;
  depth?: number;
  feedback?: { verdict: "up" | "down"; note: string | null; mine: boolean } | null;
  tree?: Array<{ id: string; parentRunId: string | null; depth: number; agentId: string; agentName: string; kind: RunKind; state: RunState; question: string | null; finishedAt: string | null }>;
  proposals: Proposal[];
  /** M45.6: the plan this run made, when it made one. */
  plan?: AgentPlan | null;
  steps?: RunStep[];
}

/** The runner's caps; `cpuQuotaPercent` is the background quota, `waitingQuotaPercent` the raised one (M40). */
export interface Caps { cpuQuotaPercent: number; waitingQuotaPercent?: number; cpuWeight: string; nice: number; ioSchedulingClass: string; memoryMaxBytes: number; memorySwapMaxBytes: number; tasksMax: number; modelThreads: number; unit: string }
export interface Usage {
  runner: RunnerStatus;
  caps: Caps;
  today: { runs: number; modelSeconds: number; tokens: number; perAgent: Array<{ agentId: string; name: string; runs: number; runsPerDay: number; modelSeconds: number; modelSecondsPerDay: number; tokens: number }> };
  /** M44: over the last `days`, runs not started because a specialist's finding answered, and answers that cited a finding. */
  findings?: { days: number; runsSaved: number; answers: number };
  /** M48.6: the local model's context, and how many runs over `days` answered early because what they read filled it. */
  context?: { tokens: number | null; days: number; limitedRuns: number };
  queue: { queued: number; running: number; dropped: number };
  module: ModuleState;
}

export type RuntimeDriver = "unsloth" | "llama-server" | "external" | "fake";
export interface LibraryModel { measured?: { promptPerSecond: number; generatePerSecond: number; threads: number | null; measuredAt: string | null } | null; id: string; title: string; repo: string; file: string; projector: string | null; quant: string; parameters: number; memoryBytes: number; contextTokens: number; tokensPerSecond: number; vision: boolean; recommended: boolean; note: string; preview: { bytes: number; fastMinutes: number; slowMinutes: number; memoryBytes: number }; fitsCap: boolean; downloaded: boolean; current: boolean }
export interface RuntimeSettings { driver: RuntimeDriver; repo: string; file: string; projector?: string | null; quant?: string; endpoint?: string | null; contextTokens?: number; idleStopMinutes?: number; maxTokens?: number; temperature?: number }
export interface RuntimeState {
  settings: RuntimeSettings;
  library: LibraryModel[];
  installed: { runtime: { installed: boolean; path: string } | null; service: { unit: string; loaded: boolean; active: string; sub: string; enabled: string } | null; models: Array<{ repo: string; file: string; bytes: number; complete: boolean; projector: boolean }>; diskFreeBytes: number | null } | null;
  unsloth: { version: string | null; installerSha256: string | null; installedAt: string | null; testedVersion: string };
  newer: { repo: string; version: number; parameters: number; file: string; projector: string | null } | null;
  checkedAt: string | null;
  runner: RunnerStatus;
  caps: Caps;
}

export interface KnowledgeSource { id: "docs" | "registry" | "catalog" | "notes" | "documents"; title: string; enabled: boolean; items: number | null; size: number | null; unit: string; indexedAt: string | null }
export interface OwnerDocument { id: string; title: string; enabled: boolean; createdAt: string; characters: number; source: string; externalId: string | null; pinned: boolean; mediaType?: string; mediaBytes?: number; describedAt?: string | null; describeAttempts?: number }

/** The team chat (M38): an agent's outputs, and the Zulip panel. */
export type ChatKind = "findings" | "logs" | "knowledge";
export interface ChatOutput { enabled: boolean; channel: string | null; topic: string | null }
export type ChatOutputs = Record<ChatKind, ChatOutput>;
export interface ChatPost { id: string; kind: ChatKind | "ack" | "reply"; channel: string; topic: string; direct?: boolean; state: "queued" | "sent" | "failed" | "dropped"; error: string | null; createdAt: string; sentAt: string | null; agentName: string | null; preview: string }
/** Claude for the agents (M45.3): connected or not, the cap, and the month as the gateway counts it. Never the key. */
export interface CloudState {
  connected: boolean;
  model: string | null;
  models: string[];
  capUsd: number | null;
  connectedAt: string | null;
  gateway: "off" | "answering" | "not answering";
  month: string | null;
  spentUsd: number | null;
  calls: number | null;
  problem: string | null;
}

export interface ZulipState {
  connected: boolean; site: string | null; realm: string | null; botEmail: string | null;
  channels: Record<ChatKind | "files", string>; notPrivate: string[]; connectedAt: string | null; boxpilotUrl: string | null;
  lastPost: { at: string; channel: string; topic: string } | null; lastError: { at: string; message: string } | null;
  files: { lastPollAt: string | null; lastIngest: { at: string; title: string } | null; lastError: string | null };
  counts: Partial<Record<ChatPost["state"], number>>; recent: ChatPost[]; active: boolean;
  app: { installed: boolean; running: boolean; port: number | null } | null; canChange: boolean;
  /** M40.5: asking the agents in Zulip. The lists are the owner's only. */
  asking?: ZulipAsking;
}
export interface ZulipPerson { zulipId: number | null; zulipEmail: string | null; zulipName: string | null; boxpilotId: string }
export interface ZulipAsker { zulipId: number | null; zulipEmail: string; zulipName: string; lastAt: string; count: number }
export interface ZulipAsking {
  on: boolean; lastPollAt: string | null; lastError: string | null; lastAsk: { at: string; agentName: string | null; kind: string } | null;
  defaultAgentId: string | null; people: ZulipPerson[]; askers: ZulipAsker[]; accounts: Array<{ id: string; username: string; role: string }>;
}
export interface Knowledge {
  sources: KnowledgeSource[]; documents: OwnerDocument[];
  search: { kind: string; embeddings: string; pending?: number; vectors?: number; enabled?: boolean };
  learning: { quietHours: { start: string; end: string }; agents: Array<{ agentId: string; name: string; state: RunState | null; at: string | null }> };
  canChange: boolean;
  connectors?: Connectors; folder?: { enabled: boolean; path: string | null }; webSearch?: { enabled: boolean; endpoint: string | null };
  /** M40.6: whether the model can see images, as the model server last said. */
  vision?: { vision: boolean; reason: string | null; at: string } | null;
}
/** `othersWords`: its words are another account's, held to them by the runs of whoever looks (sweep 4). */
export interface MemoryNote { id: string; title: string; body: string; source: Note["source"]; createdAt: string; updatedAt: string; freshUntil: string | null; stale: boolean; pinned: boolean; shared: boolean; readRole: string; indexed: boolean; othersWords?: boolean }
/** M46: an example the planner is shown, as the Memory tab lists it: a request and the tools a good plan read for it. */
export interface Example { id: string; request: string; tools: string[]; plan: Array<{ step: string; tool: string | null }>; answer: string | null; signal: "seed" | "card-staged" | "thumbs-up" | "finding-kept" | "eval-passed"; seed: boolean; runId: string | null; route: string | null; readRole: string; createdAt: string; embedded: boolean }
export interface Examples { examples: Example[]; counts: { total: number; seeds: number; pairs: number; acting: number } }
/** M44: a finding, as the Memory tab lists it. */
export interface Finding { id: string; kind: "routine" | "answer"; title: string; body: string; from: string; agentId: string; updatedAt: string; freshUntil: string | null; stale: boolean; readRole: string; runId: string | null; unsure: boolean; partial: boolean }
export interface Memory {
  /** M44: what it shared, and the other agents' fresh findings it can use. Absent from an older server. */
  findings?: { shared: Finding[]; usable: Finding[] };
  facts: MemoryNote[];
  /**
   * Other agents' shared facts, as this agent's runs read them: `injection` when one flags them,
   * `othersWords` when its words are another account's, held to them; Trust goes to `agentId`, for
   * whoever may change that agent (`canTrust`). The last four are absent from an older server.
   */
  shared: Array<{ id: string; title: string; body: string; from: string; updatedAt: string; stale: boolean; agentId?: string; injection?: boolean; othersWords?: boolean; canTrust?: boolean }>;
  episodes: Array<{ id: string; runId: string | null; text: string; createdAt: string; indexed: boolean }>;
  thread: { summary: string; turns: Array<{ role: "user" | "agent"; text: string; at?: string }>; updatedAt: string } | null;
  settings: { enabled: boolean; share: boolean; threads: boolean; turns: number; freshDays: number; maxNotes: number; shareFindings?: boolean; useFindings?: boolean };
  search: { byMeaning: boolean; model: string; pending: number; vectors: number };
}
export interface Accuracy { version: number; model: string | null; evaluations: number; score: number | null; up: number; down: number; since: string | null }
export interface Note { id: string; title: string; body: string; source: { runId?: string; by?: string; tools?: string[]; injection?: boolean }; createdAt: string; updatedAt: string; freshUntil: string | null; stale: boolean }
export interface EvalResult { questionId: string; question: string; expected: { fact?: string; value?: unknown; includes?: string[] }; runId: string | null; passed: boolean | null; found: string | null; skipped?: boolean; seconds?: number; costUsd?: number; route?: "local" | "claude" }
export interface EvalRun { id: string; version: number; model?: string | null; state: "running" | "done"; results: EvalResult[]; score: number | null; createdAt: string; finishedAt: string | null; createdBy?: string | null; route?: "local" | "claude" | null; pairId?: string | null }
/** M45.7: one side of a comparison of the routes. */
export interface ComparisonSide { evalId: string; state: "running" | "done"; model: string | null; score: number | null; right: number; questions: number; seconds: number | null; dollars: number; ranLocally: number }
export interface Comparison { pairId: string; at: string; nightly: boolean; local: ComparisonSide | null; claude: ComparisonSide | null }
/** M40: each finished evaluation's score, oldest first, and a drop worth flagging. */
/** `questions`: those graded, as `score` counts them; `skipped`: those that were not (sweep 4). */
export interface AccuracyPoint { id: string; at: string; score: number; version: number; model: string | null; nightly: boolean; right: number; questions: number; skipped?: number }
export interface AccuracyDrop { from: number; to: number; previous: number; at: string; evalId: string; version: number; previousVersion: number; model: string | null; previousModel: string | null }
export interface Evaluation {
  questions: Question[]; runs: EvalRun[]; canEdit: boolean; successCriteria?: string[]; accuracy?: Accuracy[];
  builtIn?: Question[]; history?: AccuracyPoint[]; drop?: AccuracyDrop | null; people?: Array<{ day: string; up: number; down: number }>;
  nightly?: { quietHours: { start: string; end: string }; next: string; compare?: boolean };
  /** M45.7: the routes side by side, and whether this person may start a comparison now. */
  comparisons?: Comparison[]; canCompare?: boolean;
  /** M58: how its real work went over the last days, beside the questions it is graded on. */
  trackRecord?: TrackRecord;
}
export interface TrackRecord {
  days: number;
  runs: { total: number; answered: number; cutShort: number; failed: number; stopped: number; limits: number; pasted: number };
  /** `closed`: BoxPilot closed them itself, once what they were about was over; absent from an older server. */
  cards: { proposed: number; approved: number; dismissed: number; expired: number; closed?: number; open: number };
  feedback: { up: number; down: number };
}
export interface Glance { enabled: boolean; paused: boolean; killedAt?: string | null; digestWriters?: string[]; runnerOnline: boolean; queued?: number; digest: { agentId: string; agentName: string; runId: string; at: string; excerpt: string; state: RunState; missed?: { runId: string; at: string; why: string } | null } | null; cardsWaiting: number }

const base = "/api/v1/agents";
const get = <T>(path: string) => fetch(`${base}${path}`).then((response) => readJson<T>(response));
const send = <T>(method: string, path: string, csrfToken: string, body?: unknown) => fetch(path.startsWith("/api/") ? path : `${base}${path}`, {
  method,
  headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken },
  body: body === undefined ? undefined : JSON.stringify(body),
}).then((response) => readJson<T>(response));

/** The overview the whole page is drawn from: an answer of another shape (an older server, a proxy's page) is an error to say, not a page to crash. */
function checkedOverview(body: Overview): Overview {
  if (!body || !Array.isArray(body.agents) || !body.queue || !body.module || !body.runner) throw new Error("The server's answer about Agents was not the expected shape. Check that both services run the same BoxPilot release.");
  return body;
}

/** A page a for-everyone agent keeps (M115); `editedBy` is the role of the person who rewrote it, which the agent then leaves alone. */
export type DocPage = { id: string; agentId: string; agentName: string; title: string; body: string; updatedAt: string; freshUntil: string | null; stale: boolean; tools: string[]; editedBy: string | null };
export type ServerDocs = { pages: DocPage[]; held: number };

// The catalog changes only with BoxPilot's version, and a new version's UI comes with a page load:
// read once a page load, not at every open of Agents (about 96 KB, audit B3.1). A failed read is not kept.
let catalogRead: Promise<Catalog> | null = null;

export const agentsApi = {
  overview: () => get<Overview>("").then(checkedOverview),
  catalog: () => (catalogRead ??= get<Catalog>("/catalog").catch((error: unknown) => { catalogRead = null; throw error; })),
  usage: () => get<Usage>("/usage"),
  runtime: () => get<RuntimeState>("/runtime"),
  glance: () => get<Glance>("/glance"),
  proposals: () => get<{ proposals: Proposal[] }>("/proposals"),
  proposal: (proposalId: string) => get<Proposal>(`/proposals/${encodeURIComponent(proposalId)}`),
  knowledge: () => get<Knowledge>("/knowledge"),
  zulip: () => get<ZulipState>("/zulip"),
  cloud: () => get<CloudState>("/cloud"),
  zulipPoll: (csrf: string) => send<{ messages?: number; added?: number; skipped?: string; error?: string; asked?: { asked?: number; refused?: number; skipped?: string; error?: string } }>("POST", "/zulip/poll", csrf),
  /** M40.5: who in Zulip may ask, as which account; with the owner's password. */
  zulipPeople: (csrf: string, body: { password?: string; people: ZulipPerson[]; defaultAgentId: string | null; twoWay: boolean }) => send<ZulipState>("PUT", "/zulip/people", csrf, body),
  agent: (id: string) => get<AgentDetail>(`/${encodeURIComponent(id)}`),
  version: (id: string, version: number) => get<VersionDetail>(`/${encodeURIComponent(id)}/versions/${version}`),
  /** M107: `before` pages back from a run; `kinds` and `q` narrow the list. */
  runs: (id: string, { before = null, kinds = [], q = "" }: { before?: string | null; kinds?: RunKind[]; q?: string } = {}) => {
    const query = new URLSearchParams({ limit: "30" });
    if (before) query.set("before", before);
    if (kinds.length) query.set("kinds", kinds.join(","));
    if (q.trim()) query.set("q", q.trim());
    return get<{ runs: Run[]; more?: boolean }>(`/${encodeURIComponent(id)}/runs?${query}`);
  },
  run: (runId: string) => get<Run>(`/runs/${encodeURIComponent(runId)}`),
  notes: (id: string) => get<{ notes: Note[] }>(`/${encodeURIComponent(id)}/notes`),
  evaluation: (id: string) => get<Evaluation>(`/${encodeURIComponent(id)}/evaluation`),

  create: (csrf: string, body: { template?: string; spec?: AgentSpec; params?: Record<string, string> }) => send<AgentDetail>("POST", "", csrf, body),
  settleTemplate: (csrf: string, id: string, field: string, take: "template" | "mine") => send<AgentDetail>("POST", `/${encodeURIComponent(id)}/template`, csrf, { field, take }),
  update: (csrf: string, id: string, spec: AgentSpec, note?: string) => send<AgentDetail & { unchanged?: boolean }>("PUT", `/${encodeURIComponent(id)}`, csrf, { spec, note }),
  remove: (csrf: string, id: string) => send<{ deleted: boolean }>("DELETE", `/${encodeURIComponent(id)}`, csrf),
  rollback: (csrf: string, id: string, version: number) => send<AgentDetail>("POST", `/${encodeURIComponent(id)}/rollback`, csrf, { version }),
  pause: (csrf: string, id: string, until: string | null) => send<AgentSummary>("POST", `/${encodeURIComponent(id)}/pause`, csrf, { until }),
  resume: (csrf: string, id: string) => send<AgentSummary>("POST", `/${encodeURIComponent(id)}/resume`, csrf),
  test: (csrf: string, id: string, question: string | null, about?: AboutTarget | null) => send<Run>("POST", `/${encodeURIComponent(id)}/runs`, csrf, { question, ...(about ? { about } : {}) }),
  ask: (csrf: string, id: string, question: string, about?: AboutTarget | null) => send<Run>("POST", `/${encodeURIComponent(id)}/ask`, csrf, { question, ...(about ? { about } : {}) }),
  cancel: (csrf: string, runId: string) => send<Run>("POST", `/runs/${encodeURIComponent(runId)}/cancel`, csrf),
  /** M107: a person's own finished answer, as one card on the owner's page. */
  sendToOwner: (csrf: string, runId: string) => send<{ card: Proposal }>("POST", `/runs/${encodeURIComponent(runId)}/send`, csrf),
  conversation: (id: string) => get<Conversation>(`/${encodeURIComponent(id)}/conversation`),
  /** M45.6: stop a plan an agent is carrying out. */
  cancelPlan: (csrf: string, planId: string) => send<AgentPlan>("POST", `/plans/${encodeURIComponent(planId)}/cancel`, csrf),
  deleteNote: (csrf: string, id: string, noteId: string) => send<{ deleted: boolean }>("DELETE", `/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, csrf),
  saveEvaluation: (csrf: string, id: string, questions: Question[]) => send<Evaluation>("PUT", `/${encodeURIComponent(id)}/evaluation`, csrf, { questions }),
  runEvaluation: (csrf: string, id: string, compare = false) => send<EvalRun>("POST", `/${encodeURIComponent(id)}/evaluation/run`, csrf, compare ? { compare: true } : undefined),
  decide: (csrf: string, proposalId: string, decision: "dismissed" | "staged", jobIds: string[] = []) => send<Proposal>("POST", `/proposals/${encodeURIComponent(proposalId)}/decide`, csrf, { decision, jobIds }),
  /** M67.2: the raise on a limit card, saved as a version of the agent; the card is done. */
  raise: (csrf: string, proposalId: string) => send<{ raised: boolean; field: LimitField; from: number; to: number; card: Proposal }>("POST", `/proposals/${encodeURIComponent(proposalId)}/raise`, csrf),
  /** Which job a card's step was staged as; the server decides the card once every step's job is approved. */
  stageStep: (csrf: string, proposalId: string, step: number, jobId: string) => send<Proposal>("POST", `/proposals/${encodeURIComponent(proposalId)}/steps/${step}/job`, csrf, { jobId }),
  memory: (id: string) => get<Memory>(`/${encodeURIComponent(id)}/memory`),
  /** M115: the pages for-everyone agents keep, for every signed-in role. */
  docs: () => get<ServerDocs>("/docs"),
  editMemory: (csrf: string, id: string, noteId: string, patch: { title?: string; body?: string; freshDays?: number | null; pinned?: boolean; shared?: boolean; trusted?: boolean }) => send<MemoryNote>("PUT", `/${encodeURIComponent(id)}/memory/notes/${encodeURIComponent(noteId)}`, csrf, patch),
  forget: (csrf: string, id: string, kind: "notes" | "episodes", itemId: string) => send<{ forgotten: boolean }>("DELETE", `/${encodeURIComponent(id)}/memory/${kind}/${encodeURIComponent(itemId)}`, csrf),
  forgetThread: (csrf: string, id: string) => send<{ forgotten: boolean }>("DELETE", `/${encodeURIComponent(id)}/memory/thread`, csrf),
  // M46: the example book, and the owner's export of it as training data (a file, so a link rather than a call).
  examples: (id: string) => get<Examples>(`/${encodeURIComponent(id)}/examples`),
  forgetExample: (csrf: string, id: string, exampleId: string) => send<{ deleted: boolean }>("DELETE", `/${encodeURIComponent(id)}/examples/${encodeURIComponent(exampleId)}`, csrf),
  examplesExportUrl: (id: string, { cover = null, seeds = true, pairs = false, acting = false }: { cover?: number | null; seeds?: boolean; pairs?: boolean; acting?: boolean } = {}) => `${base}/${encodeURIComponent(id)}/examples/export${[cover ? `cover=${cover}` : null, seeds ? null : "seeds=false", pairs ? "pairs=true" : null, acting ? "acting=true" : null].filter(Boolean).map((part, index) => `${index ? "&" : "?"}${part}`).join("")}`,
  /** A verdict; a "wrong" with `expect` (words the right answer holds) also becomes a golden question (M40). */
  feedback: (csrf: string, runId: string, verdict: "up" | "down", note?: string, expect?: string[]) => send<{ verdict: "up" | "down"; note: string | null; mine: boolean; addedToEvaluation?: { questionId: string | null } }>("POST", `/runs/${encodeURIComponent(runId)}/feedback`, csrf, { verdict, note: note || null, ...(expect?.length ? { expect } : {}) }),
  exportAgent: (id: string) => get<Record<string, unknown>>(`/${encodeURIComponent(id)}/export`),
  importAgent: (csrf: string, definition: string) => send<AgentDetail>("POST", "/import", csrf, { definition }),
  mintWebhook: (csrf: string, id: string) => send<{ token: string; path: string }>("POST", `/${encodeURIComponent(id)}/webhook`, csrf),
  clearWebhook: (csrf: string, id: string) => send<{ removed: boolean }>("DELETE", `/${encodeURIComponent(id)}/webhook`, csrf),
  pinDocument: (csrf: string, documentId: string, pinned: boolean) => send<{ pinned: boolean }>("PUT", `/knowledge/documents/${encodeURIComponent(documentId)}/pin`, csrf, { pinned }),
  syncFolder: (csrf: string) => send<{ files?: number; changed?: number; removed?: number; skipped?: string[] | string; error?: string }>("POST", "/knowledge/folder/sync", csrf),
  reindex: (csrf: string) => send<{ queued: boolean; pending: number }>("POST", "/knowledge/reindex", csrf),
  /** A PDF, Markdown or text file, sent as it is. */
  upload: (csrf: string, file: File) => fetch(`${base}/knowledge/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-BoxPilot-CSRF": csrf }, body: file }).then((response) => readJson<OwnerDocument & { detail: string | null }>(response)),
  pauseAll: (csrf: string, until: string | null) => send<ModuleState>("POST", "/module/pause", csrf, { until }),
  resumeAll: (csrf: string) => send<ModuleState>("POST", "/module/resume", csrf),
  kill: (csrf: string) => send<{ module: ModuleState; cancelled: number; stopped: number }>("POST", "/module/kill", csrf),
  addDocument: (csrf: string, title: string, text: string) => send<OwnerDocument>("POST", "/knowledge/documents", csrf, { title, text }),
  toggleDocument: (csrf: string, documentId: string, enabled: boolean) => send<{ enabled: boolean }>("PUT", `/knowledge/documents/${encodeURIComponent(documentId)}`, csrf, { enabled }),
  removeDocument: (csrf: string, documentId: string) => send<{ deleted: boolean }>("DELETE", `/knowledge/documents/${encodeURIComponent(documentId)}`, csrf),
  relearn: (csrf: string, agentId: string | null) => send<{ queued: number }>("POST", "/knowledge/relearn", csrf, { agentId }),
  /**
   * The owner's switch, quiet hours, sources and runtime: with the owner's password, or none inside
   * the window one opened (M111). Turning Agents off takes none.
   */
  saveSettings: (csrf: string, body: {
    password?: string; enabled?: boolean; quietHours?: { start: string; end: string }; notify?: boolean; knowledge?: Partial<Record<KnowledgeSource["id"], boolean>>; runtime?: Partial<RuntimeSettings>;
    budget?: { runsPerDay?: number; modelSecondsPerDay?: number }; embeddings?: boolean; webSearch?: { enabled: boolean; endpoint: string | null }; folder?: { enabled: boolean; path: string | null };
    cores?: { waiting?: number; background?: number };
    raiseCeiling?: Partial<RaiseCeiling>;
    evaluation?: { compareNightly: boolean };
    connectors?: { notion?: { enabled: boolean; credential: string | null }; slack?: { enabled: boolean; credential: string | null; channels?: string[] } };
  }) =>
    send<{ module: ModuleState }>("PUT", "/api/v1/settings/agents", csrf, body),
};

export type RunEvent = { event: "snapshot"; data: Run } | { event: "step"; data: RunStep } | { event: "state"; data: { state: RunState } };

/**
 * Follow a run as it happens: the snapshot, each step, its end. Falls back to reading the run every
 * two seconds where the stream does not arrive (a proxy that buffers). Returns a function that stops.
 */
export function followRun(runId: string, onEvent: (event: RunEvent) => void): () => void {
  let stopped = false;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let streamed = false;
  // The stream said the run is over. The server then closes it, which reaches here as an error.
  let ended = false;
  const finished = finishedRunStates;
  // One chain of reads at a time: the stream failing while a read was in flight started a second
  // chain beside it, each scheduling its own next read, so every snapshot arrived twice.
  let chain = 0;
  const poll = async () => {
    if (stopped || streamed) return;
    const mine = ++chain;
    try {
      const run = await agentsApi.run(runId);
      if (stopped || streamed || mine !== chain) return;
      onEvent({ event: "snapshot", data: run });
      if (finished.has(run.state)) return;
    } catch { /* try again */ }
    if (mine !== chain) return;
    timer = setTimeout(() => void poll(), 2_000);
  };
  if (typeof EventSource !== "undefined") {
    source = new EventSource(`${base}/runs/${encodeURIComponent(runId)}/stream`);
    const handle = (name: RunEvent["event"]) => (event: Event) => {
      if (stopped) return;
      streamed = true;
      if (timer) clearTimeout(timer);
      let data: { state?: RunState } | null = null;
      try { data = JSON.parse((event as MessageEvent).data); } catch { return; /* ignore a malformed frame */ }
      if ((name === "snapshot" || name === "state") && data?.state && finished.has(data.state)) ended = true;
      try { onEvent({ event: name, data } as RunEvent); } catch { /* the page's own trouble; the stream goes on */ }
    };
    source.addEventListener("snapshot", handle("snapshot"));
    source.addEventListener("step", handle("step"));
    source.addEventListener("state", handle("state"));
    // Falling back to reading the run: once, and not for a run the stream already saw end. The
    // fallback's own first read was still pending when the stream failed early, so both started a
    // chain of reads; and the close that follows a run's end read it again and reported it finished twice.
    source.onerror = () => {
      source?.close();
      if (timer) clearTimeout(timer);
      timer = null;
      if (!stopped && !ended) { streamed = false; void poll(); }
    };
    timer = setTimeout(() => void poll(), 2_500);
  } else {
    void poll();
  }
  return () => { stopped = true; source?.close(); if (timer) clearTimeout(timer); };
}
