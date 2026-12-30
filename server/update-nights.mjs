/**
 * The update window's nights (ADR-022): once a minute while the window is open, look at what may be
 * installed and start one thing, as an ordinary job approved in the name of the owner who turned the
 * window on. Nothing starts beside other work, and nothing new starts when it might not fit before
 * the window closes. Each update keeps its own way back: an app is backed up first, and an app, a
 * tool or a Node.js that is not well afterwards is put back by its own operation.
 *
 * "Update everything" on the page is a run of the same kind: what the owner chose, one after another
 * and in their name, starting now and with no hour at which it has to stop.
 *
 * Where a night stands is kept in the settings, not in memory: Ubuntu's updates and BoxPilot's own
 * Node.js restart BoxPilot, and the night goes on from there.
 */
import { logged } from "./logged-loop.mjs";
import { approvalModeOf } from "./ops/risk.mjs";
import { mostTries, readWindow, roomMs, saveWindow, windowAt } from "./update-window.mjs";

const nightsSetting = "updateNights";
const triesSetting = "updateTries";
/** Which run was asked to stop, by its key. Apart from the run, which is written while one is under way. */
const stopSetting = "updateRunStop";
const keptNights = 14;
/** A version nobody has offered for this long is not coming back. */
const triesForgottenMs = 60 * 24 * 60 * 60_000;
/** Somebody with an approval open on their screen goes first, for this long. */
const personFirstMs = 5 * 60_000;
/** The restart onto a new Node.js waits for an idle moment; past this the night ends without it. */
const switchWaitMs = 60 * 60_000;
const failuresToStop = 2;
/** A run the owner started goes on past one that did not hold; this many one after another have one cause. */
const failuresInARow = 3;
const ended = new Set(["completed", "failed", "cancelled"]);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const words = (value, limit = 300) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
const shown = ({ id, kind, name, where, from, to, count = null }) => ({ id, kind, name, where, from, to, count });

/** How often each version was started by the window without holding. */
export const triesOf = (store) => { const value = store.getSetting(triesSetting, null); return isObject(value) ? value : {}; };

const recordOf = (store) => {
  const value = store.getSetting(nightsSetting, null);
  return { open: isObject(value?.open) ? value.open : null, run: isObject(value?.run) ? value.run : null, nights: Array.isArray(value?.nights) ? value.nights : [], told: value?.told ?? null };
};

/** Whether a job is one the window or a run started: its ending is told with the rest, and not also as a failed job. */
export function windowOwns(store, jobId) {
  const { open, run, nights } = recordOf(store);
  return [open, run].some((night) => night?.running?.jobId === jobId) || [open, run, nights[0]].some((night) => night?.done.some((entry) => entry.jobId === jobId));
}

/** Why nothing may be started in this account's name without it being there to approve; null when it may. */
export function unattendedRefusal(store, by, noOwner) {
  if (store.findOwnerById(by)?.role !== "owner") return noOwner;
  return approvalModeOf(store) === "always-password" ? "Approvals are set to always ask for your password" : null;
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
  const title = failed.length ? `${failed.length} update${failed.length === 1 ? "" : "s"} did not hold` : updated.length ? `${updated.length} update${updated.length === 1 ? "" : "s"} installed` : night.manual ? "The updates did not start" : "The update window did not run";
  return { title, message: parts.join(" "), priority: failed.length ? "high" : "default" };
}

/**
 * @param {{
 *   store: any, jobs: any, helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> },
 *   overview: { plan: () => Promise<any[]>, choices?: () => Promise<any[]> }, runtimes: { inspect: () => Promise<any> },
 *   alerts?: { tell: (notice: any) => Promise<any> } | null,
 *   conditions?: () => string[] | null, repositories?: { nightly: (by: string) => Promise<void> } | null, now?: () => Date,
 * }} dependencies `conditions` are the last health round's, or null while none has run since BoxPilot started.
 */
