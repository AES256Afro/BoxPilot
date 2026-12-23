import { describe, expect, it, vi } from "vitest";
import { createRuntimesService, describeRuntimes, securityBetween } from "./runtimes.mjs";
import { judgeVersion, supportOf } from "./update-state.mjs";
import { compareNodeVersions } from "./node-runtime.mjs";

const now = new Date("2026-12-23T14:10:00.000Z");
const readAt = "2026-12-23T14:00:00.000Z";
const kept = (lines, more = {}) => ({ value: { lines }, readAt, error: null, ...more });
const knownReleases = (more = {}) => ({
  node: kept([{ line: 26, newest: "26.15.1", date: "2026-12-17", npm: "11.21.3", lts: true, security: [] }, { line: 24, newest: "24.24.0", date: "2026-12-07", npm: "11.21.3", lts: true, security: ["24.24.0", "24.18.0"] }, { line: 20, newest: "20.20.2", date: "2026-03-24", npm: "10.8.2", lts: true, security: [] }]),
  nodeSupport: kept([{ line: "26", supportedUntil: "2029-04-30" }, { line: "24", supportedUntil: "2028-04-30" }, { line: "20", supportedUntil: "2026-04-30" }]),
  php: kept([{ line: "8.6", newest: "8.6.1", supportedUntil: "2030-12-31" }, { line: "8.5", newest: "8.5.14", supportedUntil: "2029-12-31" }]),
  python: kept([{ line: "3.15", newest: "3.15.3", supportedUntil: "2031-10-31" }, { line: "3.14", newest: "3.14.11", supportedUntil: "2030-10-31" }]),
  ...more,
});
const php = { line: "8.5", package: "php8.5-cli", version: "8.5.4-0ubuntu1.8", upstream: "8.5.4", candidate: "8.5.4-0ubuntu1.9", inUse: true, updates: ["php8.5-cli", "php8.5-common"], security: true };
const python = { line: "3.14", package: "python3.14", version: "3.14.4-1ubuntu0.2", upstream: "3.14.4", candidate: "3.14.4-1ubuntu0.2", inUse: true, updates: [], security: false };
const report = ({ node = {}, ...more } = {}) => ({
  architecture: "x64",
  node: { boxpilot: { link: "/usr/local/bin/node", path: "/opt/node-v24.19.0/bin/node", version: "24.19.0", line: 24, folder: "/opt/node-v24.19.0", managed: true, problem: null, npm: "11.17.0", globals: [] }, beside: [], kept: [], switch: null, ...node },
  php: { lines: [php], offered: "8.5", offeredVersion: "2:8.5+99ubuntu1" }, python: { lines: [python] }, ubuntuNode: null, listsReadAt: "2026-12-23T06:00:00.000Z", problems: [], ...more,
});
const describeWith = (changes = {}, releases = knownReleases()) => describeRuntimes({ report: report(changes), releases, now });
const row = (result, id) => result.rows.find((entry) => entry.id === id);

describe("what a version row may say", () => {
  const judge = (facts) => judgeVersion({ installed: "24.24.0", newest: "24.24.0", compare: compareNodeVersions, source: { readAt, error: null }, now, sourceName: "nodejs.org", ...facts });

  it("says up to date only from a read that worked and is recent", () => {
    expect(judge({}).state).toBe("current");
    expect(judge({ source: { readAt, error: "it answered 503" } })).toEqual({ state: "unknown", reason: "nodejs.org could not be read: it answered 503" });
    expect(judge({ source: { readAt: "2026-12-21T14:00:00.000Z", error: null } })).toEqual({ state: "unknown", reason: "nodejs.org was last read more than a day ago" });
    expect(judge({ source: null, newest: null })).toEqual({ state: "unknown", reason: "nodejs.org has not been read yet" });
    expect(judge({ newest: null }).state).toBe("unknown");
    expect(judge({ installed: null }).state).toBe("unknown");
  });

  it("still says behind from an old read: a newer release does not go away", () => {
    expect(judge({ installed: "24.19.0", source: { readAt: "2026-12-01T14:00:00.000Z", error: "ENOTFOUND" } }).state).toBe("behind");
  });

  it("counts support through its last day", () => {
    expect(supportOf("2026-12-23", now)).toMatchObject({ days: 1, state: "soon" });
    expect(supportOf("2026-12-22", now)).toMatchObject({ state: "ended" });
    expect(supportOf("2028-04-30", now).state).toBe("ok");
    expect(supportOf(null, now)).toBeNull();
  });
});

