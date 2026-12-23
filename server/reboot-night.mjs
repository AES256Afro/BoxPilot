/**
 * The reboot night's report (M59). "Restart the server if an update needs it" notes, before the
 * restart, which apps were running and which packages asked for it; once the server is back and its
 * apps have had time to start, this says whether each came back, as one notice. A night that needed
 * no restart has nothing to report.
 */
import { logged } from "./logged-loop.mjs";

export const rebootNightSetting = "rebootNight";

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const listOf = (value, pattern, limit) => (Array.isArray(value) ? value.filter((entry) => typeof entry === "string" && pattern.test(entry)).slice(0, limit) : null);

/**
 * What a finished reboot-night job leaves for the report, or null when it did not restart.
 * @param {any} result the operation's result @param {Date} at
 */
export function rebootNightRecord(result, at) {
  if (!result?.rebooting) return null;
  return {
    at: at.toISOString(),
    running: listOf(result.running, idPattern, 200),
    packages: listOf(result.packages, /^[a-z0-9][a-z0-9+.-]{0,99}$/, 40) ?? [],
    reported: false,
  };
}

/**
 * The report's words: every app that was running before, and is installed still, should be running
 * again. Apps installed since are not this restart's business.
 * @param {{ running: string[] | null, packages: string[] }} record
 * @param {any[]} applications app.inspect's
 */
export function rebootNightWords(record, applications) {
  const names = new Map(applications.map((app) => [app.id, typeof app.name === "string" ? app.name : app.id]));
  const why = record.packages.length ? ` (${record.packages.slice(0, 6).join(", ")}${record.packages.length > 6 ? `, and ${record.packages.length - 6} more` : ""})` : "";
  if (!record.running) return { tone: "default", message: `The server restarted for its updates${why}. Which apps were running before could not be read, so check them under Apps.` };
  const installed = new Set(applications.filter((app) => app.installed).map((app) => app.id));
  const expected = record.running.filter((id) => installed.has(id));
  const back = new Set(applications.filter((app) => app.installed && app.container?.running).map((app) => app.id));
  const missing = expected.filter((id) => !back.has(id));
  if (!expected.length) return { tone: "default", message: `The server restarted for its updates${why}. No apps were running before it.` };
  if (!missing.length) return { tone: "default", message: `The server restarted for its updates${why}. ${expected.length === 1 ? "The app" : `All ${expected.length} apps`} it was running came back.` };
  const list = missing.map((id) => names.get(id) ?? id).join(", ");
  return { tone: "high", message: `The server restarted for its updates${why}. ${expected.length - missing.length} of ${expected.length} apps came back; not running: ${list}. Start ${missing.length === 1 ? "it" : "them"} from Apps, where the Logs tab says why.` };
}

/**
 * @param {{
 *   store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any },
 *   readApps: () => Promise<{ applications?: any[] }>,
 *   alerts: { tell: (notice: { key: string, title: string, message: string, priority?: string }) => Promise<any> },
 *   bootedAt: () => Date,
 *   now?: () => Date,
 * }} dependencies
 */
export function createRebootNight({ store, readApps, alerts, bootedAt, now = () => new Date() }) {
  /** Say how the restart went, once. True when there was something to say. */
  async function report() {
    const record = store.getSetting(rebootNightSetting, null);
    if (!record || record.reported || typeof record.at !== "string") return false;
    const askedAt = Date.parse(record.at);
    if (!(bootedAt().getTime() > askedAt)) {
      // Asked to restart and still up an hour later: the restart never happened.
      if (now().getTime() - askedAt < 60 * 60_000) return false;
      await alerts.tell({ key: "reboot.night", title: "The server did not restart for its updates", priority: "high", message: "Restart the server if an update needs it scheduled a restart, and the server is still running from before it. Restart it from System, Power." });
      store.setSetting(rebootNightSetting, { ...record, reported: true }, { updatedBy: null });
      return true;
    }
    const { applications = [] } = await readApps();
    const words = rebootNightWords(record, applications);
    await alerts.tell({ key: "reboot.night", title: words.tone === "high" ? "Not every app came back after the restart" : "The server restarted for its updates", priority: words.tone, message: words.message });
    store.setSetting(rebootNightSetting, { ...record, reported: true }, { updatedBy: null });
    return true;
  }

  /**
   * After the apps have had their time to start, and every half hour from then on: a restart that
   * never happened leaves this very process running, and only a later look can say so.
   */
  function start({ afterMs = 10 * 60_000, everyMs = 30 * 60_000 } = {}) {
    const look = () => { report().catch(logged("reboot night report")); };
    const first = setTimeout(look, afterMs);
    const timer = setInterval(look, everyMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { report, start };
}
