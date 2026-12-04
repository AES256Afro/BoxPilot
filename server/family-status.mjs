/**
 * The family status page (M63, from M21.3): one page that anyone holding its link can open without
 * signing in, saying whether each app the owner chose is working and how much of the last day and
 * week it was. The people who ask "is Plex down?" are not the people who sign in to BoxPilot.
 *
 * The page says only what a person in the house already sees: an app's name and whether it works.
 * No address, port, version, id or reason goes out, so the link is safe to forward.
 *
 * The link's key lives in the page address after `#`, which a browser never sends, and reaches the
 * server in a header, so it is in no access log, proxy log or Referer. The server keeps only its
 * SHA-256, as it does a flow's webhook token: making a new link is the only way to see one again.
 *
 * Uptime is sampled here, every five minutes, into hours (as hosted-domains.mjs keeps its names):
 * nothing else on the server kept whether an app was up over time.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { containerRunning } from "./app-run-state.mjs";
import { logged } from "./logged-loop.mjs";

export const familyStatusKey = "familyStatus";
export const appUptimeKey = "appUptimeHistory";
/** The header the page sends the link's key in. */
export const statusKeyHeader = "x-boxpilot-status-key";
/** A look at the page is answered from a read this recent, so a family opening it at once asks the helper once. */
export const freshForMs = 60_000;
const titleLimit = 60;
const appLimit = 100;
const defaultTitle = "Home server";
const hourMs = 3600_000;
const weekMs = 7 * 24 * hourMs;
/** The week's hours and the one under way. */
const hourLimit = 7 * 24 + 1;
const appIdPattern = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** randomBytes(32) in base64url is 43 characters; anything far off that is not a key this made. */
const keyPattern = /^[A-Za-z0-9_-]{40,64}$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = (key) => createHash("sha256").update(key).digest("hex");

/**
 * What a person in the house would say about one app: working, having trouble (up but failing its
 * health check, or a part of it is down), not working, or turned off on purpose. Null for an app that
 * is not installed.
 * @param {any} app an entry of app.inspect's applications
 * @param {{ stoppedOnPurpose?: boolean }} [context]
 * @returns {"up" | "trouble" | "down" | "off" | null}
 */
export function stateOf(app, { stoppedOnPurpose = false } = {}) {
  if (!app?.installed) return null;
  const container = app.container ?? null;
  // Docker can call a container that keeps falling over running between its restarts.
  if (containerRunning(container) && container.status !== "restarting") {
    const partDown = Array.isArray(app.sidecars) && app.sidecars.some((sidecar) => sidecar?.running !== true);
    return container.health === "unhealthy" || partDown ? "trouble" : "up";
  }
  return stoppedOnPurpose ? "off" : "down";
}

/** The hours kept for one app, each `[hour start, checks, up]`, cleaned of anything malformed. */
function hoursOf(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => Array.isArray(entry) && entry.length === 3 && entry.every((value) => Number.isInteger(value) && value >= 0) && entry[2] <= entry[1] && entry[0] % hourMs === 0);
}

/**
 * The history with one look at every installed app added to its hour. An app turned off on purpose
 * is not counted either way, and an app no longer installed loses its history.
 * @param {any} history
 * @param {Array<{ id: string, state: string | null }>} looks
 * @param {number} at
 */
export function foldLooks(history, looks, at) {
  const kept = isObject(history) ? history : {};
  const hour = Math.floor(at / hourMs) * hourMs;
  /** @type {Record<string, number[][]>} */
  const next = {};
  for (const look of looks) {
    if (!appIdPattern.test(look.id) || look.state === null) continue;
    const hours = hoursOf(kept[look.id]).filter((entry) => entry[0] + weekMs > at);
    if (look.state !== "off") {
      const last = hours.at(-1);
      const up = look.state === "up" ? 1 : 0;
      if (last && last[0] === hour) hours[hours.length - 1] = [hour, last[1] + 1, last[2] + up];
      else hours.push([hour, 1, up]);
    }
    next[look.id] = hours.slice(-hourLimit);
  }
  return next;
}

/** The share of looks an app was working, over the last day and the last week, to a tenth of a percent; null with no looks. */
export function uptimeOf(entries, at) {
  const hours = hoursOf(entries);
  const over = (ms) => {
    const recent = hours.filter((hour) => hour[0] + hourMs > at - ms);
    const checks = recent.reduce((total, hour) => total + hour[1], 0);
    if (!checks) return null;
    return Math.round((recent.reduce((total, hour) => total + hour[2], 0) / checks) * 1000) / 10;
  };
  return { day: over(24 * hourMs), week: over(weekMs) };
}

