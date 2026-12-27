import { describe, expect, it, vi } from "vitest";
import { appendSmartSample, createSmartSampler, evaluateSmartTrends, smartEntriesFromInventory, smartTrendsByDisk } from "./smart-trends.mjs";

const day0 = Date.parse("2026-08-01T00:00:00.000Z");
const at = (dayOffset) => new Date(day0 + dayOffset * 86_400_000).toISOString();
const now = day0 + 30 * 86_400_000;

function series(device, days, valueAt) {
  return { [device]: Array.from({ length: days }, (_u, i) => ({ at: at(i), ...valueAt(i) })) };
}

describe("smartEntriesFromInventory", () => {
  it("pulls the trendable numbers, skipping unavailable disks", () => {
    const entries = smartEntriesFromInventory({ storage: { smart: { disks: [
      { device: "/dev/nvme0n1", health: "healthy", mediaErrors: 0, percentageUsed: 12, temperatureCelsius: 40 },
      { device: "/dev/sdb", health: "unavailable" },
    ] } } });
    expect(entries).toEqual([{ device: "/dev/nvme0n1", mediaErrors: 0, percentageUsed: 12, temperatureCelsius: 40 }]);
  });
});

describe("evaluateSmartTrends", () => {
  it("alerts when media errors climb from zero", () => {
    const history = series("/dev/sda", 20, (i) => ({ mediaErrors: i < 15 ? 0 : (i - 14) * 2, percentageUsed: null }));
    const alerts = evaluateSmartTrends(history, { now: Date.parse(at(19)) });
    expect(alerts.map((a) => a.key)).toContain("smart.errors:/dev/sda");
    expect(alerts.find((a) => a.key === "smart.errors:/dev/sda").priority).toBe("high");
  });

  it("dates the climb, so errors that stopped rising weeks ago do not read as today's", () => {
    const history = series("/dev/sda", 20, (i) => ({ mediaErrors: i < 4 ? 8 : i < 6 ? 87 : 92, percentageUsed: null }));
    const [alert] = evaluateSmartTrends(history, { now: Date.parse(at(19)) });
    expect(alert.message).toContain("climbed to 92, from 8 on 2026-08-01. It last rose on 2026-08-07.");
  });

  it("does not alert when media errors are a steady zero", () => {
    const history = series("/dev/sda", 20, () => ({ mediaErrors: 0, percentageUsed: null }));
    expect(evaluateSmartTrends(history, { now: Date.parse(at(19)) })).toEqual([]);
  });

  it("alerts on SSD wear projected to reach the limit soon", () => {
    // Wear climbing ~0.5%/day from ~85%: hits 100 in ~30 days.
    const history = series("/dev/nvme0n1", 20, (i) => ({ mediaErrors: 0, percentageUsed: 85 + i * 0.5 }));
    const alerts = evaluateSmartTrends(history, { now: Date.parse(at(19)) });
    const wear = alerts.find((a) => a.key === "smart.wear:/dev/nvme0n1");
    expect(wear).toBeTruthy();
    expect(wear.message).toMatch(/rated write endurance/);
  });

  it("alerts when wear is already high even if barely moving", () => {
    const history = series("/dev/nvme0n1", 20, () => ({ mediaErrors: 0, percentageUsed: 92 }));
    expect(evaluateSmartTrends(history, { now: Date.parse(at(19)) }).some((a) => a.key === "smart.wear:/dev/nvme0n1")).toBe(true);
  });

  it("stays quiet for a young, healthy SSD", () => {
    const history = series("/dev/nvme0n1", 20, (i) => ({ mediaErrors: 0, percentageUsed: 8 + i * 0.02 }));
    expect(evaluateSmartTrends(history, { now: Date.parse(at(19)) })).toEqual([]);
  });
});

describe("appendSmartSample", () => {
  it("keeps one reading per day and prunes old ones", () => {
    let history = {};
    history = appendSmartSample(history, { at: at(0), entries: [{ device: "/dev/sda", mediaErrors: 0, percentageUsed: 10, temperatureCelsius: 38 }] });
    history = appendSmartSample(history, { at: `${at(0).slice(0, 10)}T20:00:00.000Z`, entries: [{ device: "/dev/sda", mediaErrors: 1, percentageUsed: 10, temperatureCelsius: 39 }] });
    expect(history["/dev/sda"]).toHaveLength(1);
    expect(history["/dev/sda"][0].mediaErrors).toBe(1); // later same-day reading replaced it
  });
});

