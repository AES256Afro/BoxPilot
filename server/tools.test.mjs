import { describe, expect, it, vi } from "vitest";
import { createRuntimesService } from "./runtimes.mjs";
import { describeTools, toolNames } from "./tools.mjs";

const now = new Date("2026-12-23T14:10:00.000Z");
const readAt = "2026-12-23T14:00:00.000Z";
const kept = (value, more = {}) => ({ value, readAt, error: null, ...more });
const line = (version, node = null) => ({ version, node });
const report = (more = {}) => ({
  node: { boxpilot: { version: "24.24.0", line: 24, managed: true, npm: "11.21.2", globals: [{ name: "typescript", version: "5.9.2" }] }, beside: [], kept: [], switch: null },
  php: { lines: [{ line: "8.5", inUse: true, upstream: "8.5.4", updates: [] }], offered: "8.5" }, python: { lines: [] }, packages: [], listsReadAt: readAt, problems: [], ...more,
});
const none = { composer: { own: null, ubuntu: { version: null, upstream: null, candidate: "2.9.5-1" } }, pipx: { ubuntu: { version: "1.8.0-1", candidate: "1.8.0-1" }, owners: [] }, problems: [] };
const releases = {
  "npm:npm": kept({ latest: "12.2.3", node: "^24.15.0", lines: { 11: line("11.21.3"), 12: line("12.2.3", "^24.15.0") } }),
  "npm:typescript": kept({ latest: "7.1.2", node: ">=20", lines: { 5: line("5.9.3", ">=14.17"), 7: line("7.1.2", ">=20") } }),
  composer: kept({ latest: "2.11.4", php: "7.2.5" }), "pypi:yt-dlp": kept({ latest: "2026.12.12", python: ">=3.11" }),
};
const describeAll = (parts = {}) => describeTools({ report: report(), tools: none, releases, now, ...parts });
const row = (result, id) => result.rows.find((entry) => entry.id === id);
const pipx = (owner, more = {}) => ({ ...none, pipx: { ...none.pipx, owners: [{ owner, tools: [{ venv: "yt-dlp", name: "yt_dlp", version: "2026.11.12", pinned: false, python: "3.14.4", fromPypi: true, apps: ["yt-dlp"], ...more }] }] } });

