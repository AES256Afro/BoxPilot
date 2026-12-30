/**
 * Updating the owner's repositories (ADR-024) and websites (ADR-025): what was chosen on the page, or
 * what the update window takes, until each update is merged and each website deployed, or has a
 * reason why not. Checks, Dependabot and Cloudflare's builds take minutes, so this asks for one short
 * round at a time (`repository.updates.merge`, `website.updates.deploy`), each an ordinary job approved
 * in the name of the owner who started it, with longer waits between them. Where it stands is kept in
 * the settings, so a restart of BoxPilot goes on from there.
 */
import { logged } from "./logged-loop.mjs";
import { roundLimit } from "./ops/repository-updates.mjs";
import { siteLimit } from "./ops/website-updates.mjs";
import { unattendedRefusal } from "./update-nights.mjs";

const runSetting = "repositoryRun";
const minutes = (count) => count * 60_000;
/** Between one round and the next: checks often take a few minutes, a long test suite an hour. */
const waits = [1, 2, 3, 5, 10, 15, 20, 30].map(minutes);
/** After this an update that still waits is left for the owner to look at. */
const longestMs = 6 * 60 * 60_000;
/** A website waits this long for its repository's updates, so that it is deployed once with all of them. */
const togetherMs = minutes(60);
const failedRoundsToStop = 3;
const mostChosen = 200;
const ended = new Set(["completed", "failed", "cancelled"]);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const words = (value, limit = 300) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
const same = (left, right) => left.repository.toLowerCase() === right.repository.toLowerCase() && left.number === right.number;
const plural = (count, one) => `${count} ${one}${count === 1 ? "" : "s"}`;
const named = (item) => `${item.repository} ${item.package && item.to ? `${item.package} ${item.to}` : `#${item.number}`}`;

/** Whether a job is one of the rounds: how it ended is told with the rest, and not as a job of its own. */
export const repositoryRunOwns = (store, jobId) => store.getSetting(runSetting, null)?.running?.jobId === jobId;

/** What the owner is told once it is over, or null when nothing came of it. */
export function runWords(run) {
  const of = (...states) => run.items.filter((item) => states.includes(item.state));
  const sites = run.sites ?? [];
  const deployed = sites.filter((entry) => entry.state === "done");
  const notDeployed = sites.filter((entry) => entry.state !== "done");
  const [merged, open, left] = [of("merged"), of("failing", "blocked", "unchecked"), of("waiting")];
  if (!merged.length && !open.length && !left.length && !sites.length) return null;
  const parts = [];
  if (merged.length) parts.push(`Merged: ${merged.slice(0, 8).map(named).join(", ")}${merged.length > 8 ? ` and ${merged.length - 8} more` : ""}.`);
  for (const item of open.slice(0, 4)) parts.push(`Not merged: ${named(item)}. ${words(item.reason, 200).replace(/[.\s]*$/, "")}.`);
  if (open.length > 4) parts.push(`${open.length - 4} more were not merged.`);
  if (deployed.length) parts.push(`Deployed: ${deployed.slice(0, 8).map((entry) => entry.name).join(", ")}${deployed.length > 8 ? ` and ${deployed.length - 8} more` : ""}.`);
  for (const entry of notDeployed.slice(0, 4)) parts.push(`Not deployed: ${entry.name}.${entry.reason ? ` ${words(entry.reason, 200).replace(/[.\s]*$/, "")}.` : ""}`);
  if (left.length) parts.push(`${run.stopped ? run.stopped.replace(/[.\s]*$/, "") : "Still waiting after six hours"}: ${plural(left.length, "update")} left.`);
  const title = merged.length ? `${plural(merged.length, "update")} merged in your repositories` : open.length + left.length ? `${plural(open.length + left.length, "repository update")} not merged`
    : deployed.length ? `${plural(deployed.length, "website")} deployed` : `${plural(notDeployed.length, "website")} not deployed`;
  return { title, message: parts.join(" "), priority: "default" };
}

/**
 * @param {{
 *   store: any, jobs: any, sources: { waiting: () => any[], settled: (results: any[]) => void, read: () => Promise<any>, maySet: (name: string) => boolean, writer: () => Promise<boolean>, deployer: () => Promise<boolean>, site: (id: string) => any, sitesDeployed: (ids: string[]) => void },
 *   alerts?: { tell: (notice: any) => Promise<any> } | null, now?: () => Date,
 * }} dependencies
 */