describe("the runtimes page's rows", () => {
  it("shows BoxPilot's Node behind a security release, with the operation that moves it", () => {
    const result = describeWith();
    expect(row(result, "node")).toMatchObject({ name: "Node.js 24", installed: "24.19.0", newest: "24.24.0", state: "behind", security: true, support: { until: "2028-04-30", state: "ok" }, action: { operationId: "runtime.node.update", parameters: { version: "24.24.0" } } });
    // Ubuntu's own packages: every one built from the same source, by apt.
    expect(row(result, "php8.5")).toMatchObject({ state: "behind", security: true, newest: "8.5.4-0ubuntu1.9", upstreamNewest: "8.5.14", action: { operationId: "apt.upgrade", parameters: { packages: ["php8.5-cli", "php8.5-common"] } } });
    expect(row(result, "python3.14")).toMatchObject({ state: "current", action: null });
    expect(result.counts).toEqual({ current: 1, behind: 2, held: 0, unknown: 0 });
  });

  it("does not call an update a security one when no hole was fixed in between", () => {
    expect(securityBetween(["24.18.0"], "24.19.0", "24.24.0")).toBe(false);
    expect(securityBetween(["24.25.0"], "24.19.0", "24.24.0")).toBe(false);
    expect(securityBetween(["24.22.1"], "24.19.0", "24.24.0")).toBe(true);
  });

  it("holds a Node somebody installed by hand, and offers no button for it", () => {
    const own = { ...report().node.boxpilot, managed: false, folder: null, problem: "/usr/local/bin/node leads to /usr/bin/node, which BoxPilot's installer did not put there" };
    expect(row(describeWith({ node: { boxpilot: own } }), "node")).toMatchObject({ state: "held", action: null, reason: expect.stringContaining("so BoxPilot does not move it") });
  });

  it("offers the supported long-term lines that are not here, and none that ended", () => {
    const result = describeWith();
    expect(result.offers.map((offer) => offer.id)).toEqual(["node26"]);
    expect(result.offers[0].action).toEqual({ operationId: "runtime.node.install", parameters: { version: "26.15.1" } });
    // Without the dates nobody knows which ended.
    expect(describeWith({}, knownReleases({ nodeSupport: { value: null, readAt: null, error: "ENOTFOUND" } })).offers).toEqual([]);
  });

  it("offers PHP when it is not installed, but not when dpkg could not be asked", () => {
    const none = { lines: [], offered: "8.5", offeredVersion: "2:8.5+99ubuntu1" };
    expect(describeWith({ php: none }).offers.find((offer) => offer.id === "php")).toMatchObject({ name: "PHP 8.5", action: { operationId: "apt.install", parameters: { packages: expect.arrayContaining(["php-cli", "php-mbstring"]) } } });
    expect(describeWith({ php: none, problems: [{ source: "dpkg", message: "x" }] }).offers.some((offer) => offer.id === "php")).toBe(false);
  });

  it("does not vouch for Ubuntu's packages from lists that are old, undated or unread", () => {
    expect(row(describeWith({ listsReadAt: "2026-12-20T06:00:00.000Z" }), "python3.14")).toMatchObject({ state: "unknown", reason: expect.stringContaining("more than a day old") });
    expect(row(describeWith({ listsReadAt: null }), "python3.14").state).toBe("unknown");
    expect(row(describeWith({ problems: [{ source: "apt", message: "Ubuntu's list of updates could not be read" }] }), "python3.14")).toMatchObject({ state: "unknown", reason: "Ubuntu's list of updates could not be read" });
    // What is known to wait still says so.
    expect(row(describeWith({ listsReadAt: null }), "php8.5").state).toBe("behind");
  });

  it("moves a line beside BoxPilot's by installing its newer release, and offers to remove it", () => {
    const result = describeWith({ node: { beside: [{ line: 26, version: "26.14.0", folder: "/opt/node-v26.14.0", npm: "11.20.0", globals: [] }] } });
    expect(row(result, "node26")).toMatchObject({ state: "behind", action: { operationId: "runtime.node.install", parameters: { version: "26.15.1" } }, remove: { operationId: "runtime.node.remove", parameters: { line: 26 } } });
    expect(result.offers.some((offer) => offer.id === "node26")).toBe(false);
  });
});

