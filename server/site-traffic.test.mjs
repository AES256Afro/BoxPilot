import { describe, expect, it, vi } from "vitest";
import { createSiteTrafficService, keepDays, mergeDays, normalizeSiteTrafficSettings, siteFigures, siteTrafficDaysKey, siteTrafficLatestKey } from "./site-traffic.mjs";

const now = new Date("2026-12-20T12:00:00Z");

function settingsStore() {
  const values = new Map();
  return { values, getSetting: (key, fallback = null) => (values.has(key) ? structuredClone(values.get(key)) : fallback), setSetting: (key, value) => { values.set(key, structuredClone(value)); } };
}

/** `count` days ending yesterday, each with `visitors` visitors (or what `visitorsOn` says). */
function daysBefore(count, visitors, visitorsOn = () => visitors) {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(now.getTime() - (count - index) * 86_400_000).toISOString().slice(0, 10);
    const people = visitorsOn(index, date);
    return [date, people * 10, people * 4, people * 50_000, people * 20_000, people * 3, people, 1];
  });
}

describe("settings", () => {
  it("keep a known cadence and default to every six hours", () => {
    expect(normalizeSiteTrafficSettings({ everyHours: 5 })).toEqual({ enabled: true, everyHours: 6, ownAddresses: [] });
    expect(normalizeSiteTrafficSettings({ enabled: false, everyHours: 12 })).toEqual({ enabled: false, everyHours: 12, ownAddresses: [] });
  });

  it("keep the owner's own addresses as single canonical addresses, once each", () => {
    expect(normalizeSiteTrafficSettings({ ownAddresses: [" 203.0.113.7 ", "2001:DB8:0:0::1", "203.0.113.7", "203.0.113.0/24", "nonsense", 5] }).ownAddresses).toEqual(["203.0.113.7", "2001:db8::1"]);
  });
});

describe("kept daily rows", () => {
  it("take a run's figure for a day over the kept one, drop broken rows, and stop at the limit", () => {
    const merged = mergeDays([["2026-12-01", 1, 0, 0, 0, 0, 1, 0], ["bad"], ["2026-12-02", 1, 0, 0, 0, 0, 1, 0]], [["2026-12-02", 9, 0, 0, 0, 0, 3, 0]]);
    expect(merged).toEqual([["2026-12-01", 1, 0, 0, 0, 0, 1, 0], ["2026-12-02", 9, 0, 0, 0, 0, 3, 0]]);
    expect(mergeDays(daysBefore(keepDays + 20, 5), [])).toHaveLength(keepDays);
  });
});

describe("a site's figures", () => {
  it("call a day with twice the usual visitors busier, against the median of the four weeks before it", () => {
    const rows = daysBefore(30, 50, (index) => (index === 29 ? 140 : 50));
    const figures = siteFigures(rows, "2026-12-20");
    expect(figures.baseline).toMatchObject({ days: 28, visitors: 50, requests: 500 });
    expect(figures.yesterday).toMatchObject({ date: "2026-12-19", visitors: 140 });
    expect(figures).toMatchObject({ trend: "busier", ratio: 2.8 });
    expect(figures.last30).toMatchObject({ days: 30, visitorsPerDay: 53, cachedShare: 0.4 });
    expect(figures.daily).toHaveLength(30);
  });

  it("call a quiet day quieter only for a site with visitors to lose, and a young site new", () => {
    expect(siteFigures(daysBefore(30, 50, (index) => (index === 29 ? 10 : 50)), "2026-12-20").trend).toBe("quieter");
    expect(siteFigures(daysBefore(30, 4, (index) => (index === 29 ? 0 : 4)), "2026-12-20").trend).toBe("normal");
    expect(siteFigures(daysBefore(4, 50), "2026-12-20")).toMatchObject({ trend: "new", baseline: null });
  });

  it("leave today's partial day out of yesterday and the baseline", () => {
    const rows = [...daysBefore(10, 20), ["2026-12-20", 5, 0, 0, 0, 1, 2, 0]];
    const figures = siteFigures(rows, "2026-12-20");
    expect(figures.today).toMatchObject({ date: "2026-12-20", visitors: 2 });
    expect(figures.yesterday.date).toBe("2026-12-19");
  });
});

