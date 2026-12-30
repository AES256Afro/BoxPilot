/**
 * Site traffic: how much each of the owner's websites is used, from what Cloudflare saw in front of
 * it, so the owner knows which sites draw people, where from, how much data they move, and when one
 * is busier than its normal. Every domain on the Cloudflare account is read, wherever its site runs
 * (this server, a Worker, Pages), with the API token BoxPilot already keeps for the tunnel plus
 * Zone · Analytics · Read.
 *
 * A root task (server/tasks/site-traffic.mjs) reads Cloudflare; this service, in the web process,
 * never sees the token. It keeps one row a day per domain for longer than Cloudflare's own year, the
 * latest run's detail (hours, countries, pages), and works out each site's baseline: its median day
 * over the four weeks before yesterday. Owner only, like the account it maps.
 */
import { isIP } from "node:net";
import { analyticsPermission } from "./cloudflare-api.mjs";
import { retryDueAt } from "./audit.mjs";

const siteTrafficSettingKey = "siteTraffic";
export const siteTrafficLatestKey = "siteTrafficLatest";
export const siteTrafficDaysKey = "siteTrafficDays";

const intervalChoices = Object.freeze([3, 6, 12, 24]);
const defaultHours = 6;
/** Days of daily rows kept per domain: more than Cloudflare's own year, for year-on-year. */
export const keepDays = 400;
/** The first run reads this far back; later runs re-read five weeks, since Cloudflare's recent figures settle late. */
const firstBackfill = 364;
const laterBackfill = 35;
const baselineDays = 28;
/** A day counts as busier (or quieter) than normal past these, and only once a site has this many visitors a day to compare. */
const busierRatio = 2;
const quieterRatio = 0.5;
const meaningfulVisitors = 20;
const runNowMinMs = 60_000;
const tokenPage = "https://dash.cloudflare.com/profile/api-tokens";
const warningLimit = 20;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
/** Addresses the owner reads their sites from; Cloudflare's filter matches whole addresses, not ranges. */
export const maxOwnAddresses = 10;

/** A public address as the owner typed it, canonical, or null when it is not one address. */
export function ownAddress(value) {
  const text = String(value ?? "").trim();
  if (!isIP(text)) return null;
  return isIP(text) === 6 ? new URL(`http://[${text}]`).hostname.slice(1, -1) : text;
}

export function normalizeSiteTrafficSettings(value) {
  const raw = isObject(value) ? value : {};
  const ownAddresses = [...new Set((Array.isArray(raw.ownAddresses) ? raw.ownAddresses : []).map(ownAddress).filter(Boolean))].slice(0, maxOwnAddresses);
  return { enabled: raw.enabled !== false, everyHours: intervalChoices.includes(raw.everyHours) ? raw.everyHours : defaultHours, ownAddresses };
}

/** The owner's own share of a site's last 24 hours, as a run read it, or null when it was not read. */
function ownShareOf(value) {
  if (!isObject(value)) return null;
  return { requests: number(value.requests), bytes: number(value.bytes) };
}

/** A kept daily row, checked: [date, requests, cachedRequests, bytes, cachedBytes, pageViews, uniques, threats]. */
const validRow = (row) => Array.isArray(row) && row.length === 8 && typeof row[0] === "string" && datePattern.test(row[0]) && row.slice(1).every((value) => Number.isFinite(value) && value >= 0);

/** Pure, for tests: kept rows with a run's rows laid over them (a run's figure for a day wins), oldest first, at most `keepDays`. */
export function mergeDays(kept, fresh) {
  const byDate = new Map();
  for (const row of [...(Array.isArray(kept) ? kept : []), ...(Array.isArray(fresh) ? fresh : [])]) if (validRow(row)) byDate.set(row[0], row);
  return [...byDate.values()].sort((a, b) => a[0].localeCompare(b[0])).slice(-keepDays);
}

const dateBefore = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/**
 * Pure, for tests: the rows with a row of zeros for each whole day a good read covered and gave no
 * row for, from the first day known: Cloudflare may leave out a day with no requests at all, and
 * "yesterday" must not then be the last busy one. Days before the read's range stay as they are.
 */
