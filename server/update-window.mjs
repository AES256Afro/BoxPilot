/**
 * The update window: the hours in which BoxPilot installs small updates by itself, and what counts
 * as small (ADR-022). Its settings, its clock and its rules, all pure; update-nights.mjs runs it and
 * updates-overview.mjs asks the rules about each row, so the page and the night go by the same ones.
 */
import { stepBetween } from "./tool-versions.mjs";

const windowSetting = "updateWindow";
/** What may be left out: Ubuntu's security updates, Node.js, the command-line tools, the apps. */
const windowKinds = Object.freeze(["security", "tools", "apps", "node"]);
const clockPattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
const dayMinutes = 24 * 60;
/** Long enough for a backup and an update to fit, short enough to stay a night. */
const lengthMinutes = Object.freeze({ least: 60, most: 8 * 60 });
/** npm and PyPI take back a bad or stolen release within days, so one goes in by itself after this. */
export const registryWaitMs = 3 * 24 * 60 * 60_000;
/** Tried this often without holding, a version waits for a person. */
export const mostTries = 2;

const minuteOf = (text) => { const match = clockPattern.exec(text); return match ? Number(match[1]) * 60 + Number(match[2]) : null; };

/** The saved settings, with the hours that follow BoxPilot's own nightly backup until somebody says otherwise. Off until the owner turns it on: each update is approved in the name of who did. */
export function readWindow(store) {
  const saved = store.getSetting(windowSetting, null) ?? {};
  const kinds = Array.isArray(saved.kinds) ? windowKinds.filter((kind) => saved.kinds.includes(kind)) : [...windowKinds];
  return {
    enabled: saved.enabled === true && typeof saved.by === "string", startsAt: clockPattern.test(saved.startsAt) ? saved.startsAt : "04:30", endsAt: clockPattern.test(saved.endsAt) ? saved.endsAt : "06:30",
    kinds, by: typeof saved.by === "string" ? saved.by : null, since: typeof saved.since === "string" ? saved.since : null,
  };
}

/** Save a change of the settings; the problem with it in words, or null once it is saved. */
export function saveWindow(store, patch, { by, now }) {
  const before = readWindow(store);
  const next = { ...before, ...patch };
  const [start, end] = [minuteOf(next.startsAt), minuteOf(next.endsAt)];
  if (typeof next.enabled !== "boolean") return "enabled must be true or false";
  if (start === null || end === null) return "Give both times as hours and minutes, such as 04:30";
  const length = (end - start + dayMinutes) % dayMinutes;
  if (length < lengthMinutes.least || length > lengthMinutes.most) return "The window must be one to eight hours long";
  if (!Array.isArray(next.kinds) || next.kinds.some((kind) => !windowKinds.includes(kind))) return `kinds must be some of ${windowKinds.join(", ")}`;
  if (next.enabled && !next.kinds.length) return "Choose at least one kind of update, or turn the window off";
  // A window already under way when it is turned on or moved is not joined: the first one is a whole one.
  const moved = next.enabled && (!before.enabled || next.startsAt !== before.startsAt || next.endsAt !== before.endsAt);
  store.setSetting(windowSetting, { enabled: next.enabled, startsAt: next.startsAt, endsAt: next.endsAt, kinds: windowKinds.filter((kind) => next.kinds.includes(kind)), by, since: moved ? now.toISOString() : before.since }, { updatedBy: by });
  return null;
}

/** That minute of the day, `days` from `at`. Noon first: it is never inside a clock change, so the date cannot slip. */
function onDay(at, days, minutes) {
  const day = new Date(at.getTime());
  day.setHours(12, 0, 0, 0);
  day.setDate(day.getDate() + days);
  day.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return day;
}

/** The window `at` is in, or the next one, in the server's own time. */
export function windowAt({ startsAt, endsAt, since = null }, at) {
  const [start, end] = [minuteOf(startsAt), minuteOf(endsAt)];
  const from = Date.parse(since ?? "");
  for (let days = -1; ; days += 1) {
    const window = { startsAt: onDay(at, days, start), endsAt: onDay(at, end <= start ? days + 1 : days, end) };
    if (window.endsAt <= at || window.startsAt.getTime() < from) continue;
    return { ...window, key: window.startsAt.toISOString(), open: window.startsAt <= at };
  }
}

/** The repository and tag of an image: `ghcr.io/owner/app:1.2@sha256:…` is `ghcr.io/owner/app` and `1.2`. */
export function imageParts(reference) {
  const name = String(reference ?? "").replace(/@sha256:[a-f0-9]+$/, "");
  const colon = name.indexOf(":", name.lastIndexOf("/") + 1);
  return colon === -1 ? { repository: name, tag: null } : { repository: name.slice(0, colon), tag: name.slice(colon + 1) };
}

const tagPattern = /^(?:version-)?v?(\d+(?:\.\d+){1,3})(.*)$/;
/** What a packager adds for the same release: linuxserver's build, Alpine's revision, a commit. */
const buildPattern = /(?:-ls\d+|-r\d+|-[0-9a-f]{7,})+$/;

/** How big a step an image makes, read from its tags; null when they do not say, or it goes back. */
export function imageStep(from, to) {
  const [before, after] = [imageParts(from), imageParts(to)];
  const [one, two] = [before.tag, after.tag].map((tag) => tagPattern.exec(tag ?? ""));
  if (before.repository !== after.repository || !one || !two || one[2].replace(buildPattern, "") !== two[2].replace(buildPattern, "")) return null;
  return one[1].localeCompare(two[1], "en", { numeric: true }) > 0 ? null : stepBetween(one[1], two[1]);
}

