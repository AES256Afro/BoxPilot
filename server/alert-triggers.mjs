/**
 * Automations that react (M64): a flow armed for a health condition runs when BoxPilot's own health
 * round finds that condition newly bad. "Tidy up Docker when the root disk fills" is the case.
 *
 * Like the webhook and a drive's trigger (ADR-002 addendum), the condition chooses only when: nothing
 * about the finding reaches a step, and the run goes through the same door as a scheduled one, under
 * the creator's stored authority with its refusals. An event can recur where a clock cannot, so each
 * armed flow also has a cooldown and a daily cap, as a drive's reconnect does (auto-reconnect.mjs).
 *
 * A condition is new when the round finds a key of it that the last round did not: a second disk
 * filling up is news while the first is still full. A flow armed while its condition already stands
 * runs at the next round, which is what arming it during the trouble asks for; a flow paused while
 * the condition began does not run for it when resumed, since pausing said "not now".
 *
 * Only conditions the house can hit on its own are offered. An automation's own failure is not: a
 * flow that ran because another failed, and failed in turn, would be a loop no cap makes sensible.
 * A drive that drops has its own trigger with its own rules (auto-reconnect.mjs).
 */

export const alertTriggers = Object.freeze({
  "storage.root.full": "the root disk is nearly full",
  "storage.mount.full": "a mounted filesystem is nearly full",
  "storage.forecast": "a filesystem is on track to fill soon",
  "storage.smart": "a disk reports SMART problems",
  "smart.errors": "a disk's error count is climbing",
  "smart.wear": "an SSD is nearing its write-endurance limit",
  "power.ups": "the server is on UPS battery",
  "system.services": "system services have failed",
  "system.reboot": "a restart is required",
  "docker.unhealthy": "a container is unhealthy",
  "docker.restarting": "a container keeps restarting",
  "schedule.overdue": "a scheduled task has stopped running",
  "backup.cloud.unreadable": "the cloud copy could not be read back",
});

export const alertTriggerLimits = Object.freeze({ cooldownMs: 60 * 60_000, maxRuns: 6, windowMs: 24 * 60 * 60_000 });
const settingKey = "alertTriggerState";

const familyOf = (key) => String(key).split(":")[0];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keysOf = (value) => (Array.isArray(value) ? value.filter((key) => typeof key === "string") : []);

/**
 * Why an armed flow does not run for a new condition now, or null when it does. Pure. `tell` is
 * whether the owner hears of it: a cooldown passes by itself, a day's cap waits for tomorrow.
 * @param {{ fires: string[], now: number, limits?: typeof alertTriggerLimits }} options
 */
export function alertTriggerRefusal({ fires, now, limits = alertTriggerLimits }) {
  const recent = fires.filter((at) => now - Date.parse(at) < limits.windowMs);
  if (recent.length >= limits.maxRuns) return { reason: `it already ran ${limits.maxRuns} times in a day because of this condition; it runs for it again once a day has passed since the first`, tell: true };
  const last = recent.map((at) => Date.parse(at)).sort((left, right) => right - left)[0];
  if (last !== undefined && now - last < limits.cooldownMs) return { reason: `it ran because of this condition less than ${Math.round(limits.cooldownMs / 60_000)} minutes ago`, tell: false };
  return null;
}

/**
 * @param {{
 *   store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any, listFlows: () => any[] },
 *   flows: { fireForAlert: (id: string, words: string) => string, noteSkip: (id: string, reason: string, options?: { tell?: boolean }) => unknown },
 *   now?: () => Date,
 *   limits?: typeof alertTriggerLimits,
 * }} dependencies
 */
export function createAlertTriggers({ store, flows, now = () => new Date(), limits = alertTriggerLimits }) {
  /**
   * One health round's findings: `active` are the condition keys it found bad, `availability` which
   * evidence it had. Evidence it lacked leaves that flow's record as it was, so a SMART read that
   * timed out is neither a condition clearing nor one returning.
   * @param {{ active?: string[], availability?: Record<string, boolean> }} [round]
   * @returns {string[]} the flows started
   */
  function round({ active = [], availability = {} } = {}) {
    const saved = store.getSetting(settingKey, {});
    const state = isObject(saved) ? saved : {};
    const at = now();
    const next = {};
    const started = [];
    for (const flow of store.listFlows()) {
      const family = flow.triggerAlert;
      if (typeof family !== "string" || !Object.hasOwn(alertTriggers, family)) continue;
      const record = isObject(state[flow.id]) ? state[flow.id] : {};
      const fires = keysOf(record.fires).filter((when) => at.getTime() - Date.parse(when) < limits.windowMs);
      if (availability[family] === false) { next[flow.id] = { seen: keysOf(record.seen), fires }; continue; }
      const seen = keysOf(record.seen);
      const current = keysOf(active).filter((key) => familyOf(key) === family);
      next[flow.id] = { seen: current, fires };
      if (flow.enabled === false || !current.some((key) => !seen.includes(key))) continue;
      // Held back is not dealt with: what was new stays new, so the flow runs for it once it may, if
      // the condition still stands. Marked seen here, a disk that filled inside the cooldown was
      // never tidied for as long as it stayed full (audit 2026-12-23).
      const stillNew = () => { next[flow.id].seen = current.filter((key) => seen.includes(key)); };
      const refusal = alertTriggerRefusal({ fires, now: at.getTime(), limits });
      if (refusal) { stillNew(); flows.noteSkip(flow.id, refusal.reason, { tell: refusal.tell }); continue; }
      if (flows.fireForAlert(flow.id, alertTriggers[family]) !== "started") { stillNew(); continue; }
      next[flow.id].fires = [...fires, at.toISOString()];
      started.push(flow.id);
    }
    store.setSetting(settingKey, next, { updatedBy: null });
    return started;
  }
  return { round };
}
