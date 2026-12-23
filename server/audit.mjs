/**
 * The Audit (M117, ADR-021): BoxPilot watches the owner's Cloudflare account and GitHub repositories
 * on its own cadence and keeps what it saw, what changed, and how to fix each finding. It only
 * reads. The tokens are read-only by design and live in the root-only credential store; a root task
 * (server/tasks/audit.mjs) holds them for the length of one run and hands back results with no token
 * in them. This service, in the web process, never sees a token: it asks the helper for a run, keeps
 * the answer, compares it with the run before, and tells the owner when something new and serious
 * appears.
 *
 * Every read here is the owner's: the page, the report and the agents' tool are owner-only, since the
 * results map the owner's whole account (zones, addresses, Workers, tokens by name).
 */
import { compareRuns, countBySeverity, findingsOf, renderHtml, renderMarkdown, severities } from "../packages/audit/src/index.mjs";

// google is a service account's JSON key, used only to ask Google whose a leaked Google API key is (ADR-021, addendum).
export const auditCredentials = Object.freeze({ cloudflare: "audit-cloudflare-token", github: "audit-github-token", google: "audit-google-account" });
export const auditSources = Object.freeze(Object.keys(auditCredentials));

export const auditSettingKey = "audit";
export const auditLatestKey = "auditLatest";
export const auditPreviousKey = "auditPrevious";
export const auditHistoryKey = "auditHistory";

const auditIntervalChoices = Object.freeze([6, 12, 24, 48, 168]);
const defaultAuditHours = 24;
export const historyLimit = 90;
export const repoLimit = 100;
/** A run asked for from the page waits at least this long after the last one, so a held button does not spend the API limits. */
const runNowMinMs = 60_000;
const auditNoticeFamily = "audit.findings";

/** A source that fails this many runs in a row is told to the owner, once. */
const unreadNoticeAt = 2;
const sourceNames = { cloudflare: "Cloudflare", github: "GitHub", google: "Google Cloud" };
const carriedLimit = 500;

/**
 * When a service that keeps its last good run tries again: one cadence after that run, and after
 * failed attempts an hour later, then two, then four, up to the cadence. Counted from the good run
 * alone, a revoked token meant a root task every ten minutes (audit 2026-12-23).
 * @param {{ startedAt?: string, lastAttempt?: { startedAt?: string | null, failures?: number } | null } | null} last
 * @param {number} everyHours
 * @returns {number | null} null when nothing has run
 */
export function retryDueAt(last, everyHours) {
  const good = Date.parse(last?.startedAt ?? "");
  const tried = Date.parse(last?.lastAttempt?.startedAt ?? "");
  const due = Number.isFinite(good) ? good + everyHours * 3600_000 : null;
  if (!Number.isFinite(tried)) return due;
  return Math.max(due ?? 0, tried + Math.min(everyHours, 2 ** (Math.max(1, last?.lastAttempt?.failures ?? 1) - 1)) * 3600_000);
}

/** How many runs in a row each source has failed, for the ones that were read once. */
function failingSources(before, run) {
  const names = new Set([...Object.keys(before?.sources ?? {}), ...Object.keys(run.sources ?? {})]);
  const out = {};
  for (const name of names) {
    if (run.sources?.[name]?.ok) continue;
    // A source whose token was taken away is not failing, unless nothing at all was read.
    if (!run.sources?.[name] && Object.keys(run.sources ?? {}).length) continue;
    if (!before?.sources?.[name]?.ok && !before?.failing?.[name]) continue;
    out[name] = (before?.failing?.[name] ?? 0) + 1;
  }
  return out;
}

/** Findings carried from before that this run did not look at either. */
function stillCarried(before, run) {
  const looked = new Map((run.results ?? []).map((entry) => [entry.key, entry.status]));
  return (Array.isArray(before.carried) ? before.carried : []).filter((key) => !["fail", "pass"].includes(looked.get(key) ?? ""));
}

const repoPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const warningLimit = 20;

export function normalizeAuditSettings(value) {
  const raw = isObject(value) ? value : {};
  return {
    enabled: raw.enabled !== false,
    everyHours: auditIntervalChoices.includes(raw.everyHours) ? raw.everyHours : defaultAuditHours,
    githubRepos: Array.isArray(raw.githubRepos) ? [...new Set(raw.githubRepos.filter((name) => typeof name === "string" && repoPattern.test(name) && !name.includes("..")))].slice(0, repoLimit) : [],
  };
}

/** What the page and the notice say about a run, without its results. */
function summarizeRun(run) {
  if (!isObject(run)) return null;
  return {
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    by: run.by ?? null,
    counts: countBySeverity(Array.isArray(run.results) ? run.results : []),
    sources: Object.fromEntries(Object.entries(run.sources ?? {}).map(([name, source]) => [name, { ok: Boolean(source?.ok), message: source?.message ?? null, requests: source?.requests ?? 0 }])),
    error: run.error ?? null,
  };
}