describe("the command-line tools' rows", () => {
  it("offers the newest of the same major first, and the new major apart", () => {
    expect(row(describeAll(), "npm:boxpilot:typescript")).toMatchObject({
      state: "behind", step: "patch", newest: "5.9.3", where: "Node.js 24", action: { operationId: "runtime.npm.update", parameters: { target: "boxpilot", name: "typescript", version: "5.9.3" } },
      major: { version: "7.1.2", action: { parameters: { version: "7.1.2" } } },
    });
    const newestOfItsLine = report({ node: { ...report().node, boxpilot: { ...report().node.boxpilot, globals: [{ name: "typescript", version: "5.9.3" }] } } });
    expect(row(describeAll({ report: newestOfItsLine }), "npm:boxpilot:typescript")).toMatchObject({ state: "behind", step: "major", newest: "7.1.2", major: null });
  });

  it("keeps npm in the major that came with its Node.js, and says a newer one is out", () => {
    expect(row(describeAll(), "npm:boxpilot:npm")).toMatchObject({ state: "behind", newest: "11.21.3", major: null, note: expect.stringContaining("npm 12.2.3 is out") });
  });

  it("holds a release this Node.js, Python or PHP is too old for, with the reason", () => {
    const needsMore = { ...releases, "npm:typescript": kept({ latest: "5.9.3", node: ">=26", lines: { 5: line("5.9.3", ">=26") } }), "pypi:yt-dlp": kept({ latest: "2026.12.12", python: ">=3.15" }), composer: kept({ latest: "3.0.0", php: "8.6.0" }) };
    const tools = { ...pipx("alex"), composer: { ...none.composer, own: { path: "/usr/local/bin/composer", version: "2.11.4", problem: null } } };
    const result = describeAll({ tools, releases: needsMore });
    expect(row(result, "npm:boxpilot:typescript")).toMatchObject({ state: "held", reason: "5.9.3 needs Node.js >=26", action: null });
    expect(row(result, "pipx:alex:yt-dlp")).toMatchObject({ state: "held", reason: "2026.12.12 needs Python >=3.15, and it runs on 3.14.4", action: null });
    expect(row(result, "composer")).toMatchObject({ state: "held", reason: "3.0.0 needs PHP 8.6.0, and this server has 8.5.4", action: null });
    expect(result.counts).toMatchObject({ held: 3 });
  });

  it("updates a person's pipx tool as that person, and leaves a pinned one", () => {
    expect(row(describeAll({ tools: pipx("alex") }), "pipx:alex:yt-dlp")).toMatchObject({ state: "behind", action: { operationId: "runtime.pipx.update", parameters: { owner: "alex", name: "yt-dlp", version: "2026.12.12" } } });
    expect(row(describeAll({ tools: pipx(null) }), "pipx::yt-dlp").action.parameters).toEqual({ name: "yt-dlp", version: "2026.12.12" });
    expect(row(describeAll({ tools: pipx("alex", { pinned: true }) }), "pipx:alex:yt-dlp")).toMatchObject({ state: "held", reason: "It is pinned in pipx" });
    expect(describeAll({ tools: pipx("alex"), people: false }).rows.some((entry) => entry.kind === "pipx")).toBe(false);
  });

  it("never says up to date from a registry that failed or was not asked, but still says what it knew", () => {
    const failed = { ...releases, "npm:typescript": { ...releases["npm:typescript"], error: "it answered 503" }, "npm:npm": kept({ latest: "11.21.2", node: null, lines: {} }, { error: "it answered 503" }) };
    const result = describeAll({ releases: failed });
    expect(row(result, "npm:boxpilot:typescript").state).toBe("behind");
    expect(row(result, "npm:boxpilot:npm")).toMatchObject({ state: "unknown", reason: "npmjs.com could not be read: it answered 503" });
    expect(result.failed).toBe(2);
    expect(row(describeAll({ releases: {} }), "npm:boxpilot:npm")).toMatchObject({ state: "unknown", newest: null, reason: "npmjs.com has not been read yet" });
  });

  it("names apart what no registry has", () => {
    const own = report({ node: { ...report().node, boxpilot: { ...report().node.boxpilot, globals: [{ name: "@home/mine", version: "1.0.0" }] } } });
    const result = describeAll({ report: own, tools: pipx("alex", { fromPypi: false }), releases: { ...releases, "npm:@home/mine": { value: null, readAt: null, error: "it answered 404", missing: true } } });
    expect(result.unwatched.map((entry) => [entry.name, entry.why])).toEqual([["@home/mine", "npmjs.com does not have it"], ["yt-dlp", "it was not installed from PyPI"]]);
    expect(result.failed).toBe(0);
  });

  it("offers Composer where there is PHP, and pipx where it is not installed", () => {
    expect(describeAll().offers.map((offer) => [offer.id, offer.action.operationId])).toEqual([["composer", "runtime.composer.install"]]);
    expect(describeAll({ report: report({ php: { lines: [], offered: "8.5" } }) }).offers).toEqual([]);
    expect(describeAll({ tools: { ...none, pipx: { ubuntu: { version: null, candidate: "1.8.0-1" }, owners: [] } } }).offers.map((offer) => offer.id)).toContain("pipx");
    // Nobody knows what is there when it could not be read.
    expect(describeAll({ tools: { error: "timed out" } })).toMatchObject({ offers: [], error: "timed out" });
  });

  it("takes Ubuntu's Composer from Ubuntu", () => {
    const tools = { ...none, composer: { own: null, ubuntu: { version: "2.9.5-1", upstream: "2.9.5", candidate: "2.9.6-1" } } };
    expect(row(describeAll({ tools, report: report({ packages: [{ name: "composer", security: true }] }) }), "composer")).toMatchObject({ state: "behind", action: { operationId: "apt.upgrade", parameters: { packages: ["composer"] } }, note: "getcomposer.org is at 2.11.4" });
    expect(row(describeAll({ tools }), "composer")).toMatchObject({ state: "current", action: null });
  });
});

describe("asking the registries", () => {
  const service = (toolReleases, tools = pipx("alex")) => createRuntimesService(/** @type {any} */ ({
    now: () => now, store: { getSetting: (_key, fallback) => fallback, setSetting: () => {} }, toolReleases,
    releases: { current: () => ({}), refresh: async () => ({}), start: () => () => {} },
    helper: { request: async (operation) => { if (operation !== "runtimes.tools.inspect") return report(); if (tools instanceof Error) throw tools; return tools; } },
  }));

  it("asks about what is installed, PyPI's names in its own spelling", () => {
    expect(toolNames({ report: report(), tools: pipx("alex") })).toEqual(["composer", "npm:npm", "npm:typescript", "pypi:yt-dlp"]);
  });

  it("asks at once when somebody pressed, and once behind the answer for a tool nobody asked about", async () => {
    const toolReleases = { current: vi.fn(() => ({ composer: releases.composer })), refresh: vi.fn(async () => releases) };
    const runtimes = service(toolReleases);
    expect((await runtimes.inspect()).tools.rows.find((entry) => entry.name === "typescript").state).toBe("unknown");
    await runtimes.inspect();
    expect(toolReleases.refresh).toHaveBeenCalledTimes(1);
    expect((await runtimes.inspect({ refresh: true })).tools.rows.find((entry) => entry.name === "typescript").state).toBe("behind");
  });

  it("keeps what it knew of people's tools when their homes could not be read", async () => {
    const toolReleases = { current: () => releases, refresh: vi.fn(async () => releases) };
    const result = await service(toolReleases, /** @type {any} */ (new Error("timed out"))).inspect({ refresh: true });
    expect(result.tools.error).toBe("timed out");
    expect(toolReleases.refresh.mock.calls[0]).toEqual([expect.arrayContaining(["pypi:yt-dlp"])]);
  });
});
