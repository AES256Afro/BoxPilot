/**
 * Updates, Everything: one row for each thing on this server that can be out of date, with one of
 * four states (update-state.mjs), what it runs now, what is newest, and what happens next. It joins
 * the helper's read of the server (runtimes-inspect.mjs), the release check, the installed apps and
 * the schedules; each can fail alone, and then says so in a row of its own, so the counts above the
 * list never call an unread part up to date.
 */
import { imageParts } from "./catalog/image-reference.mjs";
import { mostUpgrades } from "./tasks/apt.mjs";
import { compareVersions } from "./release-updates.mjs";
import { describeRuntimes } from "./runtimes.mjs";
import { describeCadence } from "./scheduler.mjs";
import { describeSources } from "./source-updates.mjs";
import { judgeUbuntu, judgeVersion, staleReason } from "./update-state.mjs";
import { triesOf } from "./update-nights.mjs";
import { imageStep, readWindow, windowPlan, windowRule } from "./update-window.mjs";
import { upstreamVersion } from "./runtimes-inspect.mjs";

const byYou = { by: "you", when: null, only: null };
const byItself = (when, only = null) => ({ by: "itself", when, only });

const message = (error) => String(error?.message ?? error ?? "no reason given").replace(/\s+/g, " ").trim().slice(0, 300);

/** The tag of an image: `ghcr.io/owner/app:1.2@sha256:…` is 1.2. */
export const imageTag = (reference) => imageParts(reference).tag;

/** When a schedule of the owner's updates this app by itself: "daily at 04:00", or null. */
function appCadence(id, schedules) {
  const found = schedules.find(({ enabled, operationId, parameters }) => enabled !== false && (
    (operationId === "app.update.available" && !(parameters?.exclude ?? []).includes(id))
    || (operationId === "app.update" && parameters?.id === id)
    || (operationId === "app.update.many" && (parameters?.ids ?? []).includes(id))));
  return found ? describeCadence(found) : null;
}

function packageNext({ security, others }, { automatic, schedules }) {
  const upgrade = schedules.find(({ enabled, operationId, parameters }) => enabled !== false && operationId === "apt.upgrade" && !parameters?.packages?.length);
  if (upgrade) return byItself(describeCadence(upgrade));
  if (automatic && security) return byItself("every night", others ? "security" : null);
  return byYou;
}

/** The command-line tools, from the same rows as the Runtimes tab. */
function toolRows({ described, automatic, schedules }) {
  if (described.error) return [unread("tools", "Composer and pipx tools", `They could not be read: ${described.error}`, { view: "updates", tab: "runtimes" }), ...described.rows.map(toolRow)];
  return described.rows.map(toolRow);
  function toolRow(row) {
    return {
      id: `tool:${row.id}`, kind: "tool", name: row.name, where: row.where, installed: row.installed, newest: row.newest, state: row.state, reason: row.reason ?? row.note, security: false, step: row.step,
      next: row.state !== "behind" ? null : row.action?.operationId === "apt.upgrade" ? packageNext({ security: 0, others: 1 }, { automatic, schedules }) : byYou, open: { view: "updates", tab: "runtimes" },
    };
  }
}

