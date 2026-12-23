/**
 * Something the helper reads from outside every hour, with how the last read went kept across
 * restarts: a failed one is a problem the pages show, and leaves the last good one's date.
 */
import { logged } from "./logged-loop.mjs";

/** A person pressing Check again waits this long at most; the read itself goes on. */
const askedWaitMs = 45_000;
/** Read this recently, it is not asked for again by a press. */
const recentMs = 5 * 60_000;

const oneLine = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * @param {{ store: any, setting: string, name: string, request: () => Promise<any>, keep?: (answer: any) => object, firstAfterMs?: number, now?: () => Date }} options
 *   `keep` picks what of a good answer is kept beside its date.
 */
export function createKeptRead({ store, setting, name, request, keep = () => ({}), firstAfterMs: firstMs = 3 * 60_000, now = () => new Date() }) {
  let reading = null;
  const last = () => store.getSetting(setting, null) ?? {};

  function read() {
    reading ??= Promise.resolve().then(request)
      .then((answer) => ({ ...keep(answer), readAt: now().toISOString(), failedAt: null, error: null }), (error) => ({ ...last(), readAt: last().readAt ?? null, failedAt: now().toISOString(), error: oneLine(error?.message) || "no reason was given" }))
      .then((outcome) => { store.setSetting(setting, outcome, { updatedBy: null }); return outcome; })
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

  /** @param {{ intervalMs?: number, firstAfterMs?: number }} [options] */
  function start({ intervalMs = 60 * 60_000, firstAfterMs = firstMs } = {}) {
    const round = () => read().catch(logged(name));
    const first = setTimeout(round, firstAfterMs);
    const timer = setInterval(round, intervalMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { last, read, ask, start };
}
