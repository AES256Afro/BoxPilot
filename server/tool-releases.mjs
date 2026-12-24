/**
 * The newest releases of the command-line tools on this server: npm packages from npmjs.com, pipx's
 * from PyPI, and Composer from getcomposer.org. Only the names of what is installed are asked for,
 * each on its own, every hour (runtimes.mjs calls it after reading the server). Kept as
 * runtime-releases.mjs keeps its own: a failed read adds the error and leaves the last good answer.
 */
import { readKept } from "./runtime-releases.mjs";
import { compareSemver, majorOf, plainVersionPattern } from "./tool-versions.mjs";

const releasesSetting = "toolReleases";
/** A package with thousands of releases (typescript) answers with 9 MB, once: then its etag says nothing changed. */
const maxAnswerBytes = 40 * 1024 * 1024;
const maxNames = 200;
const together = 4;
const short = (value) => (typeof value === "string" ? value.slice(0, 200) : null);

export const npmNamePattern = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
export const pypiNamePattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

/** npm's list, reduced to the newest release and the newest of each of the last ten major lines, with the Node.js each needs. */
export function readNpmPackage(body) {
  const latest = body?.["dist-tags"]?.latest;
  const versions = body?.versions;
  if (typeof latest !== "string" || !versions || typeof versions !== "object") throw new Error("the answer has an unexpected shape");
  const lines = {};
  for (const [version, entry] of Object.entries(versions)) {
    // Nothing above what the author calls latest: a next major is published before it is recommended.
    if (!plainVersionPattern.test(version) || /** @type {any} */ (entry)?.deprecated || compareSemver(version, latest) === 1) continue;
    const major = majorOf(version);
    if (!lines[major] || compareSemver(version, lines[major].version) === 1) lines[major] = { version, node: short(/** @type {any} */ (entry)?.engines?.node) };
  }
  const kept = Object.keys(lines).map(Number).sort((left, right) => right - left).slice(0, 10);
  return { latest, node: short(versions[latest]?.engines?.node), lines: Object.fromEntries(kept.map((major) => [major, lines[major]])) };
}

export function readPypiPackage(body) {
  const latest = body?.info?.version;
  if (typeof latest !== "string" || body.info.yanked === true) throw new Error("the answer names no release");
  return { latest: latest.slice(0, 64), python: short(body.info.requires_python) };
}

/** `min-php` is PHP's own number: 70205 is 7.2.5. */
export function readComposer(body) {
  const newest = Array.isArray(body?.stable) ? body.stable.find((entry) => plainVersionPattern.test(entry?.version ?? "") && entry.lts !== true) : null;
  if (!newest) throw new Error("the answer names no release");
  const php = Number(newest["min-php"]);
  return { latest: newest.version, php: Number.isInteger(php) && php > 0 ? `${Math.floor(php / 10_000)}.${Math.floor(php / 100) % 100}.${php % 100}` : null };
}

/**
 * When each release the rows can offer was first seen here. npm's short answer carries no dates, and
 * the update window lets a release settle before it installs it by itself.
 */
function firstSeen(value, before, at) {
  const versions = [value?.latest, ...Object.values(value?.lines ?? {}).map((line) => line.version)].filter(Boolean);
  return Object.fromEntries(versions.map((version) => [version, before?.[version] ?? at]));
}

function sourceFor(id) {
  if (id === "composer") return { url: "https://getcomposer.org/versions", reader: readComposer };
  const name = id.slice(id.indexOf(":") + 1);
  if (id.startsWith("npm:") && npmNamePattern.test(name)) return { url: `https://registry.npmjs.org/${name.replace("/", "%2f")}`, reader: readNpmPackage, accept: "application/vnd.npm.install-v1+json" };
  if (id.startsWith("pypi:") && pypiNamePattern.test(name)) return { url: `https://pypi.org/pypi/${name}/json`, reader: readPypiPackage };
  return null;
}

/**
 * @param {{ store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any }, fetchImpl?: typeof fetch, now?: () => Date, timeoutMs?: number }} dependencies
 */
export function createToolReleases({ store, fetchImpl = globalThis.fetch, now = () => new Date(), timeoutMs = 60_000 }) {
  /** @type {Promise<any> | null} */
  let reading = null;
  const kept = () => {
    const value = store.getSetting(releasesSetting, {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  /** Ask about these tools now; what is no longer installed is forgotten. Two callers at once share one read. */
  function refresh(ids) {
    reading ??= (async () => {
      const before = kept();
      const wanted = [...new Set(ids)].sort().filter((id) => sourceFor(id)).slice(0, maxNames);
      const next = {};
      const queue = [...wanted];
      await Promise.all(Array.from({ length: together }, async () => {
        for (let id = queue.shift(); id; id = queue.shift()) {
          const answer = await readKept({ .../** @type {any} */ (sourceFor(id)), before: before[id] ?? null, fetchImpl, now, timeoutMs, limit: maxAnswerBytes });
          next[id] = { ...answer, seen: firstSeen(answer.value, before[id]?.seen, now().toISOString()) };
        }
      }));
      store.setSetting(releasesSetting, next, { updatedBy: null });
      return next;
    })().finally(() => { reading = null; });
    return reading;
  }

  return { current: kept, refresh };
}
