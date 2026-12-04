/**
 * What an agent's last runs used against each limit a run has (M67.2), for the Builder to draw
 * each limit against: the most and the typical (the median) of the runs that report the figure,
 * and how many stopped at that limit. How full the model's context was is drawn too, though it is
 * this server's setting and no limit of the agent's.
 */

/** The run kinds that are the agent's work, as its row shows them: not its evaluations. */
export const workKinds = Object.freeze(["ask", "manual", "schedule", "event", "webhook", "handoff", "continue"]);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};
const figure = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/** Which limit a run stopped at, as the field it is set by, or null. */
export function stoppedAt(flags) {
  if (!flags?.limitReached) return null;
  if (flags.degraded === "budget") return "modelSecondsPerDay";
  if (flags.degraded === "timeout") return "runSeconds";
  if (flags.limit === "steps" || flags.limit === "toolCalls") return "stepsPerRun";
  if (flags.limit === "tokens") return "tokensPerRun";
  if (flags.limit === "context") return "context";
  return null;
}

/**
 * @param {Array<{ usage?: Record<string, any> | null, flags?: Record<string, any> | null }>} runs finished runs, newest first
 * @returns {{ runs: number, stepsPerRun: Use | null, tokensPerRun: Use | null, runSeconds: Use | null, context: (Use & { size: number }) | null }}
 * @typedef {{ most: number, typical: number, stopped: number, of: number }} Use
 */
export function limitUse(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const stops = list.map((run) => stoppedAt(run.flags));
  const use = (field, read) => {
    const values = list.map((run) => figure(read(run.usage ?? {}))).filter((value) => value !== null);
    if (!values.length) return null;
    return { most: Math.max(...values), typical: median(values), stopped: stops.filter((stop) => stop === field).length, of: values.length };
  };
  // The context a run filled is measured against the context it had: a run on Claude has none here.
  const filled = list.map((run) => ({ peak: figure(run.usage?.contextPeak), size: figure(run.usage?.contextTokens) })).filter((entry) => entry.peak !== null && entry.size > 0);
  const context = filled.length ? {
    most: Math.max(...filled.map((entry) => entry.peak)), typical: median(filled.map((entry) => entry.peak)),
    stopped: stops.filter((stop) => stop === "context").length, of: filled.length, size: filled[0].size,
  } : null;
  return {
    runs: list.length,
    stepsPerRun: use("stepsPerRun", (usage) => usage.rounds),
    tokensPerRun: use("tokensPerRun", (usage) => (figure(usage.readTokens) === null ? null : usage.readTokens + (figure(usage.completionTokens) ?? 0))),
    runSeconds: use("runSeconds", (usage) => (figure(usage.wallMs) === null ? null : Math.round(usage.wallMs / 1000))),
    context,
  };
}
