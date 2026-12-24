/**
 * Reads Ubuntu's package lists every hour. Ubuntu's own timer does it once or twice a day at a
 * random time, so a security fix could be out for most of a day while Updates said nothing waits.
 *
 * What the last read said is kept: a failed one is a problem the pages show, and a good one that
 * found nothing new dates the lists where Ubuntu leaves no stamp of its own.
 */
import { createKeptRead } from "./kept-read.mjs";

/**
 * @param {{ helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> }, store: any, now?: () => Date }} dependencies
 */
export function createAptLists({ helper, store, now = () => new Date() }) {
  const { last, read, ask, start } = createKeptRead({
    store, setting: "aptListsRead", name: "Ubuntu's package lists", now,
    request: () => helper.request("apt.lists.read", {}, { timeoutMs: 13 * 60_000 }),
  });

  /**
   * The helper's report with the lists dated by the newer of its answer and this reader's, and the
   * last read's failure among its problems until a later read of any kind worked.
   */
  function dated(report) {
    const { readAt = null, failedAt = null, error = null } = last();
    const newest = [report.listsReadAt, readAt].filter((value) => Number.isFinite(Date.parse(value ?? ""))).sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null;
    const failed = error && !(Date.parse(newest ?? "") > Date.parse(failedAt ?? ""));
    return { ...report, listsReadAt: newest, problems: failed ? [...(report.problems ?? []), { source: "lists", message: `Ubuntu's package lists could not be read: ${error}` }] : report.problems ?? [] };
  }

  return { read, ask, dated, start };
}
