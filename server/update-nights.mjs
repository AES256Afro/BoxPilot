/**
 * The update window's nights (ADR-022): once a minute while the window is open, look at what may be
 * installed and start one thing, as an ordinary job approved in the name of the owner who turned the
 * window on. Nothing starts beside other work, and nothing new starts when it might not fit before
 * the window closes. Each update keeps its own way back: an app is backed up first, and an app, a
 * tool or a Node.js that is not well afterwards is put back by its own operation.
 *
 * Where a night stands is kept in the settings, not in memory: Ubuntu's updates and BoxPilot's own
 * Node.js restart BoxPilot, and the night goes on from there.
 */
import { logged } from "./logged-loop.mjs";
import { approvalModeOf } from "./ops/risk.mjs";
import { mostTries, readWindow, roomMs, saveWindow, windowAt } from "./update-window.mjs";

const nightsSetting = "updateNights";
const triesSetting = "updateTries";
const keptNights = 14;
/** A version nobody has offered for this long is not coming back. */
const triesForgottenMs = 60 * 24 * 60 * 60_000;
/** Somebody with an approval open on their screen goes first, for this long. */
const personFirstMs = 5 * 60_000;
/** The restart onto a new Node.js waits for an idle moment; past this the night ends without it. */
const switchWaitMs = 60 * 60_000;
const failuresToStop = 2;
const ended = new Set(["completed", "failed", "cancelled"]);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const words = (value, limit = 300) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
const shown = ({ id, kind, name, where, from, to, count = null }) => ({ id, kind, name, where, from, to, count });

/** How often each version was started by the window without holding. */
export const triesOf = (store) => { const value = store.getSetting(triesSetting, null); return isObject(value) ? value : {}; };

const recordOf = (store) => {
  const value = store.getSetting(nightsSetting, null);
  return { open: isObject(value?.open) ? value.open : null, nights: Array.isArray(value?.nights) ? value.nights : [], told: value?.told ?? null };
};

/** Whether a job is one the window started: its ending is the night's to tell, and not also a failed job's. */
export function windowOwns(store, jobId) {
  const { open, nights } = recordOf(store);
  return open?.running?.jobId === jobId || [open, nights[0]].some((night) => night?.done.some((entry) => entry.jobId === jobId));
}

/** Conditions under which nothing is installed: each would turn an update into damage, or keep it from being put back. */
/** @type {Array<[RegExp, (what: string) => string]>} */
const troubles = [
  [/^storage\.root\.full/, () => "The system disk is nearly full"],
  [/^storage\.mount\.readonly:(.+)/, (mount) => `${mount} is read-only`],
  [/^storage\.mount\.detached:(.+)/, (mount) => `${mount} lost its drive`],
  [/^power\.ups/, () => "The server is on its battery"],
];
function troubleIn(conditions) {
  for (const key of conditions) for (const [pattern, say] of troubles) { const match = pattern.exec(key); if (match) return say(match[1]); }
  return null;
}

/** One update in the summary: "Immich 2.3.1 to 2.3.2", "Ubuntu's security updates (4 packages)". */
const inWords = ({ name, from, to, count }) => (count ? `${name} (${count} package${count === 1 ? "" : "s"})` : from && to ? `${name} ${from} to ${to}` : name);
const listed = (entries) => `${entries.slice(0, 8).map(inWords).join(", ")}${entries.length > 8 ? ` and ${entries.length - 8} more` : ""}`;