/** The server's own rows, from the helper's report. */
function serverRows({ report, described, automatic, schedules, now }) {
  const problem = report.problems[0]?.message ?? null;
  const own = new Set([...(described.tools.rows.some((row) => row.kind === "composer" && row.action?.operationId === "apt.upgrade") ? ["composer"] : []), ...[...report.php.lines, ...report.python.lines, ...(report.docker ? [report.docker] : [])].flatMap((entry) => entry.updates)]);
  const waiting = report.packages.filter((item) => !own.has(item.name));
  const security = waiting.filter((item) => item.security).length;
  /** @type {any[]} */
  const rows = [{
    id: "packages", kind: "packages", name: "Ubuntu packages", installed: null, newest: null, waiting: waiting.length, names: waiting.map((item) => item.name), securityCount: security, elsewhere: report.packages.length - waiting.length,
    ...judgeUbuntu({ waiting: waiting.length > 0, listsReadAt: report.listsReadAt, problem, now }), security: security > 0,
    next: waiting.length ? packageNext({ security, others: waiting.length - security }, { automatic, schedules }) : null, open: { view: "updates", tab: "packages" },
  }];
  for (const row of described.rows) {
    const ubuntu = row.role === "ubuntu";
    rows.push({
      id: row.id, kind: row.kind, role: row.role, name: row.name, installed: row.installed, newest: row.newest, state: row.state, reason: row.reason, security: row.security,
      next: row.state !== "behind" ? null : ubuntu ? packageNext({ security: row.security ? 1 : 0, others: 0 }, { automatic, schedules }) : byYou, open: { view: "updates", tab: "runtimes" },
    });
  }
  if (report.docker) {
    const { version, candidate, updates, security: urgent } = report.docker;
    const judged = judgeUbuntu({ waiting: updates.length > 0, listsReadAt: report.listsReadAt, problem, now });
    rows.push({
      id: "docker", kind: "docker", name: "Docker Engine", names: updates, installed: upstreamVersion(version), newest: upstreamVersion(candidate) ?? null, ...judged,
      // containerd or a plugin can move while the engine stays: two equal versions would explain nothing.
      reason: updates.length && version === candidate ? `An update of ${updates.join(", ")} waits` : judged.reason, security: urgent,
      next: updates.length ? packageNext({ security: urgent ? 1 : 0, others: 0 }, { automatic, schedules }) : null, open: { view: "updates", tab: "packages" },
    });
  }
  return rows;
}

function boxpilotRow(release, now) {
  const newest = release.latest?.version ?? null;
  const judged = judgeVersion({ installed: release.current?.version ?? null, newest, compare: compareVersions, source: { readAt: release.checkedAt, error: release.error }, now, sourceName: "GitHub" });
  return {
    id: "boxpilot", kind: "boxpilot", name: "BoxPilot", installed: release.current?.version ?? null, newest, ...judged, security: false,
    next: judged.state === "behind" ? byYou : null, open: { view: "system", tab: "updates" }, notes: release.latest?.url ?? null, tag: release.latest?.tag ?? null,
  };
}

function appRow({ live, manifest, schedules }) {
  const { newerInCatalog, updateHold, skippedVersion } = live;
  if (!newerInCatalog && manifest.waiting) {
    const newest = manifest.waiting.version;
    return {
      id: `app:${live.id}`, kind: "app", app: live.id, name: manifest.name ?? live.id, installed: imageTag(live.installedImage), newest, state: "held", security: false, needs: "boxpilot",
      reason: `${newest ?? "The new version"} needs settings that come with an update of BoxPilot`, next: null, open: { view: "catalog", app: live.id }, notes: null,
    };
  }
  if (live.pastCatalog) {
    return {
      id: `app:${live.id}`, kind: "app", app: live.id, name: manifest.name ?? live.id, installed: imageTag(live.installedImage), newest: imageTag(manifest.image?.reference) ?? live.pastCatalog.version, state: "held", security: false,
      reason: `It is past ${live.pastCatalog.version}, the version BoxPilot installs now, and its data may not work with an older one. It stays as it is until BoxPilot has a newer version`,
      next: null, open: { view: "catalog", app: live.id }, notes: null,
    };
  }
  const state = !newerInCatalog ? "current" : updateHold || skippedVersion ? "held" : "behind";
  // Its database or cache moves and its own version does not: two equal versions would explain nothing.
  const parts = live.partsOnly ? (live.imageMoves ?? []).filter(({ service }) => service !== live.id) : [];
  const named = parts.map(({ service }) => service).join(" and ");
  const skippedWhat = parts.length ? `an update of its ${named}` : skippedVersion?.version ?? "this version";
  const cadence = state === "behind" ? appCadence(live.id, schedules) : null;
  return {
    id: `app:${live.id}`, kind: "app", app: live.id, name: manifest.name ?? live.id, installed: imageTag(live.installedImage), newest: imageTag(manifest.image?.reference) ?? manifest.image?.version ?? null,
    state, security: false,
    ...(parts.length ? { change: parts.map(({ service, to }) => `${service}=${to}`).join(","), parts: parts.map(({ service, from, to }) => ({ name: service, from: from ? imageTag(from) : null, to: imageTag(to) })) } : {}),
    reason: state === "current" ? null : state === "behind" ? (parts.length ? `An update of its ${named} waits` : null) : updateHold ? "You hold it at its version" : skippedVersion.why === "you chose to skip it" ? `You skipped ${skippedWhat}` : `BoxPilot skips ${skippedWhat}: ${skippedVersion.why ?? "no reason was recorded"}`,
    next: state !== "behind" ? null : cadence ? byItself(cadence) : byYou, open: { view: "catalog", app: live.id }, notes: null,
  };
}

