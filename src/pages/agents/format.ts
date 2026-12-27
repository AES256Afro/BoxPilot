/**
 * How the Agents section says things (M37): a run's state, an agent's status and its triggers in
 * words, with the status a chip draws. Kept here so the list, the console and the glance on Home
 * and Ops all say the same thing.
 */
import type { Status } from "../../ui";
import type { AgentStatus, AgentSummary, LimitField, ModuleState, RunKind, RunState, Schedule, TrackRecord } from "./api";

export const finishedRunStates: ReadonlySet<RunState> = new Set<RunState>(["completed", "degraded", "failed", "cancelled", "killed", "interrupted", "refused", "timeout"]);

const runWords: Record<RunState, { status: Status; label: string }> = {
  queued: { status: "neutral", label: "waiting" },
  // Running is ordinary work: amber is kept for what needs a person (audit design 1.3).
  running: { status: "neutral", label: "running" },
  completed: { status: "good", label: "answered" },
  degraded: { status: "warning", label: "facts only" },
  failed: { status: "danger", label: "failed" },
  cancelled: { status: "neutral", label: "cancelled" },
  killed: { status: "danger", label: "stopped" },
  interrupted: { status: "warning", label: "interrupted" },
  refused: { status: "neutral", label: "not run" },
  timeout: { status: "danger", label: "ran out of time" },
};
export const runState = (state: RunState) => runWords[state] ?? { status: "unknown" as Status, label: state };

/**
 * Who may start an agent from a question box, one rule for the list and the console (code audit
 * item 11). Test: run it as its maker would, which the server allows whoever may edit it (the owner
 * always). Ask: put a question to it, or test it for one who may not ask.
 */
export const mayTest = (agent: Pick<AgentSummary, "canEdit">) => Boolean(agent.canEdit);
export const mayAsk = (agent: Pick<AgentSummary, "canAsk" | "canEdit">) => Boolean(agent.canAsk) || mayTest(agent);

const agentWords: Record<AgentStatus, { status: Status; label: string }> = {
  off: { status: "neutral", label: "Agents off" },
  "module-paused": { status: "warning", label: "all paused" },
  paused: { status: "warning", label: "paused" },
  running: { status: "neutral", label: "running" },
  queued: { status: "neutral", label: "waiting" },
  idle: { status: "good", label: "ready" },
};
export const agentState = (status: AgentStatus) => agentWords[status] ?? { status: "unknown" as Status, label: status };

export const kindWords: Record<RunKind, string> = { ask: "asked", manual: "test", schedule: "schedule", event: "event", learn: "learning", eval: "evaluation", webhook: "webhook", handoff: "hand-off", continue: "follow-up", index: "indexing", describe: "describing an image" };

const cadenceWords: Record<Schedule["every"], string> = { hourly: "hourly", "every-6-hours": "every 6 hours", daily: "daily", weekly: "weekly" };
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const two = (value: number) => String(value).padStart(2, "0");

/** "daily at 05:30", "hourly at :15", "weekly on Monday at 05:00". */
export function scheduleWords(schedule: Schedule | null): string | null {
  if (!schedule) return null;
  if (schedule.every === "hourly" || schedule.every === "every-6-hours") return `${cadenceWords[schedule.every]} at :${two(schedule.minute)}`;
  const time = `${two(schedule.hour ?? 0)}:${two(schedule.minute)}`;
  if (schedule.every === "weekly") return `weekly on ${weekdays[schedule.weekday ?? 1]} at ${time}`;
  return `daily at ${time}`;
}

/** How an agent starts, in a few words: "asked · daily at 05:30 · 2 events". */
export function triggerWords(agent: Pick<AgentSummary, "triggers">): string {
  const parts = [agent.triggers.ask ? "asked" : null, scheduleWords(agent.triggers.schedule), agent.triggers.events.length ? `${agent.triggers.events.length} ${agent.triggers.events.length === 1 ? "event" : "events"}` : null];
  return parts.filter(Boolean).join(" · ") || "never";
}

/** The clock time of an ISO date, in the browser's zone: "07:00". */
export const clockTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "");

/** What is missing before an agent can run, as the sentence under the verdict says it. */
export type SetupStepId = "install" | "download" | "enable";
const untilWords: Record<SetupStepId, string> = { install: "Unsloth is installed", download: "the model is downloaded", enable: "the runner is started" };

