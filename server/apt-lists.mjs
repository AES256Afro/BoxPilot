/**
 * Reads Ubuntu's package lists every hour. Ubuntu's own timer does it once or twice a day at a
 * random time, so a security fix could be out for most of a day while Updates said nothing waits.
 *
 * What the last read said is kept: a failed one is a problem the pages show, and a good one that
 * found nothing new dates the lists where Ubuntu leaves no stamp of its own.
 */
import { logged } from "./logged-loop.mjs";

const readSetting = "aptListsRead";
/** A person pressing Check again waits this long at most; the read itself goes on. */
const askedWaitMs = 45_000;
/** Lists read this recently are not asked for again by a press. */
const recentMs = 5 * 60_000;

const oneLine = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * @param {{ helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> }, store: any, now?: () => Date }} dependencies
 */
export function createAptLists({ helper, store, now = () => new Date() }) {
  let reading = null;
  const last = () => store.getSetting(readSetting, null) ?? {};

  function read() {
    reading ??= helper.request("apt.lists.read", {}, { timeoutMs: 13 * 60_000 })
      .then(() => ({ readAt: now().toISOString(), failedAt: null, error: null }), (error) => ({ readAt: last().readAt ?? null, failedAt: now().toISOString(), error: oneLine(error?.message) || "no reason given" }))
      .then((outcome) => { store.setSetting(readSetting, outcome, { updatedBy: null }); return outcome; })
      .finally(() => { reading = null; });
    return reading;
  }

  /** For a person who asked: the read when it is quick, else whatever is known by then. */
  async function ask({ waitMs = askedWaitMs } = {}) {
    const readAt = Date.parse(last().readAt ?? "");
    if (!last().error && now().getTime() - readAt < recentMs) return last();
    let timer;
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); });
    await Promise.race([read(), waited]);
    clearTimeout(timer);
    return last();
  }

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

  /** @param {{ intervalMs?: number, firstAfterMs?: number }} [options] */
  function start({ intervalMs = 60 * 60_000, firstAfterMs = 3 * 60_000 } = {}) {
    const round = () => read().catch(logged("Ubuntu's package lists"));
    const first = setTimeout(round, firstAfterMs);
    const timer = setInterval(round, intervalMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { read, ask, dated, start };
}
