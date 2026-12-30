/**
 * The watch after an update (M59). An app that moved to a new version is on trial for a day: the
 * helper keeps `trial` in its record from the update that passed its health check until the day is
 * out. This looks at every app on trial every few minutes, and one that keeps restarting or fails
 * Docker's health check, on two looks at least four minutes apart with no job running on the server,
 * is put back on the version it ran before. One that is stopped is only mentioned: Docker starts a
 * crashed app again by itself (`restart: unless-stopped`), so a stopped one was stopped by somebody,
 * in a terminal or another tool, and going back would start it against their wish. Going back skips the
 * version it left (app-helper.mjs), so the nightly run does not move it forward onto it again, and
 * the owner is told.
 *
 * The update's own health check covers its first minutes; this is for the version that came up and
 * then fell over, at three in the morning, with nobody looking.
 */
import { logged } from "./logged-loop.mjs";

const secondLookMs = 4 * 60_000;
const strikesSetting = "updateTrialStrikes";

/**
 * Whether an app on trial is well (M59): null when there is nothing to judge, else the words for
 * what is wrong. An app a person stopped is not a failure, nor one whose container is gone: that is
 * an uninstall or a rebuild under way, which a job covers.
 * @param {any} app an entry of app.inspect's applications
 * @param {{ stoppedOnPurpose?: boolean }} [context]
 * @returns {{ well: boolean, why?: string, stopped?: boolean } | null}
 */
export function judgeTrial(app, { stoppedOnPurpose = false } = {}) {
  if (!app?.installed || !app.trial || !app.container?.exists) return null;
  const container = app.container;
  const since = Number.isInteger(app.trial.restarts) ? app.trial.restarts : 0;
  const restarts = Number.isInteger(container.restarts) ? container.restarts : 0;
  if (container.status === "restarting" || restarts - since >= 3) return { well: false, why: `it kept restarting (${Math.max(restarts - since, 1)} times since the update)` };
  if (["exited", "dead"].includes(container.status)) {
    if (stoppedOnPurpose) return null;
    return { well: false, stopped: true, why: `it is stopped${Number.isInteger(container.exitCode) ? ` (exit code ${container.exitCode})` : ""}` };
  }
  if (container.running && container.health === "unhealthy") return { well: false, why: "Docker's health check for it failed" };
  if (container.status === "paused") return null;
  return { well: true };
}

/**
 * @param {{
 *   readApps: () => Promise<{ applications?: any[] }>,
 *   store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any, listActiveJobs: () => any[], listOwners: () => Array<{ id: any, role: any }> },
 *   jobs: { createOperationJob: (operationId: string, parameters: any, ownerId: string, options?: any) => Promise<any>, approveAndStart: (jobId: string, ownerId: string, options?: any) => Promise<any>, cancelJob?: (jobId: string, ownerId: string, options?: any) => any },
 *   alerts: { tell: (notice: { key: string, title: string, message: string, priority?: string }) => Promise<any> },
 *   now?: () => Date,
 * }} dependencies
 */
