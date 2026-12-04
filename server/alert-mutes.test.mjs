import { describe, expect, it, vi } from "vitest";
import { muteChangeProblem, muteOf, mutesWith } from "./alert-mutes.mjs";
import { createHealthAlerts } from "./health-alerts.mjs";

/*
 * Snooze and a switch per condition (M60): a muted condition is still watched and recorded, never
 * pushed; a snooze that lapses lets the next round push it; switched back on, it is pushed again.
 */

const at = new Date("2026-12-03T12:00:00.000Z");

describe("the mute rules", () => {
  it("keys by the condition's family, and a lapsed snooze is no mute", () => {
    const mutes = mutesWith({}, "storage.mount.full", { snoozeHours: 4 }, { by: "alex", now: at });
    expect(muteOf(mutes, "storage.mount.full:/mnt/media", at)).toEqual({ until: "2026-12-03T16:00:00.000Z" });
    expect(muteOf(mutes, "storage.mount.full:/mnt/media", new Date("2026-12-03T16:00:00.000Z"))).toBeNull();
    expect(muteOf(mutes, "storage.root.full", at)).toBeNull();
    const off = mutesWith(mutes, "storage.mount.full", { enabled: false }, { by: "alex", now: at });
    expect(muteOf(off, "storage.mount.full:/x", new Date("2027-01-01T00:00:00Z"))).toEqual({ off: true });
    // Back on and the snooze ended: nothing kept.
    expect(mutesWith(off, "storage.mount.full", { enabled: true, snoozeHours: 0 }, { by: "alex", now: at })).toEqual({});
  });

  it("reads a damaged setting as no mute", () => {
    for (const mutes of [null, "x", [], { "storage.root.full": "off" }, { "storage.root.full": { until: "never" } }, { "storage.root.full": { off: "true" } }]) {
      expect(muteOf(mutes, "storage.root.full", at), JSON.stringify(mutes)).toBeNull();
    }
    expect(muteChangeProblem({ enabled: true })).toBeNull();
    expect(muteChangeProblem({ snoozeHours: 168 })).toBeNull();
    expect(muteChangeProblem({ snoozeHours: 2 })).not.toBeNull();
    expect(muteChangeProblem(null)).not.toBeNull();
  });
});

describe("the alert rounds", () => {
  const snapshot = {
    storage: { root: { usedPercent: 92 }, filesystems: { mounts: [] }, smart: { disks: [] } },
    power: { ups: { available: false } },
    maintenance: { system: { failedServiceCount: 0 }, reboot: { required: false } },
    docker: { containers: [] },
  };

  it("records a muted condition without pushing it, and pushes it once the snooze lapses", async () => {
    let clock = at;
    const settings = new Map([["healthAlertMutes", mutesWith({}, "storage.root.full", { snoozeHours: 1 }, { by: "alex", now: at })]]);
    const store = { getSetting: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback), setSetting: (key, value) => settings.set(key, value), recordAudit: vi.fn() };
    const recorded = [];
    const send = vi.fn(async () => ({ sent: true }));
    const alerts = createHealthAlerts({ inventory: { inspect: async () => snapshot }, notifications: { getTarget: () => ({ kind: "ntfy" }), send }, store, history: { record: (entry) => recorded.push(entry), resolve: vi.fn() }, now: () => clock });

    expect(await alerts.check()).toMatchObject({ active: ["storage.root.full"], sent: [] });
    expect(send).not.toHaveBeenCalled();
    expect(recorded.at(-1)).toMatchObject({ key: "storage.root.full", delivered: false, reason: "muted" });
    expect(settings.get("healthAlertsState")["storage.root.full"]).toMatchObject({ notified: false });

    clock = new Date(at.getTime() + 61 * 60_000);
    expect(await alerts.check()).toMatchObject({ sent: ["storage.root.full"] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never pushes a condition switched off, and clears it without a word", async () => {
    let current = snapshot;
    const settings = new Map([["healthAlertMutes", mutesWith({}, "storage.root.full", { enabled: false }, { by: "alex", now: at })]]);
    const store = { getSetting: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback), setSetting: (key, value) => settings.set(key, value), recordAudit: vi.fn() };
    const send = vi.fn(async () => ({ sent: true }));
    const alerts = createHealthAlerts({ inventory: { inspect: async () => current }, notifications: { getTarget: () => ({ kind: "ntfy" }), send }, store, now: () => at });
    await alerts.check();
    await alerts.check();
    current = { ...snapshot, storage: { ...snapshot.storage, root: { usedPercent: 40 } } };
    expect(await alerts.check()).toMatchObject({ active: [], sent: [] });
    expect(send).not.toHaveBeenCalled();
  });
});
