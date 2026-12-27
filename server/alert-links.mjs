import { cleanOrigin, pushSettingsKey } from "./push-approvals.mjs";
/**
 * The link a push carries, so tapping it in ntfy or Gotify opens the page that answers it: BoxPilot's
 * saved https address (the one approval pushes open, push-approvals.mjs) and the page, with its tab
 * when the alert is about one.
 *
 * Which page is the bell's answer (src/shell/NotificationCentre.tsx `destinationOf`, which reads
 * src/home/alertDestination.ts). The server cannot import the page's TypeScript, so the rules are
 * written again here in the same order, and alert-links.test.mjs reads both and fails when a family
 * leads to different places.
 */

/** A job has no address of its own; Today lists it, and its row there opens it in Activity. */
const jobFamilies = new Set(["job.failed", "job.interrupted", "record.failed", "joblog.unreadable", "approval.lapsed", "approval.waiting"]);

const to = (view, tab = null) => ({ view, tab });

function pageOf(key) {
  const name = String(key).split(":")[0];
  if (jobFamilies.has(name)) return to("today");
  if (name === "storage.root.full") return to("system", "housekeeping");
  if (name === "storage.mount.full") return to("storage", "mounts");
  if (name === "storage.mount.detached" || name === "storage.mount.readonly") return to("repairs");
  if (name === "drive.reconnected" || name.startsWith("storage.") || name.startsWith("smart.")) return to("storage");
  if (name.startsWith("docker.")) return to("catalog");
  if (name === "system.services" || name === "boxpilot.restart") return to("services");
  if (name === "system.reboot" || name === "power.ups" || name === "power.lost") return to("system", "power");
  if (name === "schedule.overdue") return to("automations", "schedules");
  if (name === "schedule.failed") return to("system", "schedules");
  if (name === "flow.failed") return to("automations");
  if (name === "release.available") return to("system", "updates");
  if (name === "signin.new") return to("settings", "account");
  if (name === "report.weekly") return to("settings", "notifications");
  if (name.startsWith("hosted.")) return to("hosted");
  if (name === "tls.renewal") return to("network");
  if (name === "tailscale.key") return to("network", "tailnet");
  if (name === "agent.important" || name === "agent.cards") return to("agents");
  if (name === "app.update.reverted" || name === "reboot.night") return to("catalog");
  if (name === "runtime.node.switch") return to("updates", "runtimes");
  if (name === "updates.window") return to("updates", "schedule");
  return to("repairs");
}

/**
 * The `click` of the push for this alert, notice or job key, to spread into what is sent: nothing
 * when no address is saved (nobody has turned pushes on from BoxPilot's https address yet) or the
 * saved one is not a bare https origin. Only the page and tab go in the link: nothing of the key's
 * subject (a path, a name, a job id).
 *
 * @param {{ getSetting: (key: string, fallback?: any) => any }} store
 * @param {string} key
 * @returns {{ click?: string }}
 */
export function alertClick(store, key) {
  let saved = null;
  // A push with no link still says what is wrong; one never sent because a setting would not read says nothing.
  try { saved = store.getSetting(pushSettingsKey, null)?.openAt ?? null; } catch { saved = null; }
  const origin = cleanOrigin(saved);
  if (!origin) return {};
  const { view, tab } = pageOf(key);
  return { click: `${origin}/?view=${view}${tab ? `&tab=${tab}` : ""}` };
}