export function withQuietDays(rows, today, backfillDays) {
  const reach = Number.isInteger(backfillDays) && backfillDays > 0 ? Math.min(backfillDays, keepDays) : 0;
  if (!rows.length || !reach) return rows;
  const known = new Set(rows.map((row) => row[0]));
  const from = [rows[0][0], dateBefore(today, reach)].sort().at(-1) ?? today;
  const quiet = [];
  for (let date = from; date < today; date = dateBefore(date, -1)) if (!known.has(date)) quiet.push([date, 0, 0, 0, 0, 0, 0, 0]);
  return quiet.length ? mergeDays(rows, quiet) : rows;
}

const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const dayOf = (row) => ({ date: row[0], requests: row[1], cachedRequests: row[2], bytes: row[3], cachedBytes: row[4], pageViews: row[5], visitors: row[6], threats: row[7] });

function totalOf(rows) {
  const sum = (index) => rows.reduce((total, row) => total + row[index], 0);
  const requests = sum(1);
  const bytes = sum(3);
  return {
    days: rows.length,
    requests,
    bytes,
    pageViews: sum(5),
    // Cloudflare counts a visitor once a day, so across days the fair figure is a day's average.
    visitorsPerDay: rows.length ? Math.round(sum(6) / rows.length) : 0,
    threats: sum(7),
    cachedShare: requests ? Math.round((sum(2) / requests) * 1000) / 1000 : null,
    cachedBytesShare: bytes ? Math.round((sum(4) / bytes) * 1000) / 1000 : null,
  };
}

/**
 * Pure, for tests: one site's figures as the page shows them. "Yesterday" is the day before today
 * (UTC, as Cloudflare counts), null when it was not read, and the baseline is the median day of the
 * 28 before it. All by date: a domain whose reads keep failing had last month's rows called
 * yesterday and "busier than usual" (audit 2026-12-23).
 * @param {any[]} rows kept daily rows, oldest first
 * @param {string} today the current UTC date
 */
export function siteFigures(rows, today) {
  const whole = rows.filter((row) => row[0] < today);
  const yesterday = dateBefore(today, 1);
  const yesterdayRow = whole.at(-1)?.[0] === yesterday ? whole.at(-1) : null;
  const before = whole.filter((row) => row[0] < yesterday && row[0] >= dateBefore(yesterday, baselineDays));
  const baseline = before.length >= 7 ? {
    days: before.length,
    requests: Math.round(median(before.map((row) => row[1]))),
    bytes: Math.round(median(before.map((row) => row[3]))),
    pageViews: Math.round(median(before.map((row) => row[5]))),
    visitors: Math.round(median(before.map((row) => row[6]))),
  } : null;
  let trend = baseline ? "normal" : "new";
  let ratio = null;
  if (baseline && yesterdayRow) {
    ratio = baseline.visitors ? Math.round((yesterdayRow[6] / baseline.visitors) * 100) / 100 : null;
    if (yesterdayRow[6] >= meaningfulVisitors && yesterdayRow[6] >= baseline.visitors * busierRatio) trend = "busier";
    else if (baseline.visitors >= meaningfulVisitors && yesterdayRow[6] <= baseline.visitors * quieterRatio) trend = "quieter";
  }
  const last = (count) => whole.filter((row) => row[0] >= dateBefore(today, count));
  return {
    yesterday: yesterdayRow ? dayOf(yesterdayRow) : null,
    today: rows.at(-1)?.[0] === today ? dayOf(rows.at(-1)) : null,
    last7: totalOf(last(7)),
    last30: totalOf(last(30)),
    baseline,
    trend,
    ratio,
    daily: last(30).map(dayOf),
    // A year of weeks for the long view: one point a week, visitors per day.
    weekly: (() => {
      const weeks = [];
      for (let end = whole.length; end > 0 && weeks.length < 52; end -= 7) weeks.unshift(whole.slice(Math.max(0, end - 7), end));
      return weeks.map((week) => ({ from: week[0][0], visitorsPerDay: Math.round(week.reduce((total, row) => total + row[6], 0) / week.length), requests: week.reduce((total, row) => total + row[1], 0) }));
    })(),
  };
}