describe("telling the owner how a switch ended", () => {
  const setup = (last) => {
    const settings = new Map();
    const tell = vi.fn(async () => {});
    const current = { last };
    const helper = { request: vi.fn(async (operation) => { if (operation === "runtimes.tools.inspect") throw new Error("not read here"); return report({ node: { switch: current.last } }); }) };
    const store = { getSetting: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback), setSetting: (key, value) => settings.set(key, value) };
    const releases = { current: vi.fn(() => knownReleases()), refresh: vi.fn(async () => knownReleases()), start: () => () => {} };
    return { tell, current, releases, service: createRuntimesService({ helper, releases, store, alerts: { tell }, now: () => now }) };
  };
  const ended = (state, more = {}) => ({ state, from: { version: "24.19.0" }, to: { version: "24.24.0" }, stagedAt: "2026-12-23T04:30:00.000Z", at: "2026-12-23T04:41:00.000Z", waiting: false, ...more });

  it("says once that it was put back, with why, and again for the next time", async () => {
    const { service, tell, current } = setup(ended("rolled-back", { reason: "BoxPilot did not answer" }));
    expect(await service.tellSwitch()).toEqual({ told: true });
    expect(await service.tellSwitch()).toEqual({ told: false });
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toMatchObject({ key: "runtime.node.switch", title: "BoxPilot's Node.js update was put back", message: "BoxPilot is back on Node.js 24.19.0, because on 24.24.0 BoxPilot did not answer." });
    current.last = ended("failed", { at: "2026-12-24T04:41:00.000Z", reason: "it fell over", after: "boxpilot.service is not running" });
    await service.tellSwitch();
    expect(tell.mock.calls[1][0]).toMatchObject({ priority: "high", message: expect.stringContaining("still not well: boxpilot.service is not running") });
  });

  it("says nothing about one that worked, is waiting, or never was", async () => {
    for (const last of [ended("done"), ended("staged", { at: undefined, waiting: true }), ended("switching", { at: "2026-12-23T14:09:00.000Z" }), null]) {
      const { service, tell } = setup(last);
      expect(await service.tellSwitch()).toEqual({ told: false });
      expect(tell).not.toHaveBeenCalled();
    }
  });

  it("notices one that was lost or cut off, which left no record of its end", async () => {
    const lost = setup(ended("staged", { at: undefined }));
    expect((await lost.service.inspect()).switch.state).toBe("lost");
    await lost.service.tellSwitch();
    expect(lost.tell.mock.calls[0][0].message).toContain("stays on Node.js 24.19.0");
    const cut = setup(ended("switching"));
    expect((await cut.service.inspect()).switch.state).toBe("cut-off");
    await cut.service.tellSwitch();
    expect(cut.tell.mock.calls[0][0].title).toContain("cut off");
  });

  it("asks the internet only when it is told to", async () => {
    const { service, releases } = setup(null);
    await service.inspect();
    expect(releases.refresh).not.toHaveBeenCalled();
    await service.inspect({ refresh: true });
    expect(releases.refresh).toHaveBeenCalledOnce();
  });
});