/** Security and Ubuntu first, Docker before the apps it restarts, and BoxPilot's own Node.js last, because BoxPilot restarts for it. */
const runOrder = (row) => (row.kind === "node" && row.role === "boxpilot" ? 6 : { packages: 0, php: 1, python: 1, docker: 2, tool: 3, app: 4, node: 5 }[row.kind]);

/**
 * What "Update everything" can install, in order: every row that is behind and has an operation that
 * does not take a password. Which of them it does is what the owner ticks.
 */
function runChoices(rows) {
  return rows.filter((row) => row.state === "behind" && row.move && runOrder(row) !== undefined).sort((left, right) => runOrder(left) - runOrder(right) || left.name.localeCompare(right.name)).map((row) => ({
    // A run compares `to` before it starts one, so a helper container that moved on meanwhile has to show in it.
    id: row.id, kind: row.kind, name: row.name, where: row.where ?? null, from: row.parts ? null : row.installed ?? null, to: row.parts ? row.parts.map((part) => `${part.name} ${part.to}`).join(", ") : row.newest ?? null, count: row.waiting || null,
    // A version that does not hold twice is left to the owner by the window; Ubuntu's packages have no such version.
    keys: ["tool", "app", "node"].includes(row.kind) ? [`${row.id}@${row.change ?? row.newest}`] : [], operationId: row.move.operationId, parameters: row.move.parameters, ...(row.role === "boxpilot" ? { restarts: true } : {}),
  }));
}

/** The largest step among the images that move; null when none of their tags says. */
function biggestStep(moves) {
  const steps = moves.map(({ from, to }) => (from ? imageStep(from, to) : null));
  return ["major", "minor", "patch"].find((step) => steps.includes(step)) ?? null;
}

/**
 * What the update window does about each row that is behind, on the row itself, and what it would
 * install now as a list. A schedule or Ubuntu's own nightly run that already takes a row keeps it.
 */
function withWindow(rows, { described, server, installed, settings, tries, now }) {
  const moves = new Map(); const seen = new Map(); const fromUbuntu = new Set();
  for (const entry of described?.rows ?? []) if (entry.action) moves.set(entry.id, entry.action);
  for (const entry of described?.tools.rows ?? []) {
    if (!entry.action) continue;
    moves.set(`tool:${entry.id}`, entry.action);
    if (entry.action.operationId === "apt.upgrade") fromUbuntu.add(`tool:${entry.id}`);
    // Composer comes straight from its own site; what npm and PyPI hand out can be anybody's.
    else if (entry.kind !== "composer") seen.set(`tool:${entry.id}`, entry.seenAt ?? now.toISOString());
  }
  const apps = new Map(installed.map((entry) => [`app:${entry.live.id}`, entry]));
  for (const [id, { manifest }] of apps) moves.set(id, { operationId: "app.update", parameters: { id: id.slice(4), checkpoint: true, image: manifest.image.reference } });
  for (const row of rows) {
    if (row.state !== "behind") continue;
    if (["packages", "docker"].includes(row.kind) && row.names.length) moves.set(row.id, { operationId: "apt.upgrade", parameters: { packages: row.names.slice(0, mostUpgrades) } });
    if (row.kind === "boxpilot" && row.tag) moves.set(row.id, { operationId: "system.update", parameters: { tag: row.tag } });
    row.move = moves.get(row.id) ?? null;
    const app = apps.get(row.id);
    if (app) row.step = row.parts ? biggestStep(app.live.imageMoves) : imageStep(app.live.installedImage, app.manifest.image.reference);
    row.window = windowRule(row, { settings, tries, app: apps.get(row.id) ?? null, seenAt: seen.get(row.id) ?? null, fromUbuntu: fromUbuntu.has(row.id), now });
    if (settings.enabled && row.window.runs && row.next?.by === "you") row.next = { by: "window", when: settings.startsAt, only: row.kind === "packages" && row.waiting > row.securityCount ? "security" : null };
  }
  const docker = new Set(server.report?.docker?.updates ?? []);
  return windowPlan({ rows, packages: (server.report?.packages ?? []).filter((entry) => entry.security && !docker.has(entry.name)), moves, tries, now });
}