export function createUpdateTrials({ readApps, store, jobs, alerts, now = () => new Date() }) {
  /** The app's first bad look, and the trial a put-back was already tried for, kept across restarts. */
  const strikes = () => {
    const value = store.getSetting(strikesSetting, {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  async function putBack(app, why) {
    const owner = store.listOwners().find((person) => person.role === "owner");
    const version = app.trial.version ?? "its new version";
    const from = app.trial.from ? app.trial.from.split("/").pop() : "the version it ran before";
    // Only its helper containers moved: the app's own version is the same before and after.
    const parts = Array.isArray(app.trial.parts) && app.trial.parts.length ? app.trial.parts.join(" and ") : null;
    if (!owner) return { staged: false };
    let job = null;
    try {
      job = await jobs.createOperationJob("app.rollback", { id: app.id, why: `${why} after the update` }, owner.id, { role: "owner" });
      await jobs.approveAndStart(job.id, owner.id, {});
    } catch (error) {
      if (job) { try { jobs.cancelJob?.(job.id, owner.id, { role: "owner", reason: `BoxPilot could not put it back: ${String(error.message).slice(0, 150)}` }); } catch { /* already moved on */ } }
      await alerts.tell({ key: `app.update.reverted:${app.id}`, title: `${app.name} is unwell after its update`, priority: "high", message: parts
        ? `${app.name}: ${why} after an update of its ${parts}, and BoxPilot could not put that back by itself (${String(error.message).slice(0, 200)}). Go back to the images before it from its page under Apps.`
        : `${app.name} ${version} ${why} after its update, and BoxPilot could not put it back by itself (${String(error.message).slice(0, 200)}). Go back to ${from} from its page under Apps.` }).catch(() => {});
      return { staged: false };
    }
    await alerts.tell({ key: `app.update.reverted:${app.id}`, title: `${app.name} put back on its earlier version`, priority: "high", message: parts
      ? `${app.name}: ${why} after an update of its ${parts}, so BoxPilot is putting the images before it back and skipping that update. The next one will be offered as usual.`
      : `${app.name} ${version} ${why} after its update, so BoxPilot is putting it back on ${from} and skipping that version. The version after it will be offered as usual.` }).catch(() => {});
    return { staged: true, jobId: job.id };
  }

  /** One look at every app on trial. What it decided, for tests and the journal. */
  async function tick() {
    const kept = strikes();
    // Anything running may be stopping an app on purpose (a backup, a drive check, a restart):
    // nothing is judged until the server is quiet, and earlier looks are kept as they were.
    if (store.listActiveJobs().length) return { judged: 0, putBack: [] };
    const { applications = [] } = await readApps();
    const onTrial = applications.filter((app) => app?.installed && app.trial && typeof app.id === "string");
    const stops = store.getSetting("appStops", {}) ?? {};
    const next = {};
    const backs = [];
    const at = now();
    for (const app of onTrial) {
      const earlier = kept[app.id]?.trial === app.trial.since ? kept[app.id] : null;
      // Tried once for this trial already: the go-back job says how that went, and is not repeated.
      if (earlier?.triedAt) { next[app.id] = earlier; continue; }
      const verdict = judgeTrial(app, { stoppedOnPurpose: Boolean(stops?.[app.id]) });
      // Said once that it is stopped; still watched, for it is started again and may fall over.
      const told = earlier?.toldStoppedAt ? { trial: app.trial.since, toldStoppedAt: earlier.toldStoppedAt } : null;
      if (!verdict || verdict.well || (told && verdict.stopped)) { if (told) next[app.id] = told; continue; }
      if (!earlier?.firstAt) { next[app.id] = { ...told, trial: app.trial.since, firstAt: at.toISOString(), why: verdict.why }; continue; }
      if (at.getTime() - Date.parse(earlier.firstAt) < secondLookMs) { next[app.id] = earlier; continue; }
      if (verdict.stopped) {
        await alerts.tell({ key: `app.update.reverted:${app.id}`, title: `${app.name} is stopped after its update`, message: `${app.name} was updated${app.trial.parts?.length ? ` (its ${app.trial.parts.join(" and ")})` : ` to ${app.trial.version ?? "a new version"}`} in the last day and is now stopped${Number.isInteger(app.container.exitCode) ? ` (exit code ${app.container.exitCode})` : ""}. If you stopped it, there is nothing to do. If not, start it from its page; you can also go back to the version it ran before there.` });
        next[app.id] = { trial: app.trial.since, toldStoppedAt: at.toISOString() };
        continue;
      }
      const result = await putBack(app, verdict.why);
      next[app.id] = { ...earlier, triedAt: at.toISOString(), why: verdict.why, ...(result.jobId ? { jobId: result.jobId } : {}) };
      backs.push(app.id);
    }
    store.setSetting(strikesSetting, next, { updatedBy: null });
    return { judged: onTrial.length, putBack: backs };
  }

  /** @param {{ intervalMs?: number, firstAfterMs?: number }} [options] */
  function start({ intervalMs = 2 * 60_000, firstAfterMs = 3 * 60_000 } = {}) {
    const safeTick = () => tick().catch(logged("update watch"));
    const first = setTimeout(safeTick, firstAfterMs);
    const timer = setInterval(safeTick, intervalMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { tick, start };
}
