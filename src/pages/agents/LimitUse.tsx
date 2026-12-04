import type { Status } from "../../ui";
import type { AgentSummary, LimitField, LimitUse, RecentRun, RunUsage } from "./api";
import { duration, runState } from "./format";

/*
 * What an agent's runs used against its limits (M67.2): each limit on the Build tab drawn against
 * its last runs, the model's context a run filled, and its last fourteen runs as a strip on its
 * row. The words carry it; the bars are drawn beside them and say nothing the words do not.
 */

const count = (value: number) => value.toLocaleString("en-US");
const percent = (part: number, whole: number) => Math.round((part / whole) * 100);

/** A figure of a per-run limit as a person reads it: "8 rounds", "9,100 tokens", "5 min". */
function amount(field: Extract<LimitField, "stepsPerRun" | "tokensPerRun" | "runSeconds">, value: number): string {
  if (field === "stepsPerRun") return `${value} ${value === 1 ? "round" : "rounds"}`;
  if (field === "tokensPerRun") return `${count(value)} tokens`;
  return duration(value);
}

/** Near the limit is a warning; a run that stopped there, or one that went past what is now set, is the danger. */
function statusOf(most: number, limit: number, stopped: number): Status {
  if (stopped > 0 || most >= limit) return "danger";
  return most >= limit * 0.8 ? "warning" : "good";
}

/** A bar to the most, with a mark at the typical, against the limit as it stands in the form. */
function Bar({ most, typical, limit, status }: { most: number; typical: number; limit: number; status: Status }) {
  const width = (value: number) => `${Math.min(100, limit > 0 ? (value / limit) * 100 : 100)}%`;
  return (
    <span className="agents-use__bar" aria-hidden="true" data-status={status}>
      <span className="agents-use__most" style={{ width: width(most) }} />
      <span className="agents-use__typical" style={{ left: width(typical) }} />
    </span>
  );
}

/**
 * One per-run limit against the last runs: "Its last 14 runs: up to 8 rounds, usually 3 rounds;
 * 1 stopped at this limit." Nothing when no run reported the figure.
 */
export function PerRunUse({ field, use, limit }: { field: Extract<LimitField, "stepsPerRun" | "tokensPerRun" | "runSeconds">; use: LimitUse | null | undefined; limit: number }) {
  if (!use || use.of < 1) return null;
  const status = statusOf(use.most, limit, use.stopped);
  return (
    <p className="agents-use" data-status={status}>
      <Bar most={use.most} typical={use.typical} limit={limit} status={status} />
      <span className="agents-use__words">
        {use.of === 1 ? "Its last run" : `Its last ${use.of} runs`}: {use.of === 1 ? amount(field, use.most) : <>up to {amount(field, use.most)}, usually {amount(field, use.typical)}</>}
        {use.stopped > 0 && <>; <b>{use.stopped} stopped at this limit</b></>}
        {use.stopped === 0 && use.most > limit && <>; <b>more than this allows</b></>}
        .
      </span>
    </p>
  );
}

/** A day's limit against today: "Today: 5 of 12." */
export function TodayUse({ field, today, limit }: { field: Extract<LimitField, "runsPerDay" | "modelSecondsPerDay">; today: AgentSummary["budgetToday"] | null | undefined; limit: number }) {
  if (!today) return null;
  const used = field === "runsPerDay" ? today.runsUsed : today.modelSecondsUsed;
  const status = statusOf(used, limit, 0);
  return (
    <p className="agents-use" data-status={status}>
      <Bar most={used} typical={used} limit={limit} status={status} />
      <span className="agents-use__words">Today: {field === "runsPerDay" ? `${used} of ${limit} runs` : `${duration(used)} of ${duration(limit)}`}.</span>
    </p>
  );
}

/** The model's context the last runs filled: this server's setting, said beside the agent's own limits. */
export function ContextUse({ use }: { use: (LimitUse & { size: number }) | null | undefined }) {
  if (!use || use.of < 1 || !(use.size > 0)) return null;
  const status = statusOf(use.most, use.size, use.stopped);
  return (
    <p className="agents-use" data-status={status}>
      <Bar most={use.most} typical={use.typical} limit={use.size} status={status} />
      <span className="agents-use__words">
        The model's context: {use.of === 1 ? "its last run" : "its fullest run"} filled {count(use.most)} of {count(use.size)} tokens ({percent(use.most, use.size)}%)
        {use.of > 1 && <>, usually {percent(use.typical, use.size)}%</>}
        {use.stopped > 0 && <>; <b>{use.stopped} answered early because it was full</b></>}
        . It is this server's, set on the Usage tab.
      </span>
    </p>
  );
}

/** How full a run left the local model's context: "9,800 of 16,384 (60%)"; null for a run that does not say (one on Claude alone). */
export function contextWords(usage: RunUsage | null | undefined): string | null {
  const peak = usage?.contextPeak;
  const size = usage?.contextTokens;
  if (typeof peak !== "number" || typeof size !== "number" || !(peak > 0) || !(size > 0)) return null;
  return `${count(peak)} of ${count(size)} (${percent(peak, size)}%)`;
}

const stopWords: Record<NonNullable<RecentRun["stoppedAt"]>, string> = {
  runsPerDay: "its runs for the day", modelSecondsPerDay: "its thinking time for the day", stepsPerRun: "its tool rounds", tokensPerRun: "its reading room", runSeconds: "its time limit", context: "the model's context",
};

/**
 * Its last fourteen runs of work on its row (M67.2), oldest first: one mark a run, coloured by how
 * it ended and notched where it stopped at a limit. One button, which opens its runs: fourteen
 * targets in a table cell were each too small to press.
 */
export function RunStrip({ agent, onOpen }: { agent: Pick<AgentSummary, "name" | "recent">; onOpen: () => void }) {
  const runs = agent.recent ?? [];
  if (!runs.length) return null;
  const ended = new Map<string, number>();
  for (const run of runs) ended.set(runState(run.state).label, (ended.get(runState(run.state).label) ?? 0) + 1);
  const stopped = runs.filter((run) => run.stoppedAt).length;
  const label = `${agent.name}'s last ${runs.length === 1 ? "run" : `${runs.length} runs`}: ${[...ended].map(([state, many]) => `${many} ${state}`).join(", ")}${stopped ? `; ${stopped} stopped at a limit` : ""}. Open its runs.`;
  return (
    <button type="button" className="agents-strip" onClick={onOpen} aria-label={label} title={label}>
      {runs.map((run) => (
        <span key={run.id} className="agents-strip__run" data-status={runState(run.state).status} data-stopped={run.stoppedAt ? "" : undefined}
          title={`${runState(run.state).label}${run.stoppedAt ? `, stopped at ${stopWords[run.stoppedAt] ?? "a limit"}` : ""}`} />
      ))}
    </button>
  );
}
