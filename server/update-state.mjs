/**
 * What a row about something that can be out of date says. Four states and no fifth:
 *
 *   current  read just now, and nothing newer in its line
 *   behind   something newer is there (known from any read: an old answer is enough to know that)
 *   held     something newer is there and it is kept back, with why
 *   unknown  it could not be read, or was read too long ago to vouch for
 *
 * "current" is the only one that needs a fresh read of both sides. A source that failed can keep a
 * row at "behind", never at "current": green means somebody looked.
 */
export const updateStates = Object.freeze(["current", "behind", "held", "unknown"]);

/** How old a good read may be and still say "up to date". */
export const freshForMs = 26 * 60 * 60_000;

/**
 * Judge one row from what is installed, what is newest, and how the newest was read.
 * @param {{ installed: string | null, newest: string | null, compare: (left: any, right: any) => number | null, source?: { readAt?: string | null, error?: string | null } | null, now: Date, sourceName: string }} facts
 * @returns {{ state: "current" | "behind" | "unknown", reason: string | null }}
 */
export function judgeVersion({ installed, newest, compare, source = null, now, sourceName }) {
  if (!installed) return { state: "unknown", reason: "The installed version could not be read" };
  const order = newest ? compare(installed, newest) : null;
  if (order === -1) return { state: "behind", reason: null };
  const readAt = Date.parse(source?.readAt ?? "");
  if (source?.error) return { state: "unknown", reason: `${sourceName} could not be read: ${source.error}` };
  if (!Number.isFinite(readAt)) return { state: "unknown", reason: `${sourceName} has not been read yet` };
  if (now.getTime() - readAt > freshForMs) return { state: "unknown", reason: `${sourceName} was last read more than a day ago` };
  if (order === null) return { state: "unknown", reason: newest ? "The versions could not be compared" : `${sourceName} lists nothing for this line` };
  return { state: "current", reason: null };
}

/** How long a line is still supported: `ended`, `soon` (within 90 days) or `ok`; null when the date is not known. */
export function supportOf(until, now) {
  const end = Date.parse(until ?? "");
  if (!Number.isFinite(end)) return null;
  // Supported through the day itself.
  const days = Math.ceil((end + 86_400_000 - now.getTime()) / 86_400_000);
  return { until, days, state: days <= 0 ? "ended" : days <= 90 ? "soon" : "ok" };
}
