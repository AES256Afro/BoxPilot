/**
 * The newest releases of Node.js, PHP and Python, read by the web service every hour.
 *
 * Node.js: nodejs.org's own release list, which also says which releases fixed security holes. The
 * page BoxPilot downloads from, so what is offered is what can be installed.
 * PHP and Python, and every line's end of support: endoflife.date. For those two the number is only
 * shown beside what Ubuntu offers, which is what an update installs.
 *
 * The last good answer of each source is kept across restarts. A read that fails keeps it and adds
 * the error; what may be said from an old answer is update-state.mjs's to decide.
 */
import { compareNodeVersions, parseNodeVersion } from "./node-runtime.mjs";
import { logged } from "./logged-loop.mjs";
import { productVersion } from "./version.mjs";

const releasesSetting = "runtimeReleases";
const maxBytes = 4 * 1024 * 1024;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const linePattern = /^\d{1,3}(?:\.\d{1,3})?$/;
const releasePattern = /^\d{1,3}(?:\.\d{1,4}){1,2}$/;
const day = (value) => (typeof value === "string" && dayPattern.test(value) ? value : null);

export const releaseSources = Object.freeze({
  node: { name: "nodejs.org", about: "Node.js releases", url: "https://nodejs.org/dist/index.json", page: "https://nodejs.org/en/about/previous-releases" },
  nodeSupport: { name: "endoflife.date", about: "Node.js support dates", url: "https://endoflife.date/api/v1/products/nodejs", page: "https://endoflife.date/nodejs" },
  php: { name: "endoflife.date", about: "PHP", url: "https://endoflife.date/api/v1/products/php", page: "https://www.php.net/supported-versions.php" },
  python: { name: "endoflife.date", about: "Python", url: "https://endoflife.date/api/v1/products/python", page: "https://devguide.python.org/versions/" },
});

/**
 * nodejs.org's list, by line: the newest release, whether the line is one for long-term support, and
 * its security releases, so "behind" can say whether a hole was fixed in between. Only the lines from
 * the oldest one BoxPilot could run beside itself, and at most 60 security releases a line.
 */
export function readNodeIndex(list, { oldest = 20 } = {}) {
  if (!Array.isArray(list)) throw new Error("the release list has an unexpected shape");
  const lines = {};
  for (const entry of list) {
    const parsed = typeof entry?.version === "string" && entry.version.startsWith("v") ? parseNodeVersion(entry.version) : null;
    if (!parsed || parsed.major < oldest) continue;
    const line = lines[parsed.major] ??= { line: parsed.major, newest: null, date: null, npm: null, lts: false, security: [] };
    if (typeof entry.lts === "string") line.lts = true;
    if (!line.newest || compareNodeVersions(parsed.version, line.newest) === 1) Object.assign(line, { newest: parsed.version, date: day(entry.date), npm: parseNodeVersion(entry.npm)?.version ?? null });
    if (entry.security === true && line.security.length < 60) line.security.push(parsed.version);
  }
  if (!Object.keys(lines).length) throw new Error("the release list names no release");
  return { lines: Object.values(lines).sort((left, right) => right.line - left.line) };
}

/** endoflife.date's product answer, by line: newest release and the day support ends. */
export function readSupport(body) {
  const releases = body?.result?.releases;
  if (!Array.isArray(releases)) throw new Error("the answer has an unexpected shape");
  const lines = releases.slice(0, 60).flatMap((entry) => {
    if (typeof entry?.name !== "string" || !linePattern.test(entry.name)) return [];
    const newest = typeof entry.latest?.name === "string" && releasePattern.test(entry.latest.name) ? entry.latest.name : null;
    return [{ line: entry.name, newest, date: day(entry.latest?.date), supportedUntil: day(entry.eolFrom), supported: entry.isEol === false }];
  });
  if (!lines.length) throw new Error("the answer names no release");
  return { lines };
}

/**
 * Ask one source, keeping its last good answer when it fails. The answer is remembered by its etag, so
 * a source that has nothing new sends nothing.
 * @param {{ url: string, reader: (body: any) => any, before?: any, fetchImpl: typeof fetch, now: () => Date, timeoutMs?: number, accept?: string, limit?: number }} options
 */
export async function readKept({ url, reader, before = null, fetchImpl, now, timeoutMs = 20_000, accept = "application/json", limit = maxBytes }) {
  try {
    const response = await fetchImpl(url, { headers: { Accept: accept, "User-Agent": `BoxPilot/${productVersion}`, ...(before?.etag && before.value ? { "If-None-Match": before.etag } : {}) }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 304 && before?.value) return { ...before, readAt: now().toISOString(), error: null };
    if (!response.ok) throw Object.assign(new Error(`it answered ${response.status}`), { status: response.status });
    const text = await response.text();
    if (text.length > limit) throw new Error("its answer is larger than expected");
    let body;
    try { body = JSON.parse(text); } catch { throw new Error("its answer is not JSON"); }
    const etag = response.headers.get("etag");
    return { value: reader(body), readAt: now().toISOString(), error: null, etag: etag && etag.length <= 200 ? etag : null };
  } catch (error) {
    const timedOut = error?.name === "TimeoutError";
    return { value: before?.value ?? null, readAt: before?.readAt ?? null, etag: before?.etag ?? null, error: timedOut ? "it did not answer in time" : String(error?.cause?.code ?? error?.message ?? error).slice(0, 160), failedAt: now().toISOString(), ...(error?.status === 404 ? { missing: true } : {}) };
  }
}

const readers = { node: readNodeIndex, nodeSupport: readSupport, php: readSupport, python: readSupport };

/**
 * @param {{ store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any }, fetchImpl?: typeof fetch, now?: () => Date, timeoutMs?: number }} dependencies
 */
export function createRuntimeReleases({ store, fetchImpl = globalThis.fetch, now = () => new Date(), timeoutMs = 20_000 }) {
  /** @type {Promise<any> | null} */
  let reading = null;
  const kept = () => {
    const value = store.getSetting(releasesSetting, {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  const readOne = (id, before) => readKept({ url: releaseSources[id].url, reader: readers[id], before, fetchImpl, now, timeoutMs });

  /** Read every source now; two callers at once share one read. */
  function refresh() {
    reading ??= (async () => {
      const before = kept();
      const ids = Object.keys(releaseSources);
      const answers = await Promise.all(ids.map((id) => readOne(id, before[id])));
      const next = Object.fromEntries(ids.map((id, index) => [id, answers[index]]));
      store.setSetting(releasesSetting, next, { updatedBy: null });
      return next;
    })().finally(() => { reading = null; });
    return reading;
  }

  /** @param {{ intervalMs?: number, firstAfterMs?: number }} [options] */
  function start({ intervalMs = 60 * 60_000, firstAfterMs = 45_000 } = {}) {
    const round = () => refresh().catch(logged("runtime releases"));
    const first = setTimeout(round, firstAfterMs);
    const timer = setInterval(round, intervalMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { current: kept, refresh, start };
}
