/**
 * Whether the app a template's agent watches is on this server (M110, audit function 2.3). The
 * Pi-hole Watcher and the Spyware watch ran on their schedules where no Pi-hole or TheySpy was,
 * four times a day, each run reading a tool that answered "not installed" and reporting it. Their
 * schedule now waits while the app is known to be absent; a person may still ask. Part of the
 * agents service (service.mjs), which hands it what it uses.
 */
import { localDayOf } from "./budget.mjs";
import { templateById } from "./templates.mjs";
import { renderSpec } from "./template-sync.mjs";

/**
 * @param {{
 *   whereRuns: (name: string) => Promise<{ places: any[], unread: boolean }>,
 *   now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit, cacheMs?: number,
 *   parametersOf?: (agent: any) => Record<string, string>,
 * }} deps `whereRuns`: where.runs's own reading (tools.mjs); `cacheMs`: how long one reading stands;
 *   `parametersOf`: what an agent was made with (M69), for a template that asks which app it watches.
 */
export function createAppNeeds({ whereRuns, now, audit, cacheMs = 15 * 60_000, parametersOf = () => ({}) }) {
  /** @type {Map<string, { at: number, present: boolean | null }>} */
  const readings = new Map();
  /** @type {Map<string, string>} the day each agent's wait was last audited */
  const said = new Map();

  /**
   * true, false, or null when it could not be told: a reading that missed a source and found
   * nothing is not "absent", so a schedule never waits on a helper that was restarting.
   */
  async function present(app) {
    const at = now().getTime();
    const kept = readings.get(app);
    if (kept && at - kept.at < cacheMs) return kept.present;
    let value = null;
    try {
      const found = await whereRuns(app);
      value = found.places.length > 0 ? true : found.unread ? null : false;
    } catch { value = null; }
    readings.set(app, { at, present: value });
    return value;
  }

  /** What `agent`'s template needs, while the agent still uses the tool that reads it. */
  function needsOf(agent) {
    const template = agent?.template ? templateById(agent.template) : null;
    const needs = template?.needs ? renderSpec(template, template.needs, parametersOf(agent)) : null;
    return needs && (agent.spec?.tools?.[needs.tool] ?? "off") !== "off" ? needs : null;
  }

  /**
   * The app a scheduled run of `agent` waits for, or null when it may run. Audited once a day an
   * agent, so the log says why a watcher was quiet without a line every six hours.
   */
  async function scheduleWaits(agent) {
    const needs = needsOf(agent);
    if (!needs || (await present(needs.app)) !== false) return null;
    const day = localDayOf(now());
    if (said.get(agent.id) !== day) {
      said.set(agent.id, day);
      audit("agents.schedule.waiting", { subjectId: agent.id, details: { app: needs.app } });
    }
    return needs;
  }

  return { present, scheduleWaits };
}