/**
 * What a title or a choice of apps from the owner gets wrong, in words, or null.
 * @param {{ title?: unknown, apps?: unknown }} [choice]
 */
export function familyStatusProblem({ title, apps } = {}) {
  if (title !== undefined && title !== null) {
    if (typeof title !== "string") return "The title must be text.";
    if (title.trim().length > titleLimit) return `Keep the title to ${titleLimit} characters.`;
    if ([...title].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return "The title must be one line of plain text.";
  }
  if (apps !== undefined && apps !== null) {
    if (!Array.isArray(apps)) return "Choose the apps as a list, or every app.";
    if (apps.length > appLimit) return `Choose at most ${appLimit} apps.`;
    if (apps.some((id) => typeof id !== "string" || !appIdPattern.test(id))) return "One of the chosen apps is not an app id.";
  }
  return null;
}

/** The saved choice, cleaned: what a hand-edited or older row holds is read as no link rather than trusted. */
function configOf(raw) {
  const value = isObject(raw) ? raw : {};
  const hash = typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash) ? value.hash : null;
  const title = typeof value.title === "string" && value.title.trim() && !familyStatusProblem({ title: value.title }) ? value.title.trim() : defaultTitle;
  const apps = Array.isArray(value.apps) && !familyStatusProblem({ apps: value.apps }) ? [...new Set(value.apps)] : null;
  return { hash, createdAt: hash && typeof value.createdAt === "string" ? value.createdAt : null, title, apps };
}

/**
 * The page's answer: the title, when the apps were read, and each chosen app's name, state and
 * uptime, by name. Nothing else about an app is copied out.
 * @param {{ read: { at: number, applications: any[], stops: Record<string, unknown> } | null, config: { title: string, apps: string[] | null }, history: any, at: number }} input
 */
function publicView({ read, config, history, at }) {
  const kept = isObject(history) ? history : {};
  const chosen = config.apps ? new Set(config.apps) : null;
  const apps = [];
  for (const app of read?.applications ?? []) {
    if (typeof app?.id !== "string" || (chosen && !chosen.has(app.id))) continue;
    const state = stateOf(app, { stoppedOnPurpose: Boolean(read?.stops?.[app.id]) });
    if (state === null) continue;
    const name = typeof app.name === "string" && app.name.trim() ? app.name.trim().slice(0, 80) : app.id;
    apps.push({ name, state, uptime: uptimeOf(kept[app.id], at) });
  }
  apps.sort((left, right) => left.name.localeCompare(right.name));
  return { title: config.title, checkedAt: read ? new Date(read.at).toISOString() : null, read: read !== null, apps };
}

/**
 * @param {{
 *   store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any, updateSetting: (key: string, fallback: any, transform: (value: any) => { value: any, result: any }, updatedBy?: any) => any, recordAudit?: (action: string, details?: any) => any },
 *   readApps: () => Promise<{ applications?: any[] }>,
 *   now?: () => Date,
 * }} dependencies
 */