/**
 * The open findings as an agent reads them: the worst first, at most `limit`, each with its fix.
 * Plain data; the agent's harness boxes it as untrusted before the model sees it.
 */
export function findingsForAgents(run, { limit = 40 } = {}) {
  if (!isObject(run) || !Array.isArray(run.results)) return { ran: false, findings: [] };
  const open = findingsOf(run.results);
  return {
    ran: true,
    at: run.finishedAt ?? null,
    counts: countBySeverity(run.results),
    findings: open.slice(0, limit).map((entry) => ({ severity: entry.severity, source: entry.source, check: entry.check, subject: entry.subject, title: entry.title, problem: entry.problem ?? null, detail: entry.detail, fix: entry.fix ?? null })),
    more: Math.max(0, open.length - limit),
  };
}

/**
 * @param {{ store: any, helper?: any, alerts?: any, now?: () => Date, initialDelayMs?: number, tickMs?: number, runTimeoutMs?: number, warn?: (message: string) => void,
 *   setTimeout?: typeof globalThis.setTimeout, setInterval?: typeof globalThis.setInterval, clearTimeout?: typeof globalThis.clearTimeout, clearInterval?: typeof globalThis.clearInterval }} options
 */
export function createAuditService({ store, helper = null, alerts = null, now = () => new Date(), initialDelayMs = 5 * 60_000, tickMs = 10 * 60_000, runTimeoutMs = 7 * 60_000, warn = (message) => console.warn(message), setTimeout: delay = globalThis.setTimeout, setInterval: schedule = globalThis.setInterval, clearTimeout: cancel = globalThis.clearTimeout, clearInterval: unschedule = globalThis.clearInterval }) {
  /** @type {Promise<any> | null} */
  let inflight = null;
  let runningSince = null;
  const warned = new Set();

  const settings = () => normalizeAuditSettings(store.getSetting(auditSettingKey, null));
  const latest = () => { const raw = store.getSetting(auditLatestKey, null); return isObject(raw) ? raw : null; };
  const previous = () => { const raw = store.getSetting(auditPreviousKey, null); return isObject(raw) ? raw : null; };
  const history = () => { const raw = store.getSetting(auditHistoryKey, []); return Array.isArray(raw) ? raw : []; };

  function setSettings(patch, updatedBy = null) {
    const next = normalizeAuditSettings({ ...settings(), ...(isObject(patch) ? patch : {}) });
    store.setSetting(auditSettingKey, next, { updatedBy });
    return next;
  }

  /** Which tokens are saved: names and dates from the helper, never a value. Null when the helper did not answer. */
  async function tokens() {
    if (!helper) return null;
    try {
      const answer = await helper.request("audit.tokens.inspect", {}, { timeoutMs: 30_000 });
      return isObject(answer?.tokens) ? answer.tokens : null;
    } catch {
      return null;
    }
  }

  /** The next run: one cadence after the last good one, or sooner after failed ones (retryDueAt). */
  function dueAt() {
    return retryDueAt(latest(), settings().everyHours) ?? now().getTime();
  }

  /** Once, when a source that used to be read has failed twice in a row: until then only the page said so. */
  async function tellUnread(run, before, failing) {
    const stopped = Object.entries(failing).filter(([, times]) => times === unreadNoticeAt).map(([name]) => name);
    if (!alerts?.tell || !before || !stopped.length) return;
    const named = stopped.map((name) => sourceNames[name] ?? name);
    const why = stopped.map((name) => run.sources?.[name]?.message).find(Boolean) ?? run.error ?? "no answer";
    await alerts.tell({
      key: auditNoticeFamily,
      title: `The audit can no longer read ${named.join(" and ")}`,
      message: `The last two runs could not read ${named.join(" and ")}: ${why}. Nothing new there is found until it reads again. Open Audit to check the token.`,
      priority: "default",
    }).catch(() => {});
  }

  async function tell(run, before) {
    if (!alerts?.tell || !before) return;
    const diff = compareRuns(before.results, run.results, { carried: before.carried });
    const serious = diff.appeared.filter((entry) => entry.severity === "critical" || entry.severity === "high");
    if (!serious.length) return;
    const lines = serious.slice(0, 5).map((entry) => `${entry.severity}: ${entry.subject.parent ? `${entry.subject.name} (${entry.subject.parent})` : entry.subject.name}, ${entry.problem || entry.title}`);
    await alerts.tell({
      key: auditNoticeFamily,
      title: `The audit found ${serious.length} new ${serious.length === 1 ? "problem" : "problems"} to fix`,
      message: `${lines.join("; ")}${serious.length > 5 ? `; and ${serious.length - 5} more` : ""}. Open Audit for the fixes.`,
      priority: serious.some((entry) => entry.severity === "critical") ? "high" : "default",
    }).catch(() => {});
  }

  /** One run, start to finish. A run that could not be made at all is kept as a run with an error, so the page says why. */
  async function runOnce(by) {
    const startedAt = now().toISOString();
    let run;
    try {
      if (!helper) throw new Error("BoxPilot's helper is not running");
      const answer = await helper.request("audit.collect", { githubRepos: settings().githubRepos }, { timeoutMs: runTimeoutMs });
      if (!isObject(answer) || !Array.isArray(answer.results)) throw new Error("the audit gave no results");
      run = { ...answer, by };
    } catch (error) {
      run = { startedAt, finishedAt: now().toISOString(), by, sources: {}, results: [], counts: countBySeverity([]), error: String(error?.message ?? error).slice(0, 300) };
    }
    const before = latest();
    // A run that read nothing (no tokens, the helper away) does not push the last good one out.
    const readSomething = Object.values(run.sources ?? {}).some((source) => source?.ok);
    const failing = failingSources(before, run);
    if (readSomething) {
      run = { ...run, failing, carried: before ? compareRuns(before.results, run.results).unchecked.map((entry) => entry.key).concat(stillCarried(before, run)).slice(0, carriedLimit) : [] };
      if (before) store.setSetting(auditPreviousKey, before, { updatedBy: by });
      store.setSetting(auditLatestKey, run, { updatedBy: by });
      await tell(run, before);
    } else if (!before) {
      store.setSetting(auditLatestKey, run, { updatedBy: by });
    }
    const entry = summarizeRun(run);
    store.setSetting(auditHistoryKey, [entry, ...history()].slice(0, historyLimit), { updatedBy: by });
    if (!readSomething && before) store.setSetting(auditLatestKey, { ...before, failing, lastAttempt: { ...entry, failures: (before.lastAttempt?.failures ?? 0) + 1 } }, { updatedBy: by });
    await tellUnread(run, before, failing);
    return entry;
  }

  function run(by = "schedule") {
    if (inflight) return inflight;
    runningSince = now().toISOString();
    inflight = runOnce(by).finally(() => { inflight = null; runningSince = null; });
    return inflight;
  }

  /** Asked for from the page: started in the background, refused while one runs or one just ended. */
  function runNow(by) {
    if (inflight) return { started: false, running: true, reason: "An audit is already running." };
    const last = Date.parse(latest()?.finishedAt ?? "");
    if (Number.isFinite(last) && now().getTime() - last < runNowMinMs) return { started: false, running: false, reason: "The last audit ended less than a minute ago." };
    run(by).catch(warnOnce);
    return { started: true, running: true };
  }

  async function status() {
    const last = latest();
    const before = previous();
    const diff = last && before ? compareRuns(before.results, last.results, { carried: before.carried }) : null;
    return {
      settings: settings(),
      intervalChoices: auditIntervalChoices,
      tokens: await tokens(),
      running: Boolean(inflight),
      runningSince,
      nextAt: settings().enabled ? new Date(dueAt()).toISOString() : null,
      latest: last ? { ...summarizeRun(last), lastAttempt: last.lastAttempt ?? null, inventory: Object.fromEntries(Object.entries(last.sources ?? {}).map(([name, source]) => [name, source?.inventory ?? null])), results: last.results } : null,
      changes: diff ? { appeared: diff.appeared.map((entry) => entry.key), fixed: diff.fixed.map((entry) => ({ key: entry.key, severity: entry.severity, title: entry.title, subject: entry.subject, source: entry.source })), unchecked: diff.unchecked.map((entry) => entry.key), since: before.startedAt ?? null } : null,
      history: history().slice(0, 30),
      severities,
    };
  }

  /** The last run as a report: Markdown (what the agents read too) or one self-contained HTML page. */
  function report(format = "markdown") {
    const last = latest();
    if (!last) return null;
    return (format === "html" ? renderHtml : renderMarkdown)(last, { previous: previous(), title: "BoxPilot audit" });
  }

  function warnOnce(error) {
    const message = String(error?.message ?? error).slice(0, 300);
    if (warned.has(message) || warned.size >= warningLimit) return;
    warned.add(message);
    try { warn(`Audit: the run did not finish: ${message}`); } catch { /* nothing to do */ }
  }

  async function tick() {
    if (inflight || !settings().enabled) return null;
    if (now().getTime() < dueAt()) return null;
    // No token saved means nothing to read: wait without filling the history with empty runs.
    const saved = await tokens();
    if (saved && !Object.values(saved).some((entry) => entry?.saved)) return null;
    return run("schedule").catch((error) => { warnOnce(error); return null; });
  }

  function start() {
    const first = delay(() => { tick().catch(warnOnce); }, initialDelayMs);
    first?.unref?.();
    const timer = schedule(() => { tick().catch(warnOnce); }, tickMs);
    timer?.unref?.();
    return () => { cancel(first); unschedule(timer); };
  }

  return { settings, setSettings, status, run, runNow, report, latest, tick, start, findingsForAgents: (options) => findingsForAgents(latest(), options) };
}