describe("the sampler", () => {
  it("records and persists a reading", async () => {
    const settings = new Map();
    const store = { getSetting: (key, fallback) => settings.get(key) ?? fallback, setSetting: (key, value) => settings.set(key, value) };
    const inventory = { inspect: vi.fn(async () => ({ storage: { smart: { disks: [{ device: "/dev/sda", health: "healthy", mediaErrors: 0, percentageUsed: 5, temperatureCelsius: 35 }] } } })) };
    const sampler = createSmartSampler({ inventory, store, now: () => new Date(now) });
    expect(await sampler.sample()).toEqual({ sampled: 1 });
    expect(settings.get("smartHistory")["/dev/sda"]).toHaveLength(1);
  });
});


describe("a disk that came back under another name", () => {
  it("stops being tracked under the old name once that name has been silent for the whole window", () => {
    const old = { "/dev/sdb": [{ at: "2026-07-01T03:00:00.000Z", reallocated: 1 }] };
    const next = appendSmartSample(old, { at: "2026-09-01T03:00:00.000Z", entries: [{ device: "/dev/sda", reallocated: 1 }] }, { maxDays: 30 });
    expect(Object.keys(next)).toEqual(["/dev/sda"]);
  });
});

describe("each disk's SMART history as the Storage page charts it (M31.2)", () => {
  const now = Date.parse("2026-10-18T06:00:00Z");
  const day = (offset) => new Date(now - offset * 24 * 60 * 60 * 1000).toISOString();

  it("lists each disk's samples oldest first, with how far wear and errors moved across them", () => {
    const history = {
      "/dev/sdb": [
        { at: day(1), mediaErrors: 3, percentageUsed: null, temperatureCelsius: 41 },
        { at: day(30), mediaErrors: 0, percentageUsed: null, temperatureCelsius: 38 },
        { at: day(60), mediaErrors: 0, percentageUsed: null, temperatureCelsius: 35 },
      ],
      "/dev/nvme0n1": [
        { at: day(20), mediaErrors: 0, percentageUsed: 11, temperatureCelsius: 44 },
        { at: day(0), mediaErrors: 0, percentageUsed: 14, temperatureCelsius: 47 },
      ],
      "/dev/sdc": [{ at: day(90), mediaErrors: 0, percentageUsed: 1, temperatureCelsius: 30 }],
    };
    expect(smartTrendsByDisk(history, { now })).toEqual([
      { device: "/dev/nvme0n1", days: 20, wearChange: 3, errorChange: 0, samples: [
        { at: day(20), temperatureCelsius: 44, percentageUsed: 11, mediaErrors: 0 },
        { at: day(0), temperatureCelsius: 47, percentageUsed: 14, mediaErrors: 0 },
      ] },
      // The 60-day-old reading is outside the window; a drive with no wear figure has no wear change.
      { device: "/dev/sdb", days: 29, wearChange: null, errorChange: 3, samples: [
        { at: day(30), temperatureCelsius: 38, percentageUsed: null, mediaErrors: 0 },
        { at: day(1), temperatureCelsius: 41, percentageUsed: null, mediaErrors: 3 },
      ] },
    ]);
  });

  it("is empty for no history or one that is not a history", () => {
    expect(smartTrendsByDisk({}, { now })).toEqual([]);
    expect(smartTrendsByDisk(null, { now })).toEqual([]);
    expect(smartTrendsByDisk({ "/dev/sda": "garbage" }, { now })).toEqual([]);
    expect(smartTrendsByDisk({ "/dev/sda": [{ at: day(0), temperatureCelsius: 40 }] }, { now })).toEqual([
      { device: "/dev/sda", days: 0, wearChange: null, errorChange: null, samples: [{ at: day(0), temperatureCelsius: 40, percentageUsed: null, mediaErrors: null }] },
    ]);
  });
});

describe("a disk that is no longer read", () => {
  it("stops being called a disk developing errors once it has been gone over a week", () => {
    const day = 86_400_000;
    const start = Date.parse("2026-10-01T00:00:00Z");
    const history = { "/dev/sdb": Array.from({ length: 5 }, (_, index) => ({ at: new Date(start + index * day).toISOString(), mediaErrors: index, percentageUsed: 10 })) };
    const last = start + 4 * day;
    expect(evaluateSmartTrends(history, { now: last + 2 * day }).map((alert) => alert.key)).toEqual(["smart.errors:/dev/sdb"]);
    expect(evaluateSmartTrends(history, { now: last + 9 * day })).toEqual([]);
  });
});