export function createRepositoryRun({ store, jobs, sources, alerts = null, now = () => new Date() }) {
  let working = false;
  const kept = () => { const value = store.getSetting(runSetting, null); return isObject(value) ? value : null; };
  const keep = (run) => store.setSetting(runSetting, run, { updatedBy: null });
  const isOpen = (run) => Boolean(run && !run.closedAt);

  /** One of the updates that wait, as the list shows it: the caller names it and nothing else. */
  const itemOf = (pull, unchecked, anyway = false) => ({ repository: pull.repository, number: pull.number, title: pull.title, url: pull.url, package: pull.package, from: pull.from, to: pull.to, count: pull.count, step: pull.step ?? null, unchecked, anyway, state: "waiting", reason: null, asked: null, page: null, log: null, mayPass: false, lookedAt: null });
  /** A website may start: its repository's own updates are through, or have had their hour. */
  const ready = (run, entry) => entry.state === "waiting" && (Boolean(entry.asked) || now().getTime() - Date.parse(run.startedAt) > togetherMs || !run.items.some((item) => item.state === "waiting" && item.repository === entry.repository));

  /**
   * Start with these, or add them to what already runs. The problem in words, or null.
   * @param {{ updates?: Array<{ repository: string, number: number, unchecked?: boolean, anyway?: boolean }>, setup?: string[], sites?: string[], by: string, nightly?: boolean }} chosen
   */
  async function begin({ updates = [], setup = [], sites = [], by, nightly = false }) {
    if (!updates.length && !setup.length && !sites.length) return null;
    if (updates.length + setup.length + sites.length > mostChosen) return `Choose at most ${mostChosen} at a time`;
    const refused = unattendedRefusal(store, by, "Sign in as an owner to start this");
    if (refused) return refused;
    const places = [...new Set(sites)].map((id) => ({ id, ...sources.site(id) }));
    const without = places.find((entry) => !entry.way);
    if (without) return `BoxPilot has no way to deploy ${without.name ?? "that website"} from here. Its row says what is missing`;
    if ((updates.length || setup.length || places.some((entry) => entry.way === "workflow")) && !await sources.writer()) return "BoxPilot has no GitHub token that may update your repositories. Save one first";
    if (places.some((entry) => entry.way !== "workflow") && !await sources.deployer()) return "BoxPilot has no Cloudflare token that may deploy your websites. Save one first";
    const waiting = sources.waiting();
    const items = [];
    for (const { repository, number, unchecked, anyway } of updates) {
      const pull = waiting.find((entry) => same(entry, { repository, number }));
      if (!pull) return `${repository}#${number} is not one of the updates that wait. Check everything again`;
      if (!items.some((entry) => same(entry, pull))) items.push(itemOf(pull, unchecked === true, anyway === true));
    }
    const unread = setup.find((name) => !sources.maySet(name));
    if (unread) return `BoxPilot has not read ${unread}. Check everything again`;
    const at = now().toISOString();
    const before = kept();
    const base = isOpen(before) ? before : { startedAt: at, closedAt: null, stopped: null, running: null, rounds: 0, failedRounds: 0, items: [], setup: [], sites: [], nightly };
    keep({
      ...base, by, nextAt: at, rounds: 0, startedAt: at, nightly: base.nightly && nightly,
      items: [...base.items.filter((entry) => !items.some((item) => same(entry, item))), ...items],
      setup: [...base.setup.filter((entry) => !setup.includes(entry.name)), ...[...new Set(setup)].map((name) => ({ name, state: "waiting", reason: null, number: null, url: null }))],
      sites: [...(base.sites ?? []).filter((entry) => !sites.includes(entry.site)), ...places.map((entry) => ({ site: entry.id, name: entry.name, repository: entry.repository, way: entry.way, workflow: entry.workflow, state: "waiting", reason: null, asked: null, page: null, lookedAt: null }))],
    });
    store.recordAudit("repositories.update.started", { actorId: by, subjectId: null, details: { updates: items.length, setup: setup.length, sites: places.length, nightly } });
    tick().catch(logged("The repositories' updates"));
    return null;
  }

  /** The update window's part: patch updates whose checks pass or still run. Nothing when no token is saved. */
  async function nightly(by) {
    if (isOpen(kept()) || !await sources.writer()) return;
    const updates = sources.waiting().filter((pull) => pull.step === "patch" && ["passing", "pending"].includes(pull.checks)).slice(0, mostChosen);
    const problem = await begin({ updates, by, nightly: true });
    if (problem) throw new Error(problem);
  }

  /** What a round answered (index.mjs's record hook). It runs in this process before the job is complete. */
  function record(job, result) {
    const run = kept();
    if (!isOpen(run) || run.running?.jobId !== job.id) return;
    const results = Array.isArray(result?.results) ? result.results : [];
    const at = now().toISOString();
    if (run.running.kind === "setup") {
      for (const entry of run.setup) {
        const answer = results.find((item) => String(item.repository).toLowerCase() === entry.name.toLowerCase());
        if (!answer) continue;
        Object.assign(entry, { state: answer.number || answer.done ? "done" : "blocked", reason: answer.reason ?? null, number: answer.number ?? null, url: answer.url ?? null });
        // Its pull request only changes dependabot.yml, which no check of the project looks at.
        if (answer.number && !run.items.some((item) => same(item, { repository: entry.name, number: answer.number }))) run.items.push(itemOf({ repository: entry.name, number: answer.number, title: "Look for new versions with Dependabot", url: answer.url, package: null, from: null, to: null, count: 1, step: null }, true));
      }
    } else if (run.running.kind === "deploy") {
      for (const entry of run.sites) {
        const answer = results.find((other) => other.site === entry.site);
        if (answer) Object.assign(entry, { state: answer.state, reason: answer.reason ?? null, asked: answer.asked ?? null, page: answer.url ?? null, lookedAt: at });
      }
      sources.sitesDeployed(results.filter((entry) => entry.state === "done").map((entry) => entry.site));
    } else {
      for (const item of run.items) {
        const answer = results.find((entry) => same(entry, item));
        if (answer) Object.assign(item, { state: answer.state, reason: answer.reason ?? null, asked: answer.asked ?? null, page: answer.url ?? null, log: answer.log ?? null, mayPass: answer.anyway === true, lookedAt: at });
      }
      sources.settled(results.filter((entry) => ["merged", "closed"].includes(entry.state)));
    }
    const updating = run.items.some((item) => item.state === "waiting");
    // Merging and deploying take turns: the wait grows once for both.
    Object.assign(run, { running: null, failedRounds: 0, rounds: run.rounds + (run.running.kind === "merge" || (run.running.kind === "deploy" && !updating) ? 1 : 0) });
    const next = [...run.items.filter((item) => item.state === "waiting"), ...(run.sites ?? []).filter((entry) => ready(run, entry))];
    const longestAgo = Math.min(...next.map((entry) => Date.parse(entry.lookedAt ?? "") || 0));
    run.nextAt = new Date(run.setup.some((entry) => entry.state === "waiting") || !next.length ? now().getTime() : Math.max(now().getTime(), longestAgo + (waits[Math.min(Math.max(run.rounds, 1), waits.length) - 1]))).toISOString();
    keep(run);
  }

  async function close(run, stopped = null) {
    const closed = { ...run, running: null, nextAt: null, stopped, closedAt: now().toISOString() };
    keep(closed);
    const count = (state) => closed.items.filter((item) => item.state === state).length;
    store.recordAudit("repositories.update.finished", { actorId: run.by, subjectId: null, details: { merged: count("merged"), failing: count("failing"), blocked: count("blocked"), left: count("waiting"), deployed: (closed.sites ?? []).filter((entry) => entry.state === "done").length, ...(stopped ? { stopped } : {}) } });
    sources.read().catch(logged("The repositories and websites"));
    const said = runWords(closed);
    // A night in which nothing merged and nothing needs the owner is not worth a message.
    if (said && !(closed.nightly && !count("merged") && !count("failing"))) await alerts?.tell({ key: "repositories.update", ...said, message: `${said.message} Updates has the list.` });
  }

  async function step() {
    const run = kept();
    if (!isOpen(run)) return;
    if (run.running) {
      const job = store.getJob(run.running.jobId);
      if (job && !ended.has(job.state) && job.state !== "awaiting_approval") return;
      // It ended without an answer: it failed, or BoxPilot restarted under it. The next round looks again.
      if (job?.state === "awaiting_approval") { try { jobs.cancelJob(job.id, job.createdBy, { role: "owner", reason: "BoxPilot restarted before it began" }); } catch { return; } }
      Object.assign(run, { running: null, failedRounds: run.failedRounds + (job?.state === "failed" ? 1 : 0), nextAt: new Date(now().getTime() + waits[0]).toISOString() });
      keep(run);
      if (run.failedRounds >= failedRoundsToStop) return void await close(run, words(job?.error) || "The last three tries failed");
      return;
    }
    if (run.stopAsked) return void await close(run, "You stopped it");
    const refused = unattendedRefusal(store, run.by, "The account that started this is no longer an owner");
    if (refused) return void await close(run, refused);
    const setup = run.setup.filter((entry) => entry.state === "waiting");
    const waiting = run.items.filter((item) => item.state === "waiting");
    const deploying = (run.sites ?? []).filter((entry) => entry.state === "waiting");
    if (!setup.length && !waiting.length && !deploying.length) return void await close(run);
    if (now().getTime() - Date.parse(run.startedAt) > longestMs) return void await close(run);
    if (Date.parse(run.nextAt ?? "") > now().getTime() || store.listActiveJobs().length) return;
    // Those never looked at first, then the ones looked at longest ago.
    const byLook = (left, right) => String(left.lookedAt ?? "").localeCompare(String(right.lookedAt ?? ""));
    const [round, sites] = [waiting.sort(byLook).slice(0, roundLimit), deploying.filter((entry) => ready(run, entry)).sort(byLook).slice(0, siteLimit)];
    if (!setup.length && !round.length && !sites.length) return;
    const kind = setup.length ? "setup" : !sites.length || (round.length && byLook(round[0], sites[0]) <= 0) ? "merge" : "deploy";
    const [operation, parameters] = kind === "setup" ? ["repository.updates.setup", { repositories: setup.slice(0, roundLimit).map((entry) => entry.name) }]
      : kind === "merge" ? ["repository.updates.merge", { updates: round.map(({ repository, number, unchecked, anyway = false, asked }) => ({ repository, number, unchecked, anyway, asked })) }]
        : ["website.updates.deploy", { sites: sites.map(({ site, repository, way, workflow, asked }) => ({ site, repository: way === "workflow" ? repository : null, workflow: way === "workflow" ? workflow : null, asked })) }];
    const job = await jobs.createOperationJob(operation, parameters, run.by, { role: "owner" });
    // More may have been added, or Stop pressed, while the job was made.
    const latest = kept();
    if (!isOpen(latest) || latest.stopAsked) return void jobs.cancelJob(job.id, run.by, { role: "owner", reason: "You stopped it" });
    keep({ ...latest, running: { jobId: job.id, kind, at: now().toISOString() } });
    await jobs.approveAndStart(job.id, run.by, {});
  }

  async function tick() {
    if (working) return;
    working = true;
    try { await step(); } finally { working = false; }
  }

  /** Ask for nothing more. A round that is on its way ends first; what it merged stays merged. */
  async function stop() {
    const run = kept();
    if (!isOpen(run)) return;
    if (run.running) keep({ ...run, stopAsked: true });
    else await close(run, "You stopped it");
  }

  /** For the page, the owner's. */
  function status() {
    const run = kept();
    if (!run) return null;
    const { by: _by, failedRounds: _failed, stopAsked = false, items, sites = [], ...rest } = run;
    const shown = ({ asked: _asked, ...entry }) => entry;
    return { ...rest, open: isOpen(run), stopping: isOpen(run) && stopAsked, items: items.map(shown), sites: sites.map(shown) };
  }

  /** @param {{ tickMs?: number }} [options] */
  function start({ tickMs = 10_000 } = {}) {
    const timer = setInterval(() => { tick().catch(logged("The repositories' updates")); }, tickMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return { begin, nightly, record, stop, status, tick, start };
}