/** "a", "a and b", "a, b and c". */
export function joinWords(parts: string[]): string {
  return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * Where the runner is, when Agents are on and it is not answering: known only to the owner and
 * operators, who read its unit. `silent` is a unit that runs but a runner that has not answered;
 * `missing` the steps still to take, in order, when they are known.
 */
export interface RunnerDetail { silent?: boolean; missing?: SetupStepId[] | null }

/** The module's verdict for the page header and the glance on Home and Ops. */
export function moduleVerdict(module: ModuleState, runnerOnline: boolean, running: number, runner: RunnerDetail = {}): { status: Status; label: string; sentence: string | null } {
  if (!module.enabled) return { status: "neutral", label: "Off", sentence: "Agents are off: nothing runs, and the runner and its model are stopped." };
  if (module.killedAt && module.paused) return { status: "danger", label: "Stopped", sentence: "The kill switch stopped every agent. Only the owner starts them again." };
  if (module.paused) return { status: "warning", label: module.pausedUntil ? `Paused until ${clockTime(module.pausedUntil)}` : "Paused", sentence: "Every agent is paused: nothing new starts until they are resumed." };
  if (!runnerOnline) {
    const until = runner.missing?.length ? joinWords(runner.missing.map((step) => untilWords[step])) : null;
    if (runner.silent) return { status: "warning", label: "Runner not answering", sentence: until ? `Its service is running but has not answered, and nothing runs until ${until}.` : "Its service is running, but the runner has not answered yet, so nothing runs until it does." };
    return { status: "warning", label: "Runner stopped", sentence: until ? `Agents are on, but nothing runs until ${until}.` : "Agents are on, but the runner is stopped, so nothing runs." };
  }
  if (running > 0) return { status: "good", label: "Working", sentence: null };
  return { status: "good", label: "Running cool", sentence: null };
}

/** Why a run in the queue has not started, in words. */
export function waitingWords(runnerOnline: boolean, runner: RunnerDetail = {}): string {
  if (runnerOnline) return "Waiting for the runner: one run goes at a time, and a question goes before scheduled work.";
  return runner.silent ? "Waiting for the runner, which is not answering" : "Waiting for the runner, which is stopped";
}

const countWords = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
/**
 * A CPUQuota as the processors it adds up to: 100% is "one processor", 400% "four processors",
 * 150% "1.5 processors". From the caps the server reports, never assumed.
 */
export function processorWords(quotaPercent: number): string {
  const count = quotaPercent / 100;
  if (count === 1) return "one processor";
  if (Number.isInteger(count) && count > 1 && count < countWords.length) return `${countWords[count]} processors`;
  return `${Math.round(count * 10) / 10} processors`;
}

/**
 * The runner's caps in words, from what the server reports ("four processors at most, idle
 * priority, 8 GiB"; since M40 "four processors at most, eight while you wait, ..."), or in general
 * terms while they have not been read.
 */
export function capsWords(caps: { cpuQuotaPercent?: number | null; waitingQuotaPercent?: number | null; memoryMaxBytes?: number | null } | null | undefined): string {
  if (!caps?.cpuQuotaPercent) return "capped processors and memory, idle priority";
  const waiting = caps.waitingQuotaPercent && caps.waitingQuotaPercent > caps.cpuQuotaPercent ? `, ${processorWords(caps.waitingQuotaPercent).replace(/ processors?$/, "")} while you wait` : "";
  return `${processorWords(caps.cpuQuotaPercent)} at most${waiting}, idle priority${caps.memoryMaxBytes ? `, ${gibibytes(caps.memoryMaxBytes)}` : ""}`;
}

/** "8 GB", "650 MB": sizes as the owner reads them, in powers of 1000 like a disk's label. */
export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  // Each step is taken where the smaller unit would round up into it ("1000 MB", "1000 kB").
  if (value >= 999.5e6) return `${(Math.max(value, 1e9) / 1e9).toFixed(value >= 9.95e9 ? 0 : 1)} GB`;
  if (value >= 999.5e3) return `${Math.max(1, Math.round(value / 1e6))} MB`;
  return `${Math.max(0, Math.round(value / 1e3))} kB`;
}

/** Binary sizes, as a cgroup's memory limit is set: "8 GiB". */
export function gibibytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const gib = value / 1024 ** 3;
  return gib >= 1 ? `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB` : `${Math.round(value / 1024 ** 2)} MiB`;
}