const itself = (more = {}) => ({ runs: true, ...more });
const waits = (why) => ({ runs: false, why });
const bigger = { minor: "A new minor version can change how it works", major: "A new major version can break what is set up" };
const waysIn = new Set(["cloudflared", "nginx-proxy-manager", "wg-easy"]);
const triedKey = (id, version) => `${id}@${version}`;
const triedOut = (tries, id, version) => (tries?.[triedKey(id, version)]?.count ?? 0) >= mostTries;
const triedWords = "BoxPilot tried this version twice and it did not hold";

/** @param {{ live: any, manifest: any }} app */
function appRule({ live, manifest }) {
  if (manifest.category === "DNS") return waits("Devices at home look up names through it");
  if (waysIn.has(live.id)) return waits("You may be reaching this server through it");
  if (live.container?.running !== true) return waits("It is not running, and an update would start it");
  const moves = Array.isArray(live.imageMoves) ? live.imageMoves : [];
  if (!moves.length) return waits("Which of its images change could not be read");
  for (const { service, from, to } of moves) {
    const own = service === live.id;
    const step = from ? imageStep(from, to) : null;
    if (step === "patch") continue;
    if (own) return waits(step ? bigger[step] : "Its version numbers do not say how big the step is");
    return waits(from ? `Its ${service} moves too, from ${imageParts(from).tag} to ${imageParts(to).tag}` : `It brings a new part, ${service}`);
  }
  return itself();
}

/**
 * Whether the window installs what a row that is behind waits for: `{ runs: true }`, with `from`
 * when it is still too new, or `{ runs: false, why }` for the owner to start.
 * @param {any} row one of updates-overview.mjs's @param {{ settings: ReturnType<typeof readWindow>, tries?: any, app?: { live: any, manifest: any } | null, seenAt?: string | null, fromUbuntu?: boolean, now: Date }} facts
 */
export function windowRule(row, { settings, tries = {}, app = null, seenAt = null, fromUbuntu = false, now }) {
  const kind = row.kind === "tool" && !fromUbuntu ? "tools" : { app: "apps", node: "node" }[row.kind] ?? "security";
  const rule = ruleOf();
  if (!rule.runs) return rule;
  if (kind !== "security" && triedOut(tries, row.id, row.newest)) return waits(triedWords);
  return settings.kinds.includes(kind) ? rule : waits("You left this kind out of the window");

  function ruleOf() {
    if (row.kind === "boxpilot") return waits("BoxPilot's own update is yours to start");
    if (row.kind === "docker") return waits("An update of Docker restarts every app");
    if (row.kind === "app") return app ? appRule(app) : waits("The app could not be read");
    if (row.kind === "node") return itself();
    if (kind === "tools") {
      if (row.step !== "patch") return waits(bigger[row.step] ?? "Its version numbers do not say how big the step is");
      const from = seenAt ? Date.parse(seenAt) + registryWaitMs : 0;
      return from > now.getTime() ? itself({ from: new Date(from).toISOString() }) : itself();
    }
    return row.security ? itself() : waits("Ubuntu's other updates can restart what is in use");
  }
}

/** How much of the window must be left to start one, by kind: a start is never cut short, so it has to fit. */
export const roomMs = Object.freeze({ security: 45 * 60_000, tools: 15 * 60_000, apps: 30 * 60_000, node: 20 * 60_000 });

/**
 * What the window would install now, in order: security first, and BoxPilot's own Node.js last,
 * because BoxPilot restarts for it.
 * @param {{ rows: any[], packages?: Array<{ name: string, version?: string | null }>, moves: Map<string, { operationId: string, parameters: any }>, tries?: any, now: Date }} parts
 */
export function windowPlan({ rows, packages = [], moves, tries = {}, now }) {
  const items = [];
  // The task takes fifty names at a time; the rest go in the night after.
  const names = packages.filter((entry) => !triedOut(tries, `apt:${entry.name}`, entry.version ?? "")).slice(0, 50);
  if (names.length && rows.some((row) => ["packages", "php", "python"].includes(row.kind) && row.window?.runs)) {
    items.push({ id: "security", kind: "security", name: "Ubuntu's security updates", where: null, from: null, to: null, count: names.length, keys: names.map((entry) => triedKey(`apt:${entry.name}`, entry.version ?? "")), operationId: "apt.upgrade", parameters: { packages: names.map((entry) => entry.name) } });
  }
  const last = (row) => (row.kind === "tool" ? 0 : row.kind === "app" ? 1 : row.role === "boxpilot" ? 3 : 2);
  for (const row of rows.filter((entry) => ["tool", "app", "node"].includes(entry.kind) && entry.window?.runs && !(Date.parse(entry.window.from ?? "") > now.getTime())).sort((left, right) => last(left) - last(right) || left.name.localeCompare(right.name))) {
    const move = moves.get(row.id);
    if (!move) continue;
    items.push({ id: row.id, kind: row.kind === "tool" ? "tools" : row.kind === "app" ? "apps" : "node", name: row.name, where: row.where ?? null, from: row.installed ?? null, to: row.newest ?? null, keys: [triedKey(row.id, row.newest)], operationId: move.operationId, parameters: move.parameters, ...(row.role === "boxpilot" ? { restarts: true } : {}) });
  }
  return items;
}