describe("the site traffic service", () => {
  const zone = (id, name, rows, extra = {}) => ({ id, name, hosting: { kind: "server", label: "This server" }, days: rows, hours: [["2026-12-20T11:00:00Z", 10, 2000, 500, 4, 3]], countries: [{ country: "US", requests: 9, bytes: 1 }], statuses: [], browsers: [], paths: null, ...extra });

  it("reads a year on its first run and five weeks after, and keeps the days by domain", async () => {
    const store = settingsStore();
    let clock = now.getTime();
    const helper = { request: vi.fn(async () => ({ startedAt: now.toISOString(), finishedAt: now.toISOString(), zones: [zone("a", "busy.example", daysBefore(30, 50)), zone("b", "quiet.example", daysBefore(30, 0), { hosting: { kind: "none", label: "No website" } })], error: null })) };
    const service = createSiteTrafficService({ store, helper, now: () => new Date(clock) });
    await service.tick();
    expect(helper.request).toHaveBeenLastCalledWith("traffic.collect", { backfillDays: 364 }, expect.anything());
    expect(Object.keys(store.values.get(siteTrafficDaysKey))).toEqual(["a", "b"]);
    expect(store.values.get(siteTrafficLatestKey).zones[0]).not.toHaveProperty("days");
    await service.tick();
    expect(helper.request).toHaveBeenCalledTimes(1);
    clock += 7 * 3600_000;
    await service.tick();
    expect(helper.request).toHaveBeenLastCalledWith("traffic.collect", { backfillDays: 35 }, expect.anything());
    expect(service.status().totals.own).toBeNull();

    const status = service.status();
    expect(status.sites.map((site) => site.name)).toEqual(["busy.example", "quiet.example"]);
    expect(status.sites[1].hasWebsite).toBe(false);
    expect(status.totals).toMatchObject({ sites: 1, lastDay: { requests: 10, bytes: 2000, pageViews: 4 } });
    expect(status.sites[0].lastDay.hourly).toEqual([{ at: "2026-12-20T11:00:00Z", requests: 10, bytes: 2000, pageViews: 4, visitors: 3 }]);
    expect(status.permission).toBe("Zone · Analytics · Read");
  });

  it("asks for the owner's own share of the last day once addresses are set, and adds it up", async () => {
    const store = settingsStore();
    const helper = { request: vi.fn(async () => ({ zones: [zone("a", "busy.example", daysBefore(30, 50), { own: { requests: 4, bytes: 400 } }), zone("b", "calm.example", daysBefore(30, 20), { own: { requests: 0, bytes: 0 } }), zone("c", "unread.example", daysBefore(30, 20), { own: null })], error: null })) };
    const service = createSiteTrafficService({ store, helper, now: () => now });
    service.setSettings({ ownAddresses: ["203.0.113.7"] });
    await service.run("owner");
    expect(helper.request).toHaveBeenLastCalledWith("traffic.collect", { backfillDays: 364, ownAddresses: ["203.0.113.7"] }, expect.anything());
    const status = service.status();
    expect(status.sites.map((site) => [site.name, site.own])).toEqual([["busy.example", { requests: 4, bytes: 400 }], ["calm.example", { requests: 0, bytes: 0 }], ["unread.example", null]]);
    expect(status.totals.own).toEqual({ requests: 4, bytes: 400 });
  });

  it("keeps the last good detail when a read fails, and says why", async () => {
    const store = settingsStore();
    let clock = now.getTime();
    const answers = [
      { zones: [zone("a", "busy.example", daysBefore(30, 50))], error: null },
      { zones: [{ id: "a", name: "busy.example", error: "refused" }], error: "Cloudflare did not accept this token. This step needs Zone · Analytics · Read.", needsPermission: "Zone · Analytics · Read" },
    ];
    const service = createSiteTrafficService({ store, helper: { request: async () => answers.shift() }, now: () => new Date(clock) });
    await service.run("owner");
    clock += 2 * 60_000;
    await service.run("owner");
    const status = service.status();
    expect(status.sites[0].countries).toHaveLength(1);
    expect(status.lastRun.lastAttempt).toMatchObject({ needsPermission: "Zone · Analytics · Read" });
  });

  it("refuses a second read while one runs or one just ended", async () => {
    const store = settingsStore();
    let release;
    const helper = { request: () => new Promise((resolve) => { release = () => resolve({ startedAt: now.toISOString(), finishedAt: now.toISOString(), zones: [], error: null }); }) };
    const service = createSiteTrafficService({ store, helper, now: () => now });
    expect(service.runNow("owner")).toEqual({ started: true, running: true });
    expect(service.runNow("owner")).toMatchObject({ started: false, running: true });
    release();
    await vi.waitFor(() => expect(service.status().running).toBe(false));
    expect(service.runNow("owner")).toMatchObject({ started: false, running: false });
  });
});