/** What a run cost on Claude: "$0.0042" under a dime, "$1.25" above (M45.4). */
export function usd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `$${value < 0.1 ? value.toFixed(4) : value.toFixed(2)}`;
}

/** "42 s", "3 min 5 s". */
export function seconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  return total % 60 ? `${minutes} min ${total % 60} s` : `${minutes} min`;
}

/**
 * A budget's seconds as a person reads them (M48.7): "45 s", "30 min", "1 h 30 min", "24 h". A
 * budget is set in whole minutes or hours nearly always, so the seconds are dropped past ten
 * minutes, where "1800 s" said nothing to anyone.
 */
export function duration(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const total = Math.max(0, Math.round(value));
  if (total < 60) return `${total} s`;
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    if (total % 60 && total < 600) return `${minutes} min ${total % 60} s`;
    return Math.round(total / 60) === 60 ? "1 h" : `${Math.round(total / 60)} min`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  if (minutes === 60) return `${hours + 1} h`;
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

/**
 * A limit kept in seconds, as the minutes its field shows and takes: 1800 is "30", 90 is "1.5",
 * 100 is "1.67". Two decimals are enough for every whole second to come back as itself.
 */
export function minutesOf(value: number): string {
  return String(Math.round((value / 60) * 100) / 100);
}

/** The seconds a field's minutes stand for; null while what is typed is not a number. */
export function secondsOf(minutes: string): number | null {
  const value = Number(minutes.trim() || Number.NaN);
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 60) : null;
}

/** The five limits as the Builder names them (M67.1), and the unit each is typed in; a limit card's raise says them the same way (M67.2). */
export const limitNames: Record<LimitField, { label: string; unit: "runs" | "rounds" | "tokens" | "minutes" }> = {
  runsPerDay: { label: "Runs", unit: "runs" },
  modelSecondsPerDay: { label: "Thinking time", unit: "minutes" },
  stepsPerRun: { label: "Tool rounds", unit: "rounds" },
  tokensPerRun: { label: "Reading room", unit: "tokens" },
  runSeconds: { label: "Time limit", unit: "minutes" },
};

/** A limit's figure as a person reads it: "12", "36,000 tokens", "25 minutes". */
export function limitAmount(field: LimitField, value: number): string {
  const unit = limitNames[field]?.unit;
  if (unit === "minutes") return `${minutesOf(value)} ${value === 60 ? "minute" : "minutes"}`;
  if (unit === "tokens") return `${value.toLocaleString("en-US")} tokens`;
  return String(value);
}

/** How much a run can read, as pages: about 500 tokens a page. "about 24 pages". */
export function pagesWords(tokens: number): string {
  const pages = Math.max(1, Math.round(tokens / 500));
  return `about ${pages} ${pages === 1 ? "page" : "pages"}`;
}

/**
 * A tool as the page names it (M48.7): its title from the catalog ("App usage") where the trace,
 * the memory and the evaluation used to show its id ("apps.usage"), which the model also spells
 * "apps_usage". The id when the catalog has not arrived or does not know it.
 */
export function toolTitle(tools: ReadonlyArray<{ id: string; title: string }> | null | undefined, id: string | null | undefined): string {
  if (!id) return "";
  const dotted = id.replace(/_/g, ".");
  return tools?.find((tool) => tool.id === dotted || tool.id === id)?.title ?? dotted;
}

export const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** Text without a run's citation marks ([T3], [T1, F2]), for a place with no trace to look them up in. */
export const uncited = (text: string) => text.replace(/ ?\[(?:[TF]\d+(?:\s*[,;]\s*)?)+\]/g, "");

/**
 * An agent's facts as one Markdown document (2026-12-03): the Documentation Writer's pages leave
 * BoxPilot this way. Each fact is a section under its title, an overview first and the rest in title
 * order, with when it was written, whether it has gone stale and whether it was kept after reading
 * something that looked like an instruction. A fact's words are an agent's, from tool output: its
 * headings go two levels below the section's so none can pass for one, and HTML and script links are
 * written out inert. Code is left as written, since no reader renders HTML inside it, and the run's
 * citation marks go, as the trace they point into does not travel with the file.
 */