/** What the owner is told of a night, or null when there is nothing to tell. */
export function nightWords(night) {
  const of = (result) => night.done.filter((entry) => entry.result === result);
  const [updated, failed, refused] = [of("updated"), of("failed"), of("not-started")];
  const left = night.left ?? [];
  if (!updated.length && !failed.length && !refused.length && !(night.stopped && left.length)) return null;
  const parts = [];
  if (updated.length) parts.push(`Updated: ${listed(updated)}.`);
  for (const entry of failed.slice(0, 4)) parts.push(`Did not hold: ${inWords(entry)}. ${words(entry.reason, 200).replace(/[.\s]*$/, "")}.`);
  if (refused.length) parts.push(`Could not start: ${refused.slice(0, 4).map((entry) => `${entry.name} (${words(entry.reason, 120)})`).join(", ")}.`);
  if (left.length) parts.push(`${night.stopped ? `${night.stopped.replace(/[.\s]*$/, "")}, so this was left` : "No time was left for"}: ${listed(left)}.`);
  const title = failed.length ? `${failed.length} update${failed.length === 1 ? "" : "s"} did not hold` : updated.length ? `${updated.length} update${updated.length === 1 ? "" : "s"} installed` : "The update window did not run";
  return { title, message: parts.join(" "), priority: failed.length ? "high" : "default" };
}

/**
 * @param {{
 *   store: any, jobs: any, helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> },
 *   overview: { plan: () => Promise<any[]> }, runtimes: { inspect: () => Promise<any> },
 *   alerts?: { tell: (notice: any) => Promise<any> } | null,
 *   conditions?: () => string[] | null, now?: () => Date,
 * }} dependencies `conditions` are the last health round's, or null while none has run since BoxPilot started.
 */