const unread = (id, name, reason, open) => ({ id, kind: "unread", name, installed: null, newest: null, state: "unknown", reason, security: false, next: null, open });
/** Published every day; when that stops, nobody is looking for newer apps although the read works. */
const publishedForMs = 3 * 24 * 60 * 60_000;

/**
 * A row of its own while the list of newer app versions cannot be vouched for (ADR-023): the apps are
 * then compared with this release's versions only. A server with a release key that refuses an
 * unsigned list does so by its owner's choice, so that is held back and not a failure.
 */
function pinsRow(pins, now) {
  const row = (reason) => unread("app-versions", "Newer app versions", reason, { view: "catalog" });
  if (/carries no signature/.test(pins.error ?? "")) {
    return [{ ...row("The published list is not signed, and this server takes only what your release key signed. New app versions come with BoxPilot's own updates"), state: "held", problemUrl: "https://github.com/AES256Afro/BoxPilot/blob/main/docs/GITHUB.md#signed-releases" }];
  }
  const reason = staleReason(pins, now, "The list of newer app versions")
    ?? (now.getTime() - Date.parse(pins.publishedAt ?? "") > publishedForMs ? `The list of newer app versions was last published on ${pins.publishedAt.slice(0, 10)}` : null);
  return reason ? [row(reason)] : [];
}

const order = { behind: 0, held: 1, unknown: 2, current: 3 };

/**
 * Everything the tab shows, `plan`: what the update window would install now, and `choices`: what a run can. Pure; a part that
 * could not be read comes in as `{ error }`.
 * @param {{ server: { report?: any, releases?: any, tools?: any, toolReleases?: any, error?: string }, people?: boolean, release: any, apps: { live?: any[], manifests?: any[], error?: string }, automatic: boolean | null, schedules: any[], sources?: any, pins?: any, window?: ReturnType<typeof readWindow> | null, tries?: any, now: Date }} parts
 */
export function describeOverview({ server, people = true, release, apps, automatic, schedules, sources = null, pins = null, window = null, tries = {}, now }) {
  const described = server.error ? null : describeRuntimes({ .../** @type {any} */ (server), people, now });
  const own = server.error ? [unread("server", "Ubuntu, Docker and the runtimes", `The server could not be read: ${server.error}`, { view: "updates", tab: "packages" })] : serverRows({ report: server.report, described, automatic, schedules, now });
  const manifests = new Map((apps.manifests ?? []).map((manifest) => [manifest.id, manifest]));
  const installed = (apps.live ?? []).filter((live) => live.installed && manifests.has(live.id)).map((live) => ({ live, manifest: manifests.get(live.id), schedules }));
  // An app of the owner's own is known only as they saved it: with nothing newer saved, nobody has
  // looked, so it is named apart and never counted as up to date.
  const unwatched = installed.filter(({ live, manifest }) => manifest.source === "private" && !live.newerInCatalog);
  const appRows = apps.error
    ? [unread("apps", "Apps", `The installed apps could not be read: ${apps.error}`, { view: "catalog" })]
    : [...(pins && installed.length > unwatched.length ? pinsRow(pins, now) : []), ...installed.filter((entry) => !unwatched.includes(entry)).map(appRow)];
  const boxpilot = boxpilotRow(release, now);
  const tools = described ? toolRows({ described: described.tools, automatic, schedules }) : [];
  const mine = [boxpilot, ...own, ...tools, ...appRows];
  const plan = window ? withWindow(mine, { described, server, installed, settings: window, tries, now }) : [];
  const outside = sources && describeSources(sources, now);
  const groups = [
    { id: "server", title: "This server", rows: [boxpilot, ...own] },
    ...(described && (described.tools.rows.length || described.tools.error) ? [{ id: "tools", title: "Command-line tools", rows: tools, unwatched: described.tools.unwatched }] : []),
    { id: "apps", title: "Apps", rows: appRows, unwatched: unwatched.map(({ live, manifest }) => ({ id: live.id, name: manifest.name ?? live.id })).sort((left, right) => left.name.localeCompare(right.name)) },
    ...(outside?.groups ?? []),
  ].map((group) => ({ ...group, rows: group.rows.sort((left, right) => order[left.state] - order[right.state] || Number(right.security) - Number(left.security) || (group.id !== "server" ? left.name.localeCompare(right.name) : 0)) }));
  const rows = groups.flatMap((group) => group.rows);
  return {
    groups, plan, choices: runChoices(mine),
    // The page offers the window while it is off, and says when it opens once it is on.
    window: window ? { enabled: window.enabled, startsAt: window.startsAt, endsAt: window.endsAt } : null,
    counts: { ...Object.fromEntries(Object.keys(order).map((state) => [state, rows.filter((row) => row.state === state).length])), total: rows.length, security: rows.filter((row) => row.state === "behind" && row.security).length },
    catalog: { version: release.current?.version ?? null },
    read: { lists: server.report?.listsReadAt ?? null, boxpilot: release.checkedAt ?? null, node: server.releases?.node?.readAt ?? null, tools: described?.tools.readAt ?? null, apps: pins?.readAt ?? null },
    // Only the owner is told about the repositories and websites, and which of them no token reads yet.
    ...(outside ? { connect: outside.connect, writer: outside.writer, deployer: outside.deployer, running: outside.running } : {}),
    generatedAt: now.toISOString(),
  };
}

