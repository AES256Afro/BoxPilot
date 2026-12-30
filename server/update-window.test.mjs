import { describe, expect, it } from "vitest";
import { imageStep, readWindow, registryWaitMs, saveWindow, windowAt, windowPlan, windowRule } from "./update-window.mjs";

const now = new Date("2026-12-23T14:10:00");
const memory = (values = {}) => { const kept = new Map(Object.entries(values)); return { getSetting: (key, fallback) => kept.get(key) ?? fallback, setSetting: (key, value) => kept.set(key, value) }; };
const settings = { enabled: true, startsAt: "04:30", endsAt: "06:30", kinds: ["security", "tools", "apps", "node"], by: "alex", since: null };
const clock = (date) => `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

describe("the window's settings", () => {
  it("is off, after the nightly backup, until the owner turns it on", () => {
    const store = memory();
    expect(readWindow(store)).toMatchObject({ enabled: false, startsAt: "04:30", endsAt: "06:30", kinds: ["security", "tools", "apps", "node"] });
    // Turned on in one press, it does not start merging in the owner's repositories.
    expect(saveWindow(store, { enabled: true }, { by: "alex", now: new Date("2026-12-23T10:00:00") })).toBeNull();
    expect(readWindow(store).kinds).not.toContain("repositories");
    saveWindow(store, { enabled: false }, { by: "alex", now: new Date("2026-12-23T10:00:00") });
    expect(saveWindow(store, { enabled: true }, { by: "alex", now })).toBeNull();
    expect(readWindow(store)).toMatchObject({ enabled: true, by: "alex", since: now.toISOString() });
  });

  it("refuses hours that are not a night, and says what to give instead", () => {
    const store = memory();
    const save = (patch) => saveWindow(store, patch, { by: "alex", now });
    expect(save({ startsAt: "4:30" })).toContain("such as 04:30");
    expect(save({ startsAt: "06:00" })).toContain("one to eight hours");
    expect(save({ startsAt: "12:00", endsAt: "06:30" })).toContain("one to eight hours");
    expect(save({ enabled: true, kinds: [] })).toContain("at least one kind");
    expect(save({ kinds: ["docker"] })).toContain("kinds must be");
    expect(readWindow(store).enabled).toBe(false);
    expect(save({ startsAt: "23:00", endsAt: "01:00" })).toBeNull();
  });

  it("keeps the day it was turned on when only the kinds change", () => {
    const store = memory();
    saveWindow(store, { enabled: true }, { by: "alex", now });
    saveWindow(store, { kinds: ["security"] }, { by: "alex", now: new Date("2026-12-25T10:00:00") });
    expect(readWindow(store)).toMatchObject({ since: now.toISOString(), kinds: ["security"] });
  });
});

describe("when the window is open", () => {
  const at = (moment, more = {}) => { const window = windowAt({ ...settings, ...more }, new Date(moment)); return [clock(window.startsAt), clock(window.endsAt), window.open]; };

  it("is the one the moment is in, or the next", () => {
    expect(at("2026-12-23T14:10:00")).toEqual(["12/24 04:30", "12/24 06:30", false]);
    expect(at("2026-12-24T04:30:00")).toEqual(["12/24 04:30", "12/24 06:30", true]);
    expect(at("2026-12-24T06:30:00")).toEqual(["12/25 04:30", "12/25 06:30", false]);
  });

  it("may run over midnight", () => {
    const late = { startsAt: "23:00", endsAt: "01:00" };
    expect(at("2026-12-24T00:30:00", late)).toEqual(["12/23 23:00", "12/24 01:00", true]);
    expect(at("2026-12-24T01:00:00", late)).toEqual(["12/24 23:00", "12/25 01:00", false]);
  });

  it("does not join one already under way when it is turned on", () => {
    expect(at("2026-12-24T05:00:00", { since: new Date("2026-12-24T04:59:00").toISOString() })).toEqual(["12/25 04:30", "12/25 06:30", false]);
  });
});

describe("how big a step an image makes", () => {
  it("reads the release from its tag, whatever the packager adds", () => {
    expect(imageStep("ghcr.io/a/b:v2.3.1", `ghcr.io/a/b:v2.3.2@sha256:${"a".repeat(64)}`)).toBe("patch");
    expect(imageStep("lscr.io/x/y:2.5.2.5491-ls157", "lscr.io/x/y:2.5.2.5500-ls160")).toBe("patch");
    expect(imageStep("lscr.io/x/y:1.9.2-ls173", "lscr.io/x/y:1.9.2-ls174")).toBe("patch");
    expect(imageStep("a:2026.11.6-ac11e14c5", "a:2026.12.1-bb11e14c5")).toBe("minor");
    expect(imageStep("a:34.0.5-apache", "a:35.0.0-apache")).toBe("major");
    expect(imageStep("a:0.26.0", "a:0.27.0")).toBe("major");
  });

  it("says nothing when the tags do not: another flavor, another image, no version, or a step back", () => {
    expect(imageStep("a:16.15-alpine", "a:16.15-bookworm")).toBeNull();
    expect(imageStep("a/app:1.0.0", "b/app:1.0.1")).toBeNull();
    expect(imageStep("a:260728", "a:260801")).toBeNull();
    expect(imageStep("a:latest", "a:latest")).toBeNull();
    expect(imageStep("a:1.2.4", "a:1.2.3")).toBeNull();
    // qBittorrent carries its library's version too, and that one may have moved further.
    expect(imageStep("a:5.2.3_v2.0.14-ls472", "a:5.2.4_v2.1.0-ls480")).toBeNull();
  });
});

describe("what goes in by itself", () => {
  const rule = (row, facts = {}) => windowRule({ id: row.id ?? row.kind, newest: "1.0.1", ...row }, /** @type {any} */ ({ settings, now, ...facts }));
  const app = (more = {}, manifest = {}) => ({ live: { id: "wiki", container: { running: true }, imageMoves: [{ service: "wiki", from: "a/wiki:1.0.0", to: "a/wiki:1.0.1" }], ...more }, manifest: { category: "Knowledge", ...manifest } });

  it("takes Ubuntu's security updates, and leaves its others, Docker and BoxPilot to the owner", () => {
    expect(rule({ kind: "packages", security: true }).runs).toBe(true);
    expect(rule({ kind: "php", security: true }).runs).toBe(true);
    for (const row of [{ kind: "packages", security: false }, { kind: "docker", security: true }, { kind: "boxpilot" }]) expect(rule(row)).toEqual({ runs: false, why: expect.any(String) });
  });

  it("takes an app's patch, unless anything about it says a person should look", () => {
    expect(rule({ kind: "app" }, { app: app() }).runs).toBe(true);
    const why = (live, manifest) => rule({ kind: "app" }, { app: app(live, manifest) }).why;
    expect(why({}, { category: "DNS" })).toContain("look up names");
    expect(why({ id: "cloudflared" })).toContain("reaching this server through it");
    expect(why({ container: { running: false } })).toContain("not running");
    expect(why({ imageMoves: [{ service: "wiki", from: "a/wiki:1.0.0", to: "a/wiki:1.1.0" }] })).toContain("minor version");
    expect(why({ imageMoves: [{ service: "wiki", from: "a/wiki:1.0.0", to: "a/wiki:1.0.1" }, { service: "db", from: "postgres:16.15-alpine", to: "postgres:17.2-alpine" }] })).toBe("Its db moves too, from 16.15-alpine to 17.2-alpine");
    expect(why({ imageMoves: [{ service: "wiki", from: "a/wiki:1.0.0", to: "a/wiki:1.0.1" }, { service: "cache", from: null, to: "valkey:9" }] })).toBe("It brings a new part, cache");
    // Its own version stays: a patch of its cache goes in, a bigger step of it waits, and "too" would be wrong.
    const parts = (from, to) => ({ partsOnly: true, imageMoves: [{ service: "cache", from, to }] });
    expect(rule({ kind: "app" }, { app: app(parts("valkey:9.1.1", "valkey:9.1.5")) }).runs).toBe(true);
    expect(why(parts("valkey:9.1.5", "valkey:9.2.0"))).toBe("Its cache moves, from 9.1.5 to 9.2.0");
    // An answer without the images is no reason to go ahead.
    expect(why({ imageMoves: null })).toContain("could not be read");
  });

  it("lets a release from npm or PyPI settle for three days", () => {
    const tool = { kind: "tool", step: "patch" };
    expect(rule(tool, { seenAt: new Date(now.getTime() - registryWaitMs - 1).toISOString() })).toEqual({ runs: true });
    expect(rule(tool, { seenAt: now.toISOString() })).toEqual({ runs: true, from: new Date(now.getTime() + registryWaitMs).toISOString() });
    expect(rule({ ...tool, step: "minor" }).runs).toBe(false);
    expect(rule({ ...tool, step: null }).why).toContain("do not say");
    // Composer from Ubuntu is one of Ubuntu's other updates.
    expect(rule(tool, { fromUbuntu: true }).why).toContain("Ubuntu's other updates");
  });

  it("gives a version up after two tries, and respects what was left out", () => {
    const tries = { "node@24.25.0": { count: 2, at: now.toISOString() } };
    expect(rule({ kind: "node", newest: "24.25.0" }, { tries }).why).toContain("tried this version twice");
    expect(rule({ kind: "node", newest: "24.25.1" }, { tries }).runs).toBe(true);
    expect(rule({ kind: "node" }, { settings: { ...settings, kinds: ["apps"] } }).why).toContain("left this kind out");
  });
});

describe("the order of a night", () => {
  const row = (kind, id, more = {}) => ({ kind, id, name: id, installed: "1.0.0", newest: "1.0.1", window: { runs: true }, ...more });
  const move = (operationId) => ({ operationId, parameters: {} });

  it("is security, tools, apps, other Node.js lines, and BoxPilot's own Node.js last", () => {
    const rows = [row("node", "node", { role: "boxpilot" }), row("node", "node26", { role: "beside" }), row("app", "app:wiki"), row("tool", "tool:npm"), row("packages", "packages"), row("tool", "tool:new", { window: { runs: true, from: new Date(now.getTime() + 1000).toISOString() } }), row("app", "app:held", { window: { runs: false, why: "no" } })];
    const moves = new Map(rows.map((entry) => [entry.id, move(`run ${entry.id}`)]));
    const plan = windowPlan({ rows, packages: [{ name: "openssl", version: "3.5.6" }, { name: "curl", version: "8.1" }], moves, tries: { "apt:curl@8.1": { count: 2, at: now.toISOString() } }, now });
    expect(plan.map((item) => item.id)).toEqual(["security", "tool:npm", "app:wiki", "node26", "node"]);
    expect(plan[0]).toMatchObject({ operationId: "apt.upgrade", parameters: { packages: ["openssl"] }, count: 1 });
    expect(plan.at(-1).restarts).toBe(true);
  });

  it("names no packages when security updates are left out", () => {
    expect(windowPlan({ rows: [row("packages", "packages", { window: { runs: false, why: "left out" } })], packages: [{ name: "openssl", version: "3.5.6" }], moves: new Map(), now })).toEqual([]);
  });
});