export function createUpdateNights({ store, jobs, helper, overview, runtimes, alerts = null, conditions = () => [], now = () => new Date() }) {
  let working = false;
  const save = (patch) => store.setSetting(nightsSetting, { ...recordOf(store), ...patch }, { updatedBy: null });
  const keep = (night) => save({ open: night });
  const audit = (action, night, details) => store.recordAudit(action, { actorId: readWindow(store).by, subjectId: night.key, details });

  /** What else the server is doing, in words, or null when nothing. `own` is the window's own job. */
  function workBeside(own = null) {
    const active = store.listActiveJobs().find((job) => job.id !== own);
    if (active) return `${active.title} is running`;
    const flow = (store.listFlows?.() ?? []).find((entry) => entry.lastResult?.startsWith("running step"));
    if (flow) return `The automation ${flow.name} is running`;
    const asked = store.listAwaitingApproval().find((job) => job.id !== own && now().getTime() - Date.parse(job.createdAt) < personFirstMs);
    return asked ? `Somebody is about to start: ${asked.title}` : null;
  }

  /** What runs outside BoxPilot's jobs: a root task that outlived its job, BoxPilot's own upgrade or restart, Ubuntu's nightly run. */
  async function workBelow() {
    try { return (await helper.request("system.busy.inspect", {}, { timeoutMs: 30_000 })).busy; } catch { return "BoxPilot's admin service does not answer"; }
  }

  function countTry(item, amount = 1) {
    const at = now();
    const kept = Object.entries(triesOf(store)).filter(([, entry]) => at.getTime() - Date.parse(entry?.at ?? "") < triesForgottenMs);
    const next = Object.fromEntries(kept);
    for (const key of item.keys) next[key] = { count: (next[key]?.count ?? 0) + amount, at: at.toISOString() };
    store.setSetting(triesSetting, next, { updatedBy: null });
  }

  /** How the switch of BoxPilot's own Node.js ended, which its job cannot say; null while it has not. */
  async function switchEnding(item, since) {
    const late = now().getTime() - Date.parse(since) > switchWaitMs;
    const waiting = late ? { result: "failed", reason: "BoxPilot had no quiet moment to restart on it" } : null;
    let last;
    try { last = (await runtimes.inspect()).switch; } catch { return waiting; }
    if (!last || last.to !== item.to || ["staged", "switching"].includes(last.state)) return waiting;
    if (last.state === "done") return { result: "updated", reason: null };
    // Put back once is enough: trying again would restart BoxPilot every night.
    if (["rolled-back", "failed"].includes(last.state)) countTry(item, mostTries);
    return { result: "failed", reason: last.reason ? `BoxPilot stays on Node.js ${last.from}: ${last.reason}` : `BoxPilot stays on Node.js ${last.from}` };
  }

  /** Write down how the running update ended. False while it is still going. */
  async function settle(night) {
    const { item, jobId, at } = night.running;
    const job = store.getJob(jobId);
    const unbegun = job?.state === "awaiting_approval" || job?.steps?.some((entry) => entry.name === "apply" && entry.state === "failed" && entry.detail.startsWith("Never started"));
    if (job && !unbegun && !ended.has(job.state)) return false;
    if (unbegun) {
      // BoxPilot restarted before it began, so it is still to do, and this was no try.
      if (job.state === "awaiting_approval") { try { jobs.cancelJob(job.id, job.createdBy, { role: "owner", reason: "BoxPilot restarted before the update window started it" }); } catch { return false; } }
      countTry(item, -1);
      night.running = null;
      keep(night);
      return true;
    }
    let ending = { result: "failed", reason: words(job?.error) || "The job's record is gone" };
    if (job?.state === "completed") {
      const after = item.restarts ? await switchEnding(item, job.updatedAt ?? at) : { result: "updated", reason: null };
      if (!after) return false;
      ending = after;
    }
    night.done.push({ ...shown(item), ...ending, jobId: job?.id ?? jobId, at: now().toISOString() });
    night.running = null;
    keep(night);
    return true;
  }

  async function close(night, { stopped = null, left = null } = {}) {
    const rest = left ?? (stopped ? await overview.plan().catch(() => []) : []);
    const waited = stopped ?? (rest.length ? night.waitingFor : null);
    const closed = { ...night, running: null, waitingFor: null, stopped: waited, left: rest.filter((item) => !night.done.some((entry) => entry.id === item.id)).map(shown), closedAt: now().toISOString() };
    const record = recordOf(store);
    // The same reason every night is told once: the disk being full has an alert of its own.
    const said = nightWords(closed);
    const same = closed.stopped && !closed.done.length && record.told === closed.stopped;
    save({ open: null, nights: [closed, ...record.nights].slice(0, keptNights), told: closed.done.length ? null : closed.stopped });
    const count = (result) => closed.done.filter((entry) => entry.result === result).length;
    audit("updates.window.closed", closed, { updated: count("updated"), failed: count("failed"), left: closed.left.length, ...(closed.stopped ? { stopped: closed.stopped } : {}) });
    if (said && !same) await alerts?.tell({ key: "updates.window", ...said, message: `${said.message} Updates, Schedule has the list.` });
  }

  async function begin(night, item, settings) {
    let job = null;
    const refuse = (reason) => {
      night.done.push({ ...shown(item), result: "not-started", reason: words(reason), jobId: null, at: now().toISOString() });
      night.running = null;
      keep(night);
    };
    try {
      job = await jobs.createOperationJob(item.operationId, item.parameters, settings.by, { role: "owner" });
      // What it acts on can be high risk (an app of the owner's own that reaches the server): a password, not a window.
      if (job.risk === "high") throw new Error("it is high risk and takes your password");
      const beside = workBeside(job.id);
      if (beside) {
        jobs.cancelJob(job.id, settings.by, { role: "owner", reason: `${beside}, so the update window waits` });
        night.waitingFor = beside;
        return keep(night);
      }
      store.addJobStep(job.id, "window", "completed", "Started by the update window.");
      night.waitingFor = null;
      night.running = { item, jobId: job.id, at: now().toISOString() };
      keep(night);
      countTry(item);
      await jobs.approveAndStart(job.id, settings.by, {});
    } catch (error) {
      if (job && store.getJob(job.id)?.state === "awaiting_approval") { try { jobs.cancelJob(job.id, settings.by, { role: "owner", reason: `The update window could not start it: ${words(error.message, 200)}` }); } catch { /* it moved on meanwhile */ } }
      refuse(error.message);
    }
  }

  /** Why the window may not start anything in the name of who turned it on; null when it may. */
  function refusal(settings) {
    if (store.findOwnerById(settings.by)?.role !== "owner") return "The account that turned the window on is no longer an owner. Turn it on again";
    return approvalModeOf(store) === "always-password" ? "Approvals are set to always ask for your password" : null;
  }

  async function step() {
    const settings = readWindow(store);
    const window = settings.enabled ? windowAt(settings, now()) : null;
    const { open, nights } = recordOf(store);
    let night = open;
    if (night?.running && !await settle(night)) return;
    if (night && !settings.enabled) return void await close(night, { stopped: "You turned the window off" });
    if (night && !(window?.open && window.key === night.key)) return void await close(night, { left: await overview.plan().catch(() => []) });
    if (!window?.open || nights[0]?.key === window.key) return;
    if (!night) {
      night = { key: window.key, openedAt: now().toISOString(), closedAt: null, running: null, waitingFor: null, stopped: null, done: [], left: [] };
      keep(night);
      audit("updates.window.opened", night, { until: window.endsAt.toISOString() });
    }
    const refused = refusal(settings);
    if (refused) return void await close(night, { stopped: refused });
    if (night.done.filter((entry) => entry.result === "failed").length >= failuresToStop) return void await close(night, { stopped: "Two updates did not hold" });

    const seen = conditions();
    const waiting = seen === null ? "BoxPilot has just started and is checking the server" : troubleIn(seen) ?? workBeside() ?? await workBelow();
    if (waiting) {
      if (night.waitingFor !== waiting) { night.waitingFor = waiting; keep(night); }
      return;
    }
    // Read again before each one: what somebody updated by hand meanwhile is no longer in it.
    const due = (await overview.plan()).filter((item) => !night.done.some((entry) => entry.id === item.id));
    const next = due.find((item) => window.endsAt.getTime() - now().getTime() >= roomMs[item.kind]);
    if (!next) return void await close({ ...night, waitingFor: null }, { left: due });
    await begin(night, next, settings);
  }

  async function tick() {
    if (working) return;
    working = true;
    try { await step(); } finally { working = false; }
  }

  /**
   * For the page. `people: false` leaves out the tools in people's homes, as the lists do, and only
   * the owner reads whose name it runs in and the jobs, which are that account's.
   * @param {{ people?: boolean, owner?: boolean }} [options]
   */
  function status({ people = true, owner = true } = {}) {
    const { by, since: _since, ...settings } = readWindow(store);
    const mine = (entry) => people || !entry.id.startsWith("tool:pipx:");
    const tidy = (night) => ({ ...night, running: night.running && mine(night.running.item) ? { ...shown(night.running.item), jobId: owner ? night.running.jobId : null, at: night.running.at } : null, done: night.done.filter(mine).map((entry) => (owner ? entry : { ...entry, jobId: null })), left: night.left.filter(mine) });
    const { open, nights } = recordOf(store);
    const window = settings.enabled ? windowAt(readWindow(store), now()) : null;
    // A window that has done its work for tonight is over: the next one is what comes.
    const next = window && nights[0]?.key === window.key ? windowAt(readWindow(store), new Date(window.endsAt.getTime())) : window;
    return {
      settings: { ...settings, by: by && owner ? store.findOwnerById(by)?.username ?? null : null },
      next: next && { startsAt: next.startsAt.toISOString(), endsAt: next.endsAt.toISOString(), open: next.open },
      blocked: settings.enabled ? refusal(readWindow(store)) : null, open: open && tidy(open), nights: nights.map(tidy),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone, generatedAt: now().toISOString(),
    };
  }

  /** Change the settings; the problem in words, or null. */
  function change(patch, by) {
    const problem = saveWindow(store, patch, { by, now: now() });
    if (!problem) { const { enabled, startsAt, endsAt, kinds } = readWindow(store); store.recordAudit("updates.window.changed", { actorId: by, subjectId: null, details: { enabled, startsAt, endsAt, kinds } }); }
    return problem;
  }

  /** @param {{ tickMs?: number }} [options] */
  function start({ tickMs = 60_000 } = {}) {
    const timer = setInterval(() => { tick().catch(logged("update window")); }, tickMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return { tick, status, change, start };
}