export function createFamilyStatus({ store, readApps, now = () => new Date() }) {
  /** The last read that worked, kept in memory: a failed read answers with it rather than with nothing. */
  /** @type {{ at: number, applications: any[], stops: Record<string, unknown> } | null} */
  let last = null;
  /** @type {Promise<any> | null} */
  let reading = null;

  function read() {
    if (reading) return reading;
    reading = (async () => {
      const live = await readApps();
      const stops = store.getSetting("appStops", {});
      last = { at: now().getTime(), applications: Array.isArray(live?.applications) ? live.applications : [], stops: isObject(stops) ? stops : {} };
      return last;
    })().finally(() => { reading = null; });
    return reading;
  }

  async function current() {
    if (last && now().getTime() - last.at < freshForMs) return last;
    try { return await read(); } catch { return last; }
  }

  /** One look at every installed app, added to the week's hours. */
  async function tick() {
    const taken = await read();
    const looks = taken.applications.map((app) => ({ id: String(app?.id ?? ""), state: stateOf(app, { stoppedOnPurpose: Boolean(taken.stops[app?.id]) }) }));
    store.updateSetting(appUptimeKey, {}, (history) => ({ value: foldLooks(history, looks, taken.at), result: null }));
    return { looked: looks.filter((look) => look.state !== null).length };
  }

  function start({ intervalMs = 5 * 60_000, firstAfterMs = 60_000 } = {}) {
    const safeTick = () => tick().catch(logged("family status"));
    const first = setTimeout(safeTick, firstAfterMs);
    const timer = setInterval(safeTick, intervalMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  const config = () => configOf(store.getSetting(familyStatusKey, null));

  /** Whether `key` is this link's: compared by digest, in constant time. */
  function opens(key) {
    const { hash } = config();
    if (!hash || typeof key !== "string" || !keyPattern.test(key)) return false;
    const given = Buffer.from(digest(key));
    const expected = Buffer.from(hash);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** The page for a key, or null when the key opens nothing (no link, a replaced one, a wrong one: all alike). */
  async function view(key) {
    if (!opens(key)) return null;
    return publicView({ read: await current(), config: config(), history: store.getSetting(appUptimeKey, {}), at: now().getTime() });
  }

  /** The owner's view: whether a link is on, what it shows, the apps there are to choose from, and the page as it reads now. */
  async function ownerView() {
    const saved = config();
    const taken = await current();
    const installed = (taken?.applications ?? []).filter((app) => app?.installed && typeof app.id === "string")
      .map((app) => ({ id: app.id, name: typeof app.name === "string" && app.name.trim() ? app.name.trim() : app.id }))
      .sort((left, right) => left.name.localeCompare(right.name));
    return {
      link: saved.hash ? { createdAt: saved.createdAt } : null,
      title: saved.title,
      apps: saved.apps,
      installed,
      preview: publicView({ read: taken, config: saved, history: store.getSetting(appUptimeKey, {}), at: now().getTime() }),
    };
  }

  /** Save what the page shows; the link, if there is one, stays the same. */
  function configure({ title, apps }, ownerId) {
    const problem = familyStatusProblem({ title, apps });
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    const saved = config();
    const next = { ...rowOf(saved), title: typeof title === "string" && title.trim() ? title.trim() : defaultTitle, apps: Array.isArray(apps) ? [...new Set(apps)] : null };
    store.setSetting(familyStatusKey, next, { updatedBy: ownerId });
    store.recordAudit?.("settings.family-status.changed", { actorId: ownerId, subjectId: ownerId, details: { title: next.title, apps: next.apps?.length ?? "all" } });
    return next;
  }

  /** A new link: a new key, shown this once; any link before it stops working. */
  function makeLink(ownerId) {
    const key = randomBytes(32).toString("base64url");
    const saved = config();
    store.setSetting(familyStatusKey, { ...rowOf(saved), hash: digest(key), createdAt: now().toISOString() }, { updatedBy: ownerId });
    store.recordAudit?.("settings.family-status.link-made", { actorId: ownerId, subjectId: ownerId, details: { replaced: Boolean(saved.hash) } });
    return { key };
  }

  /** Turn the link off; what it showed is kept for the next one. */
  function removeLink(ownerId) {
    const saved = config();
    if (!saved.hash) return { removed: false };
    store.setSetting(familyStatusKey, { ...rowOf(saved), hash: null, createdAt: null }, { updatedBy: ownerId });
    store.recordAudit?.("settings.family-status.link-removed", { actorId: ownerId, subjectId: ownerId });
    return { removed: true };
  }

  return { tick, start, view, ownerView, configure, makeLink, removeLink };
}

/**
 * The page's door, mounted before the session wall: a source over its limit is turned away before
 * any key is compared, and a key that opens nothing gets the same answer as a missing page.
 * @param {{ familyStatus: { view: (key: unknown) => Promise<any> }, allowed: (request: any) => Promise<boolean> }} options
 */
export function familyStatusDoor({ familyStatus, allowed }) {
  return async (request, response) => {
    response.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (!await allowed(request)) {
      response.setHeader("Retry-After", "60");
      return response.status(429).json({ error: "Too many looks from this address; wait a minute" });
    }
    const page = await familyStatus.view(request.get(statusKeyHeader));
    if (!page) return response.status(404).json({ error: "Not found" });
    return response.json(page);
  };
}

/** The row as saved. */
function rowOf(saved) {
  return { hash: saved.hash, createdAt: saved.createdAt, title: saved.title, apps: saved.apps };
}