/** The last 24 whole hours and the one under way, from a run's hourly rows; none from a run older than `cutoff`. */
function lastDayOf(hours, cutoff) {
  const all = (Array.isArray(hours) ? hours : []).filter((row) => Array.isArray(row) && typeof row[0] === "string");
  const rows = Date.parse(all.at(-1)?.[0] ?? "") >= cutoff ? all.slice(-24) : [];
  const sum = (index) => rows.reduce((total, row) => total + number(row[index]), 0);
  const requests = sum(1);
  return {
    requests,
    bytes: sum(2),
    pageViews: sum(4),
    cachedBytesShare: sum(2) ? Math.round((sum(3) / sum(2)) * 1000) / 1000 : null,
    hourly: rows.map((row) => ({ at: row[0], requests: number(row[1]), bytes: number(row[2]), pageViews: number(row[4]), visitors: number(row[5]) })),
  };
}

/**
 * @param {{ store: any, helper?: any, now?: () => Date, initialDelayMs?: number, tickMs?: number, runTimeoutMs?: number, warn?: (message: string) => void,
 *   setTimeout?: typeof globalThis.setTimeout, setInterval?: typeof globalThis.setInterval, clearTimeout?: typeof globalThis.clearTimeout, clearInterval?: typeof globalThis.clearInterval }} options
 */