export function notesMarkdown(agentName: string, notes: ReadonlyArray<{ title: string; body: string; updatedAt: string; stale: boolean; source?: { injection?: boolean } | null }>, at: Date): string {
  // The reader's own day, as the page shows times: a page written at 22:30 is that evening's.
  const day = (iso: string | Date) => new Date(iso).toLocaleDateString("en-CA");
  const inert = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\b(javascript|vbscript|data):/gi, "$1&#58;");
  // Outside code: marks dropped, then escaped. Inside a backtick span: as written.
  // A span closes only on a run of the same length, as Markdown reads it: "``<img>`" is not code, so it is escaped.
  const prose = (line: string) => {
    let out = "";
    let last = 0;
    for (const match of line.matchAll(/(?<!`)(`+)[^`]+\1(?!`)/g)) {
      out += inert(uncited(line.slice(last, match.index))) + match[0];
      last = match.index + match[0].length;
    }
    return out + inert(uncited(line.slice(last)));
  };
  const body = (text: string) => {
    let fence: string | null = null;
    const lines = text.split("\n").map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
      if (marker && !fence) { fence = marker; return line; }
      if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length && !/[^`~\s]/.test(line.trim().slice(marker.length))) { fence = null; return line; }
      if (fence) return line;
      // A heading is pushed down only outside a fenced block: "# stop the app first" in a shell block is a command.
      return prose(line).replace(/^ {0,3}(#{1,4})(?=\s)/, "##$1");
    });
    // A block left open would run on into the next fact, whose raw lines this reads as code and a reader as Markdown.
    return fence ? `${lines.join("\n")}\n${fence}` : lines.join("\n");
  };
  const overviewFirst = (title: string) => (/\boverview\b/i.test(title) ? 0 : 1);
  const sections = [...notes].sort((a, b) => overviewFirst(a.title) - overviewFirst(b.title) || a.title.localeCompare(b.title)).map((note) => {
    const marks = [note.stale ? "may be out of date" : null, note.source?.injection ? "kept after reading something that looked like an instruction: check it" : null].filter(Boolean);
    return `## ${inert(note.title.replace(/\s+/g, " ").trim())}\n\n_Written ${day(note.updatedAt)}${marks.length ? `, ${marks.join("; ")}` : ""}._\n\n${body(note.body.trim())}\n`;
  });
  return `# ${inert(agentName)}\n\nWritten by BoxPilot's agent ${inert(agentName)}; downloaded ${day(at)}.\n\n${sections.join("\n")}`;
}

/** A file name from an agent's name: "Documentation Writer" is documentation-writer. */
export const fileStem = (name: string) => name.replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "agent";

const onMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const coarsePointer = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && Boolean(window.matchMedia("(pointer: coarse)")?.matches);
/** "Ctrl+Enter sends. ", the send key named as this keyboard has it, and nothing on a touch screen, which has neither. */
export const sendKeyHint = (verb = "sends") => (coarsePointer() ? "" : `${onMac() ? "Cmd" : "Ctrl"}+Enter ${verb}. `);

/**
 * The line under a digest that is not the latest run's (M58): that run wrote none, and the page shows
 * the last one the model did write rather than what its tools returned.
 */
export function digestMissed(missed: { at: string; why: string }, ago: string | null): string {
  return `The latest run${ago ? `, ${ago},` : ""} wrote no digest because ${missed.why}. This is the last one it wrote.`;
}

const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** An agent's track record (M58) as the Evaluation tab says it: its runs, its plans, and people's verdicts. */
export function trackRecordLines(record: TrackRecord): string[] {
  const { runs, cards, feedback } = record;
  const parts = [`${runs.answered} answered`, `${runs.cutShort} cut short`, `${runs.failed} failed`, ...(runs.stopped ? [`${runs.stopped} stopped`] : [])];
  const runLine = runs.total
    ? `${counted(runs.total, "run")}: ${parts.join(", ")}. ${runs.limits ? `${runs.limits} stopped at a limit` : "None stopped at a limit"}${runs.pasted ? `; ${runs.pasted} gave its tools' lines for want of the model's words` : ""}.`
    : `No runs in the last ${record.days} days.`;
  const cardLine = cards.proposed
    ? `${counted(cards.proposed, "plan")} proposed: ${cards.approved} approved, ${cards.dismissed} dismissed, ${cards.expired} expired, ${cards.closed ? `${cards.closed} closed once their cause was over, ` : ""}${cards.open} waiting.`
    : "No plans proposed.";
  const feedbackLine = feedback.up + feedback.down ? `People marked ${counted(feedback.up, "answer")} right and ${feedback.down} wrong.` : "No one marked an answer right or wrong.";
  return [runLine, cardLine, feedbackLine];
}