/**
 * @param {{ helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> }, runtimes: { look: (options?: { refresh?: boolean }) => Promise<{ report: any, releases: any, tools?: any, toolReleases?: any }> }, releaseUpdates: { inspect: (options?: { refresh?: boolean }) => Promise<any> }, catalogService: { all: () => Promise<{ manifests: any[] }> }, store: any, lists?: { ask: () => Promise<any> } | null, sources?: { look: (options?: { refresh?: boolean }) => Promise<any> } | null, pins?: { ask: () => Promise<any>, last: () => any } | null, now?: () => Date }} dependencies
 */
export function createUpdatesOverview({ helper, runtimes, releaseUpdates, catalogService, store, lists = null, sources = null, pins = null, now = () => new Date() }) {
  // The last release GitHub named: a check that fails later does not make a known update unknown.
  let known = null;

  async function readRelease(refresh) {
    const release = await releaseUpdates.inspect({ refresh });
    if (release.latest) known = release.latest;
    return release.latest ? release : { ...release, latest: known };
  }

  async function readApps() {
    const [live, catalog] = await Promise.all([helper.request("app.inspect", {}, { timeoutMs: 60_000 }), catalogService.all()]);
    if (!Array.isArray(live?.applications)) throw new Error("the list of apps did not arrive");
    return { live: live.applications, manifests: catalog.manifests };
  }

  /** @param {{ refresh?: boolean, people?: boolean, owner?: boolean }} [options] */
  async function describe({ refresh = false, people = true, owner = false } = {}) {
    if (refresh) await Promise.all([lists?.ask(), pins?.ask()]);
    const failed = (error) => ({ error: message(error) });
    const [server, release, apps, automatic, outside] = await Promise.all([
      runtimes.look({ refresh }).catch(failed), readRelease(refresh), readApps().catch(failed),
      helper.request("apt.unattended.inspect", {}, { timeoutMs: 30_000 }).then((value) => value?.enabled === true, () => null),
      owner && sources ? sources.look({ refresh }) : null,
    ]);
    return describeOverview({ server, people, release, apps, automatic, schedules: store.listSchedules?.() ?? [], sources: outside, pins: pins ? pins.last() : null, window: readWindow(store), tries: triesOf(store), now: now() });
  }

  /** What the page shows; the lists of what to install stay here, for the window and the runs. @param {{ refresh?: boolean, people?: boolean, owner?: boolean }} [options] */
  async function inspect(options) {
    const { plan: _plan, choices: _choices, ...shown } = await describe(options);
    return shown;
  }

  /** What the update window would install now, in order. */
  const plan = async () => (await describe()).plan;

  /** What a run the owner starts can install now, in order. */
  const choices = async () => (await describe()).choices;

  return { inspect, plan, choices };
}
