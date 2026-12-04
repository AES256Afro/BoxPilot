/**
 * Snoozing an alert, and switching a condition off (M60). Kept per condition family ("storage.mount.full",
 * not one drive's key), in one setting. A snoozed or switched-off condition is still watched and still
 * shown (Today, the watch list, the bell); only the push is not sent. A snooze that lapses while the
 * condition stands lets the next round send it.
 */

export const alertMutesSetting = "healthAlertMutes";
/** The snoozes offered: an hour, four, a day, a week. */
export const snoozeHours = [1, 4, 24, 168];

/**
 * Whether a key's condition is quiet now: `{ off: true }`, `{ until }`, or null.
 * @param {any} mutes the setting @param {string} key @param {Date} now
 */
export function muteOf(mutes, key, now) {
  const entry = mutes && typeof mutes === "object" ? mutes[String(key).split(":")[0]] : null;
  if (!entry || typeof entry !== "object") return null;
  if (entry.off === true) return { off: true };
  const until = Date.parse(entry.until ?? "");
  return Number.isFinite(until) && until > now.getTime() ? { until: new Date(until).toISOString() } : null;
}

/**
 * What a request asks for, or a problem: `enabled` (boolean) and/or `snoozeHours` (one of
 * snoozeHours, or 0 to end a snooze).
 * @param {any} body
 */
export function muteChangeProblem(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Send enabled and/or snoozeHours";
  const keys = Object.keys(body);
  if (!keys.length || keys.some((key) => key !== "enabled" && key !== "snoozeHours")) return "Send enabled and/or snoozeHours, nothing else";
  if ("enabled" in body && typeof body.enabled !== "boolean") return "enabled is true or false";
  if ("snoozeHours" in body && !(body.snoozeHours === 0 || snoozeHours.includes(body.snoozeHours))) return `snoozeHours is 0 or one of ${snoozeHours.join(", ")}`;
  return null;
}

/**
 * The setting with one family changed. A family switched back on and not snoozed leaves no entry.
 * @param {any} mutes @param {string} family @param {{ enabled?: boolean, snoozeHours?: number }} change
 * @param {{ by: string | null, now: Date }} context
 */
export function mutesWith(mutes, family, change, { by, now }) {
  const all = mutes && typeof mutes === "object" ? { ...mutes } : {};
  const current = all[family] && typeof all[family] === "object" ? { ...all[family] } : {};
  if (change.enabled === false) current.off = true;
  if (change.enabled === true) delete current.off;
  if (change.snoozeHours === 0) delete current.until;
  else if (change.snoozeHours) current.until = new Date(now.getTime() + change.snoozeHours * 60 * 60_000).toISOString();
  if (current.off || current.until) all[family] = { ...current, by, at: now.toISOString() };
  else delete all[family];
  return all;
}
