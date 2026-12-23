import { describe, expect, it, vi } from "vitest";
import { createRuntimeReleases, readNodeIndex, readSupport, releaseSources } from "./runtime-releases.mjs";

const release = (version, more = {}) => ({ version, date: "2026-12-07", npm: "11.21.3", lts: false, security: false, files: [], ...more });
const nodeIndex = [release("v27.0.0-alpha.0.5.0", { date: "2026-12-23" }), release("v26.15.1", { date: "2026-12-17", lts: "Lithium" }), release("v26.14.0", { security: true }), release("v24.9.0"), release("v24.24.0", { lts: "Krypton", security: true }), release("v18.20.0", { lts: "Hydrogen" })];
const support = (...lines) => ({ schema_version: "1.2.0", result: { releases: lines.map(([name, eolFrom, latest]) => ({ name, isEol: false, eolFrom, latest: { name: latest, date: "2026-12-17" } })) } });
const answers = () => ({
  [releaseSources.node.url]: nodeIndex,
  [releaseSources.nodeSupport.url]: support(["26", "2029-04-30", "26.15.1"], ["24", "2028-04-30", "24.24.0"]),
  [releaseSources.php.url]: support(["8.5", "2029-12-31", "8.5.14"]),
  [releaseSources.python.url]: support(["3.14", "2030-10-31", "3.14.11"]),
});

function setup() {
  const settings = new Map();
  const store = { getSetting: (key, fallback) => (settings.has(key) ? structuredClone(settings.get(key)) : fallback), setSetting: (key, value) => { settings.set(key, structuredClone(value)); return value; } };
  const site = answers();
  let at = Date.parse("2026-12-23T14:00:00.000Z");
  const fetchImpl = vi.fn(async (url) => {
    const answer = site[url];
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : new Response(typeof answer === "string" ? answer : JSON.stringify(answer), { headers: { etag: "\"one\"" } });
  });
  return { settings, store, site, fetchImpl, later: (minutes) => { at += minutes * 60_000; }, releases: createRuntimeReleases({ store, fetchImpl, now: () => new Date(at) }) };
}

describe("reading nodejs.org's release list", () => {
  it("takes the newest release of each line by number, and leaves prereleases and old lines out", () => {
    expect(readNodeIndex(nodeIndex).lines).toEqual([
      { line: 26, newest: "26.15.1", date: "2026-12-17", npm: "11.21.3", lts: true, security: ["26.14.0"] },
      { line: 24, newest: "24.24.0", date: "2026-12-07", npm: "11.21.3", lts: true, security: ["24.24.0"] },
    ]);
  });

  it("calls an answer of another shape a failure, not an empty list", () => {
    expect(() => readNodeIndex({ releases: [] })).toThrow(/unexpected shape/);
    expect(() => readNodeIndex([])).toThrow(/names no release/);
    expect(() => readSupport({})).toThrow(/unexpected shape/);
    expect(() => readSupport({ result: { releases: [{ name: "<b>8</b>" }] } })).toThrow(/names no release/);
  });
});

describe("keeping the newest releases", () => {
  it("reads every source and keeps the answers for the next start", async () => {
    const { releases, store, fetchImpl } = setup();
    await releases.refresh();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    const kept = createRuntimeReleases({ store }).current();
    expect(kept.python).toMatchObject({ readAt: "2026-12-23T14:00:00.000Z", error: null, value: { lines: [{ line: "3.14", newest: "3.14.11", supportedUntil: "2030-10-31", supported: true }] } });
  });

  it("keeps the last good answer of a source that fails, with its own time and the error", async () => {
    const { releases, site, later } = setup();
    await releases.refresh();
    later(60);
    site[releaseSources.node.url] = Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    site[releaseSources.php.url] = "<html>sign in to the hotel Wi-Fi</html>";
    site[releaseSources.python.url] = new Response("no", { status: 503 });
    const after = await releases.refresh();
    expect(after.node).toMatchObject({ readAt: "2026-12-23T14:00:00.000Z", error: "ENOTFOUND", failedAt: "2026-12-23T15:00:00.000Z" });
    expect(after.node.value.lines[1].newest).toBe("24.24.0");
    expect(after.php.error).toBe("its answer is not JSON");
    expect(after.python.error).toBe("it answered 503");
    // The one that answered is not held back by the others.
    expect(after.nodeSupport).toMatchObject({ readAt: "2026-12-23T15:00:00.000Z", error: null });
  });

  it("counts \"nothing changed\" as a read, and asks for it with the answer's own tag", async () => {
    const { releases, site, fetchImpl, later } = setup();
    await releases.refresh();
    later(60);
    site[releaseSources.node.url] = new Response(null, { status: 304 });
    const after = await releases.refresh();
    expect(after.node).toMatchObject({ readAt: "2026-12-23T15:00:00.000Z", error: null });
    expect(after.node.value.lines).toHaveLength(2);
    expect(fetchImpl.mock.calls.filter(([url]) => url === releaseSources.node.url)[1][1].headers["If-None-Match"]).toBe("\"one\"");
  });

  it("makes one read for two callers at once", async () => {
    const { releases, fetchImpl } = setup();
    await Promise.all([releases.refresh(), releases.refresh()]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