export function createUpdateNights({ store, jobs, helper, overview, runtimes, alerts = null, repositories = null, conditions = () => [], now = () => new Date() }) {
  let working = false;
  const save = (patch) => store.setSetting(nightsSetting, { ...recordOf(store), ...patch }, { updatedBy: null });
  const keep = (night) => save(night.manual ? { run: night } : { open: night });
  const audit = (action, night, details) => store.recordAudit(action, { actorId: night.manual ? night.by : readWindow(store).by, subjectId: night.key, details });
  const starter = (night) => (night.manual ? "Update everything" : "the update window");

  /** What else the server is doing, in words, or null when nothing. `own` is the window's own job. */
  function workBeside(own = null, manual = false) {
    const active = store.listActiveJobs().find((job) => job.id !== own);
    if (active) return `${active.title} is running`;
    const flow = (store.listFlows?.() ?? []).find((entry) => entry.lastResult?.startsWith("running step"));
    if (flow) return `The automation ${flow.name} is running`;
    // The owner who started a run is the somebody: an approval they left open does not hold it up.
    const asked = !manual && store.listAwaitingApproval().find((job) => job.id !== own && now().getTime() - Date.parse(job.createdAt) < personFirstMs);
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
      if (job.state === "awaiting_approval") { try { jobs.cancelJob(job.id, job.createdBy, { role: "owner", reason: `BoxPilot restarted before ${starter(night)} started it` }); } catch { return false; } }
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

  async function begin(night, item, by) {
    let job = null;
    const refuse = (reason) => {
      night.done.push({ ...shown(item), result: "not-started", reason: words(reason), jobId: null, at: now().toISOString() });
      night.running = null;
      keep(night);
    };
    try {
      job = await jobs.createOperationJob(item.operationId, item.parameters, by, { role: "owner" });
      // What it acts on can be high risk (an app of the owner's own that reaches the server): a password, not a window.
      if (job.risk === "high") throw new Error("it is high risk and takes your password");
      const beside = workBeside(job.id, night.manual);
      if (beside) {
        jobs.cancelJob(job.id, by, { role: "owner", reason: `${beside}, so ${starter(night)} waits` });
        night.waitingFor = beside;
        return keep(night);
      }
      store.addJobStep(job.id, "window", "completed", `Started by ${starter(night)}.`);
      night.waitingFor = null;
      night.running = { item, jobId: job.id, at: now().toISOString() };
      keep(night);
      countTry(item);
      await jobs.approveAndStart(job.id, by, {});
    } catch (error) {
      if (job && store.getJob(job.id)?.state === "awaiting_approval") { try { jobs.cancelJob(job.id, by, { role: "owner", reason: `It could not be started: ${words(error.message, 200)}` }); } catch { /* it moved on meanwhile */ } }
      refuse(error.message);
    }
  }

  /** Why the window may not start anything in the name of who turned it on; null when it may. */
  const refusal = (settings) => unattendedRefusal(store, settings.by, "The account that turned the window on is no longer an owner. Turn it on again");

  /** Start what the owner chose, by the ids of its rows. The problem in words, or null. */
  async function run(ids, by) {
    const { open, run: before } = recordOf(store);
    if (!ids.length) return null;
    if (open) return "The update window is installing updates now. Try again when it is done";
    if (before && !before.closedAt) return "Updates are being installed already";
    const refused = unattendedRefusal(store, by, "Sign in as an owner to start this");
    if (refused) return refused;
    const trouble = troubleIn(conditions() ?? []);
    if (trouble) return `${trouble}. Solve that first: an update could not be put back`;
    const chosen = (await overview.choices()).filter((item) => ids.includes(item.id));
    if (!chosen.length) return "None of these wait any more. Check everything again";
    const night = { manual: true, by, key: now().toISOString(), openedAt: now().toISOString(), closedAt: null, running: null, waitingFor: null, stopped: null, wanted: chosen.map(shown), done: [], left: [] };
    keep(night);
    audit("updates.run.started", night, { updates: chosen.length });
    tick().catch(logged("update run"));
    return null;
  }

  /** Start nothing more. What is being installed now is finished first. */
  function stopRun() {
    const { run: night } = recordOf(store);
    if (night && !night.closedAt) store.setSetting(stopSetting, night.key, { updatedBy: null });
  }

  const stopAsked = (night) => store.getSetting(stopSetting, null) === night.key;

  async function closeRun(night, stopped = null) {
    const done = new Set(night.done.map((entry) => entry.id));
    const closed = { ...night, running: null, waitingFor: null, stopped, left: stopped ? night.wanted.filter((item) => !done.has(item.id)) : [], closedAt: now().toISOString() };
    keep(closed);
    const count = (result) => closed.done.filter((entry) => entry.result === result).length;
    audit("updates.run.finished", closed, { updated: count("updated"), failed: count("failed"), left: closed.left.length, ...(stopped ? { stopped } : {}) });
    const said = nightWords(closed);
    if (said) await alerts?.tell({ key: "updates.run", ...said, message: `${said.message} Updates has the list.` });
  }

  async function stepRun(night) {
    if (night.running && !await settle(night)) return;
    const refused = unattendedRefusal(store, night.by, "The account that started this is no longer an owner");
    if (refused || stopAsked(night)) return void await closeRun(night, refused ?? "You stopped it");
    if (night.done.length >= failuresInARow && night.done.slice(-failuresInARow).every((entry) => entry.result === "failed")) return void await closeRun(night, "Three updates one after another did not hold");
    if (night.wanted.every((item) => night.done.some((entry) => entry.id === item.id))) return void await closeRun(night);
    const seen = conditions();
    const trouble = seen && troubleIn(seen);
    if (trouble) return void await closeRun(night, trouble);
    const waiting = seen === null ? "BoxPilot has just started and is checking the server" : workBeside(null, true) ?? await workBelow();
    if (waiting) {
      if (night.waitingFor !== waiting) { night.waitingFor = waiting; keep(night); }
      return;
    }
    // Read again before each one: what somebody updated by hand meanwhile is no longer in it.
    const left = (await overview.choices()).filter((item) => night.wanted.some((entry) => entry.id === item.id) && !night.done.some((entry) => entry.id === item.id));
    // Stop may have been pressed while that was read.
    if (stopAsked(night)) return void await closeRun(night, "You stopped it");
    if (!left.length) return void await closeRun(night);
    const [next] = left;
    const { to } = night.wanted.find((entry) => entry.id === next.id);
    if (to === (next.to ?? null)) return void await begin(night, next, night.by);
    // The owner said yes to one version. Another one can be a bigger step.
    night.done.push({ ...shown(next), result: "not-started", reason: `${next.to} came out meanwhile. Start it again to install that`, jobId: null, at: now().toISOString() });
    keep(night);
  }

  async function step() {
    const settings = readWindow(store);
    const window = settings.enabled ? windowAt(settings, now()) : null;
    const { open, run: manual, nights } = recordOf(store);
    // A run is finished before a night begins; run() starts none beside an open night.
    if (manual && !manual.closedAt) return void await stepRun(manual);
    let night = open;
    if (night?.running && !await settle(night)) return;
    if (night && !settings.enabled) return void await close(night, { stopped: "You turned the window off" });
    if (night && !(window?.open && window.key === night.key)) return void await close(night, { left: await overview.plan().catch(() => []) });
    if (!window?.open || nights[0]?.key === window.key) return;
    if (!night) {
      night = { key: window.key, openedAt: now().toISOString(), closedAt: null, running: null, waitingFor: null, stopped: null, done: [], left: [] };
      keep(night);
      audit("updates.window.opened", night, { until: window.endsAt.toISOString() });
      // GitHub does that work, not this server, so it goes on by itself (repository-run.mjs).
      if (settings.kinds.includes("repositories") && !refusal(settings)) repositories?.nightly(settings.by).catch(logged("The repositories' updates"));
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
    await begin(night, next, settings.by);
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
    const tidyRun = ({ by: _by, wanted, ...night }) => ({ ...tidy(night), wanted: wanted.filter(mine), stopping: !night.closedAt && stopAsked(night) });
    const tidy = (night) => ({ ...night, running: night.running && mine(night.running.item) ? { ...shown(night.running.item), jobId: owner ? night.running.jobId : null, at: night.running.at } : null, done: night.done.filter(mine).map((entry) => (owner ? entry : { ...entry, jobId: null })), left: night.left.filter(mine) });
    const { open, run: manual, nights } = recordOf(store);
    const window = settings.enabled ? windowAt(readWindow(store), now()) : null;
    // A window that has done its work for tonight is over: the next one is what comes.
    const next = window && nights[0]?.key === window.key ? windowAt(readWindow(store), new Date(window.endsAt.getTime())) : window;
    return {
      settings: { ...settings, by: by && owner ? store.findOwnerById(by)?.username ?? null : null },
      next: next && { startsAt: next.startsAt.toISOString(), endsAt: next.endsAt.toISOString(), open: next.open },
      blocked: settings.enabled ? refusal(readWindow(store)) : null, open: open && tidy(open), run: manual && tidyRun(manual), nights: nights.map(tidy),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone, generatedAt: now().toISOString(),
    };
  }

  /** Change the settings; the problem in words, or null. */
  function change(patch, by) {
    const problem = saveWindow(store, patch, { by, now: now() });
    if (!problem) { const { enabled, startsAt, endsAt, kinds } = readWindow(store); store.recordAudit("updates.window.changed", { actorId: by, subjectId: null, details: { enabled, startsAt, endsAt, kinds } }); }
    return problem;
  }

  /** @param {{ tickMs?: number, runMs?: number }} [options] a run has somebody watching it, so it goes on within seconds. */
  function start({ tickMs = 60_000, runMs = 5_000 } = {}) {
    const timer = setInterval(() => { tick().catch(logged("update window")); }, tickMs);
    const running = setInterval(() => { const { run: night } = recordOf(store); if (night && !night.closedAt) tick().catch(logged("update run")); }, runMs);
    timer.unref?.(); running.unref?.();
    return () => { clearInterval(timer); clearInterval(running); };
  }

  return { tick, status, change, run, stopRun, start };
}
