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
/** How old a good read may be and still say "up to date". */
const freshForMs = 26 * 60 * 60_000;

/**
 * Why a source cannot vouch for "up to date" just now, or null when it can: it failed, was never
 * read, or was read too long ago.
 * @param {{ readAt?: string | null, error?: string | null } | null | undefined} source
 * @param {Date} now
 * @param {string} name
 */
export function staleReason(source, now, name) {
  const readAt = Date.parse(source?.readAt ?? "");
  if (source?.error) return `${name} could not be read: ${source.error}`;
  if (!Number.isFinite(readAt)) return `${name} has not been read yet`;
  return now.getTime() - readAt > freshForMs ? `${name} was last read more than a day ago` : null;
}

/**
 * Judge one row from what is installed, what is newest, and how the newest was read.
 * @param {{ installed: string | null, newest: string | null, compare: (left: any, right: any) => number | null, source?: { readAt?: string | null, error?: string | null } | null, now: Date, sourceName: string }} facts
 * @returns {{ state: "current" | "behind" | "unknown", reason: string | null }}
 */
export function judgeVersion({ installed, newest, compare, source = null, now, sourceName }) {
  if (!installed) return { state: "unknown", reason: "The installed version could not be read" };
  const order = newest ? compare(installed, newest) : null;
  if (order === -1) return { state: "behind", reason: null };
  const stale = staleReason(source, now, sourceName);
  if (stale) return { state: "unknown", reason: stale };
  if (order === null) return { state: "unknown", reason: newest ? "The versions could not be compared" : `${sourceName} lists nothing for this line` };
  return { state: "current", reason: null };
}

/**
 * Judge something Ubuntu's package lists decide: behind while an update waits, and "current" only
 * from lists that were read within the day and could be read.
 * @param {{ waiting: boolean, listsReadAt?: string | null, problem?: string | null, now: Date }} facts
 * @returns {{ state: "current" | "behind" | "unknown", reason: string | null }}
 */
export function judgeUbuntu({ waiting, listsReadAt = null, problem = null, now }) {
  if (waiting) return { state: "behind", reason: null };
  if (problem) return { state: "unknown", reason: problem };
  const readAt = Date.parse(listsReadAt ?? "");
  if (!Number.isFinite(readAt)) return { state: "unknown", reason: "Ubuntu's package lists have no date, so nothing says how old they are" };
  if (now.getTime() - readAt > freshForMs) return { state: "unknown", reason: "Ubuntu's package lists are more than a day old. Refresh them under Packages" };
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