export function createSiteTrafficService({ store, helper = null, now = () => new Date(), initialDelayMs = 3 * 60_000, tickMs = 10 * 60_000, runTimeoutMs = 9 * 60_000, warn = (message) => console.warn(message), setTimeout: delay = globalThis.setTimeout, setInterval: schedule = globalThis.setInterval, clearTimeout: cancel = globalThis.clearTimeout, clearInterval: unschedule = globalThis.clearInterval }) {
  /** @type {Promise<any> | null} */
  let inflight = null;
  let runningSince = null;
  const warned = new Set();

  const settings = () => normalizeSiteTrafficSettings(store.getSetting(siteTrafficSettingKey, null));
  const latest = () => { const raw = store.getSetting(siteTrafficLatestKey, null); return isObject(raw) ? raw : null; };
  const keptDays = () => { const raw = store.getSetting(siteTrafficDaysKey, {}); return isObject(raw) ? raw : {}; };

  function setSettings(patch, updatedBy = null) {
    const next = normalizeSiteTrafficSettings({ ...settings(), ...(isObject(patch) ? patch : {}) });
    store.setSetting(siteTrafficSettingKey, next, { updatedBy });
    return next;
  }

  function dueAt() {
    return retryDueAt(latest(), settings().everyHours) ?? now().getTime();
  }

  async function runOnce(by) {
    const startedAt = now().toISOString();
    const kept = keptDays();
    let answer;
    try {
      if (!helper) throw new Error("BoxPilot's helper is not running");
      const { ownAddresses } = settings();
      answer = await helper.request("traffic.collect", { backfillDays: Object.keys(kept).length ? laterBackfill : firstBackfill, ...(ownAddresses.length ? { ownAddresses } : {}) }, { timeoutMs: runTimeoutMs });
      if (!isObject(answer) || !Array.isArray(answer.zones)) throw new Error("the traffic read gave no answer");
    } catch (error) {
      answer = { startedAt, finishedAt: now().toISOString(), zones: [], error: String(error?.message ?? error).slice(0, 300), needsPermission: null };
    }
    const read = answer.zones.filter((zone) => isObject(zone) && typeof zone.id === "string" && typeof zone.name === "string");
    const days = { ...kept };
    for (const zone of read) if (Array.isArray(zone.days) && !zone.error) days[zone.id] = withQuietDays(mergeDays(kept[zone.id], zone.days), startedAt.slice(0, 10), answer.backfillDays);
    store.setSetting(siteTrafficDaysKey, days, { updatedBy: by });
    const before = latest();
    const readSomething = read.some((zone) => !zone.error);
    // A run that read nothing keeps the last good detail, with this attempt's error beside it.
    const detail = readSomething || !before
      ? { startedAt: answer.startedAt ?? startedAt, finishedAt: answer.finishedAt ?? now().toISOString(), by, error: answer.error ?? null, needsPermission: answer.needsPermission ?? null, zones: read.map(({ days: _days, ...zone }) => zone) }
      : { ...before, lastAttempt: { startedAt, by, failures: (before.lastAttempt?.failures ?? 0) + 1, error: answer.error ?? null, needsPermission: answer.needsPermission ?? null } };
    store.setSetting(siteTrafficLatestKey, detail, { updatedBy: by });
    return { startedAt, error: answer.error ?? null, zones: read.length };
  }

  function run(by = "schedule") {
    if (inflight) return inflight;
    runningSince = now().toISOString();
    inflight = runOnce(by).finally(() => { inflight = null; runningSince = null; });
    return inflight;
  }

  function runNow(by) {
    if (inflight) return { started: false, running: true, reason: "Traffic is already being read." };
    const last = Date.parse(latest()?.finishedAt ?? "");
    if (Number.isFinite(last) && now().getTime() - last < runNowMinMs) return { started: false, running: false, reason: "Traffic was read less than a minute ago." };
    run(by).catch(warnOnce);
    return { started: true, running: true };
  }

  function status() {
    const detail = latest();
    const kept = keptDays();
    const today = now().toISOString().slice(0, 10);
    const sites = (Array.isArray(detail?.zones) ? detail.zones : []).map((zone) => {
      const figures = siteFigures(Array.isArray(kept[zone.id]) ? kept[zone.id].filter(validRow) : [], today);
      return {
        id: zone.id,
        name: zone.name,
        hosting: isObject(zone.hosting) ? zone.hosting : null,
        error: zone.error ?? null,
        lastDay: lastDayOf(zone.hours, now().getTime() - (settings().everyHours + 2) * 3600_000),
        own: ownShareOf(zone.own),
        ...figures,
        countries: Array.isArray(zone.countries) ? zone.countries : [],
        statuses: Array.isArray(zone.statuses) ? zone.statuses : [],
        browsers: Array.isArray(zone.browsers) ? zone.browsers : [],
        paths: Array.isArray(zone.paths) ? zone.paths : null,
      };
    }).map((site) => ({ ...site, hasWebsite: site.hosting?.kind !== "none" || site.last30.requests > 0 }))
      .sort((a, b) => (b.last30.visitorsPerDay - a.last30.visitorsPerDay) || (b.last30.requests - a.last30.requests) || a.name.localeCompare(b.name));
    const shown = sites.filter((site) => site.hasWebsite);
    const add = (pick) => shown.reduce((total, site) => total + number(pick(site)), 0);
    return {
      settings: settings(),
      intervalChoices,
      running: Boolean(inflight),
      runningSince,
      nextAt: settings().enabled ? new Date(dueAt()).toISOString() : null,
      lastRun: detail ? { startedAt: detail.startedAt ?? null, finishedAt: detail.finishedAt ?? null, by: detail.by ?? null, error: detail.error ?? null, needsPermission: detail.needsPermission ?? null, lastAttempt: detail.lastAttempt ?? null } : null,
      permission: analyticsPermission,
      tokenPage,
      today,
      totals: {
        sites: shown.length,
        lastDay: { requests: add((site) => site.lastDay.requests), bytes: add((site) => site.lastDay.bytes), pageViews: add((site) => site.lastDay.pageViews) },
        own: shown.some((site) => site.own) ? { requests: add((site) => site.own?.requests), bytes: add((site) => site.own?.bytes) } : null,
        last30: { requests: add((site) => site.last30.requests), bytes: add((site) => site.last30.bytes), pageViews: add((site) => site.last30.pageViews), visitorsPerDay: add((site) => site.last30.visitorsPerDay), threats: add((site) => site.last30.threats) },
        busier: shown.filter((site) => site.trend === "busier").map((site) => site.name),
      },
      sites,
    };
  }

  /** The domains Cloudflare serves no website for, by the last read; for Updates, which lists the websites. */
  const withoutWebsite = () => status().sites.filter((site) => !site.hasWebsite && !site.error).map((site) => site.name).sort();

  function warnOnce(error) {
    const message = String(error?.message ?? error).slice(0, 300);
    if (warned.has(message) || warned.size >= warningLimit) return;
    warned.add(message);
    try { warn(`Site traffic: the read did not finish: ${message}`); } catch { /* nothing to do */ }
  }

  async function tick() {
    if (inflight || !settings().enabled) return null;
    if (now().getTime() < dueAt()) return null;
    return run("schedule").catch((error) => { warnOnce(error); return null; });
  }

  function start() {
    const first = delay(() => { tick().catch(warnOnce); }, initialDelayMs);
    first?.unref?.();
    const timer = schedule(() => { tick().catch(warnOnce); }, tickMs);
    timer?.unref?.();
    return () => { cancel(first); unschedule(timer); };
  }

  return { withoutWebsite, settings, setSettings, status, run, runNow, tick, start };
}
