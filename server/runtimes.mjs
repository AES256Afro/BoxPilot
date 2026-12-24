/**
 * The Runtimes page's rows: what the helper read on this server (runtimes-inspect.mjs) beside the
 * newest releases (runtime-releases.mjs), each with a state from update-state.mjs and the one
 * operation that would move it. Also the notice that a switch of BoxPilot's own Node did not hold.
 */
import { compareNodeVersions, parseNodeVersion } from "./node-runtime.mjs";
import { logged } from "./logged-loop.mjs";
import { releaseSources } from "./runtime-releases.mjs";
import { describeTools, toolNames } from "./tools.mjs";
import { judgeUbuntu, judgeVersion, supportOf } from "./update-state.mjs";

const toldSetting = "nodeSwitchTold";
/** A tool with no answer yet is asked about again this much later at the earliest. */
const askAgainMs = 5 * 60_000;
/** A switch takes a couple of minutes: one still under way after this was cut off by something. */
const switchCutOffMs = 45 * 60_000;
/** The job stages it a moment before it asks for the restart. */
const stagedLostMs = 5 * 60_000;

const sourceOf = (releases, id) => ({ readAt: releases?.[id]?.readAt ?? null, error: releases?.[id] ? releases[id].error ?? null : null });
const lineIn = (releases, id, line) => releases?.[id]?.value?.lines?.find?.((entry) => String(entry.line) === String(line)) ?? null;

/** Whether a release after `installed`, up to `newest`, fixed a security hole. */
export function securityBetween(security, installed, newest) {
  return (security ?? []).some((version) => compareNodeVersions(version, installed) === 1 && compareNodeVersions(version, newest) !== 1);
}

function nodeRow({ version, line, npm, globals, folder, role, managed, problem }, releases, now) {
  const known = lineIn(releases, "node", line);
  const support = supportOf(lineIn(releases, "nodeSupport", line)?.supportedUntil, now);
  const judged = judgeVersion({ installed: version, newest: known?.newest ?? null, compare: compareNodeVersions, source: sourceOf(releases, "node"), now, sourceName: releaseSources.node.name });
  const behind = judged.state === "behind";
  const held = behind && role === "boxpilot" && !managed;
  return {
    id: role === "boxpilot" ? "node" : `node${line}`, kind: "node", role, line, name: `Node.js ${line ?? ""}`.trim(),
    installed: version, source: role === "boxpilot" && !managed ? "installed by hand" : "nodejs.org", folder, npm, globals,
    newest: known?.newest ?? null, newestDate: known?.date ?? null, newestNpm: known?.npm ?? null, support,
    state: held ? "held" : judged.state, reason: held ? `${problem}, so BoxPilot does not move it` : judged.reason, security: behind && securityBetween(known?.security, version, known?.newest),
    action: behind && !held ? { operationId: role === "boxpilot" ? "runtime.node.update" : "runtime.node.install", parameters: { version: known.newest } } : null,
    remove: role === "beside" ? { operationId: "runtime.node.remove", parameters: { line } } : null,
  };
}

/** PHP for the command line, with the modules Composer and most projects ask for. */
const phpPackages = Object.freeze(["php-cli", "php-curl", "php-mbstring", "php-xml", "php-zip", "unzip"]);

/** Lines still supported for the long term that are not on the server: what could be installed beside. */
function nodeOffers(report, releases, now) {
  const here = new Set([report.node.boxpilot.line, ...report.node.beside.map((entry) => entry.line)]);
  return (releases?.node?.value?.lines ?? []).filter((entry) => entry.lts && !here.has(entry.line)).flatMap((entry) => {
    const support = supportOf(lineIn(releases, "nodeSupport", entry.line)?.supportedUntil, now);
    // One whose end of support is not known is not offered: it may have ended years ago.
    if (!support || support.state === "ended") return [];
    return [{ id: `node${entry.line}`, kind: "node", role: "offer", line: entry.line, name: `Node.js ${entry.line}`, newest: entry.newest, newestDate: entry.date, support, action: { operationId: "runtime.node.install", parameters: { version: entry.newest } } }];
  });
}

function ubuntuRow(kind, label, entry, report, releases, now) {
  const upstream = lineIn(releases, kind, entry.line);
  const { state, reason } = judgeUbuntu({ waiting: entry.updates.length > 0, listsReadAt: report.listsReadAt, problem: report.problems[0]?.message ?? null, now });
  return {
    id: `${kind}${entry.line}`, kind, role: "ubuntu", line: entry.line, name: `${label} ${entry.line}`, inUse: entry.inUse, installed: entry.version, upstream: entry.upstream,
    source: "Ubuntu package", newest: entry.candidate, upstreamNewest: upstream?.newest ?? null, support: supportOf(upstream?.supportedUntil, now), state, reason, security: entry.security,
    action: entry.updates.length ? { operationId: "apt.upgrade", parameters: { packages: entry.updates } } : null,
  };
}

/**
 * How the last switch stands. Its record says what it did; two endings leave none, because nothing
 * was left to write one: a staged switch the helper no longer waits to make (it restarted meanwhile,
 * or the server was never idle), and one that stopped halfway.
 */
function switchState(last, now) {
  const age = now.getTime() - Date.parse(last.at ?? last.stagedAt ?? "");
  if (last.state === "staged" && !last.waiting && age > stagedLostMs) return "lost";
  if (last.state === "switching" && age > switchCutOffMs) return "cut-off";
  return last.state;
}

/**
 * Everything the page shows, from one read of the server and the kept releases. Pure.
 * @param {{ report: any, releases: any, tools?: any, toolReleases?: any, people?: boolean, now: Date }} parts
 */
export function describeRuntimes({ report, releases, tools = null, toolReleases = {}, people = true, now }) {
  const own = report.node.boxpilot;
  const rows = [nodeRow({ ...own, role: "boxpilot" }, releases, now), ...report.node.beside.map((entry) => nodeRow({ ...entry, role: "beside", managed: true, problem: null }, releases, now))];
  for (const entry of report.php.lines) rows.push(ubuntuRow("php", "PHP", entry, report, releases, now));
  for (const entry of report.python.lines) rows.push(ubuntuRow("python", "Python", entry, report, releases, now));
  const offers = nodeOffers(report, releases, now);
  // "Not installed" only when dpkg answered: a list that could not be read is a problem, said above.
  if (!report.php.lines.length && report.php.offered && !report.problems.some((problem) => problem.source === "dpkg")) {
    offers.push({ id: "php", kind: "php", role: "offer", line: report.php.offered, name: `PHP ${report.php.offered}`, newest: report.php.offeredVersion, newestDate: null, support: supportOf(lineIn(releases, "php", report.php.offered)?.supportedUntil, now), action: { operationId: "apt.install", parameters: { packages: [...phpPackages] } } });
  }
  const newestLine = { node: (releases?.node?.value?.lines ?? []).find((entry) => entry.lts)?.newest ?? null, php: releases?.php?.value?.lines?.[0]?.newest ?? null, python: releases?.python?.value?.lines?.[0]?.newest ?? null };
  const last = report.node.switch;
  return {
    rows, offers, newestLine, ubuntuNode: report.ubuntuNode, kept: report.node.kept, problems: report.problems,
    switch: last ? { state: switchState(last, now), waiting: last.waiting === true, from: last.from?.version ?? null, to: last.to?.version ?? null, at: last.at ?? last.stagedAt ?? null, reason: last.reason ?? null, after: last.after ?? null } : null,
    sources: Object.entries(releaseSources).map(([id, { name, about, page }]) => ({ id, name, about, page, ...sourceOf(releases, id), failedAt: releases?.[id]?.error ? releases[id].failedAt ?? null : null })),
    counts: Object.fromEntries(["current", "behind", "held", "unknown"].map((state) => [state, rows.filter((row) => row.state === state).length])),
    tools: describeTools({ report, tools, releases: toolReleases, now, people }),
    generatedAt: now.toISOString(),
  };
}

/**
 * @param {{ helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> }, releases: ReturnType<typeof import("./runtime-releases.mjs").createRuntimeReleases>, store: any, alerts?: any, lists?: ReturnType<typeof import("./apt-lists.mjs").createAptLists> | null, toolReleases?: ReturnType<typeof import("./tool-releases.mjs").createToolReleases> | null, now?: () => Date }} dependencies
 */
export function createRuntimesService({ helper, releases, store, alerts = null, lists = null, toolReleases = null, now = () => new Date() }) {
  let toolsAskedAt = 0;
  const read = async () => {
    const report = await helper.request("runtimes.inspect", {}, { timeoutMs: 2 * 60_000 });
    return lists ? lists.dated(report) : report;
  };

  const readTools = () => helper.request("runtimes.tools.inspect", {}, { timeoutMs: 60_000 }).catch((error) => ({ error: String(error?.message ?? error).slice(0, 300) }));

  /** The newest release of each tool: asked for now, or as last read. A tool nobody has asked about yet is asked about behind the answer. */
  async function newestTools(report, tools, refresh) {
    if (!toolReleases) return {};
    const known = toolReleases.current();
    // Homes that could not be read this time keep what was known of their tools.
    const names = [...toolNames({ report, tools }), ...(tools.error ? Object.keys(known).filter((id) => id.startsWith("pypi:")) : [])];
    if (refresh) { toolsAskedAt = now().getTime(); return toolReleases.refresh(names); }
    if (names.some((id) => !known[id]) && now().getTime() - toolsAskedAt > askAgainMs) {
      toolsAskedAt = now().getTime();
      toolReleases.refresh(names).catch(logged("tool releases"));
    }
    return known;
  }

  /** The server's read and the kept releases, for this page and for the overview of everything. @param {{ refresh?: boolean }} [options] */
  async function look({ refresh = false } = {}) {
    const [report, tools, known] = await Promise.all([read(), readTools(), refresh ? releases.refresh() : releases.current()]);
    return { report, tools, releases: known, toolReleases: await newestTools(report, tools, refresh) };
  }

  /** @param {{ refresh?: boolean, people?: boolean }} [options] */
  async function inspect({ refresh = false, people = true } = {}) {
    return describeRuntimes({ ...(await look({ refresh })), people, now: now() });
  }

  async function refreshTools() {
    const [report, tools] = await Promise.all([read(), readTools()]);
    await newestTools(report, tools, true);
  }

  /**
   * The switch happens after its job has finished, while BoxPilot restarts, so the job cannot say how
   * it ended. One that did not hold is told once, by the time it was recorded.
   */
  async function tellSwitch() {
    const last = (await read()).node.switch;
    const from = last?.from?.version; const to = last?.to?.version;
    const state = last ? switchState(last, now()) : null;
    const at = last?.at ?? last?.stagedAt ?? null;
    if (!at || !parseNodeVersion(from) || !parseNodeVersion(to) || !["rolled-back", "failed", "postponed", "lost", "cut-off"].includes(state)) return { told: false };
    if (store.getSetting(toldSetting, null) === at) return { told: false };
    const why = String(last.reason ?? "no reason was recorded").slice(0, 300);
    const words = state === "cut-off"
      ? { title: "BoxPilot's Node.js update was cut off", message: `The switch from Node.js ${from} to ${to} did not finish, most likely because the server stopped meanwhile. Open Updates, Runtimes to see which one BoxPilot runs on.` }
      : state === "postponed" || state === "lost" ? { title: "BoxPilot's Node.js was not updated", message: `BoxPilot stays on Node.js ${from}: ${state === "lost" ? "the server had no quiet moment for the switch, or BoxPilot restarted first" : why}. Nothing was changed. Start the update to ${to} again under Updates, Runtimes.` }
        : state === "failed" ? { title: "BoxPilot is not well after a Node.js update", message: `BoxPilot was put back on Node.js ${from}, because on ${to} ${why}. It is still not well: ${String(last.after ?? "no details").slice(0, 300)}.` }
          : { title: "BoxPilot's Node.js update was put back", message: `BoxPilot is back on Node.js ${from}, because on ${to} ${why}.` };
    await alerts?.tell?.({ key: "runtime.node.switch", priority: state === "failed" ? "high" : "default", ...words });
    store.setSetting(toldSetting, at, { updatedBy: null });
    return { told: true };
  }

  /** @param {{ intervalMs?: number, firstAfterMs?: number, toolsEveryMs?: number }} [options] */
  function start({ intervalMs = 15 * 60_000, firstAfterMs = 90_000, toolsEveryMs = 60 * 60_000 } = {}) {
    const stopReleases = releases.start();
    const round = () => tellSwitch().catch(logged("Node.js switch"));
    const first = setTimeout(round, firstAfterMs);
    const timer = setInterval(round, intervalMs);
    const toolRound = () => { if (toolReleases) refreshTools().catch(logged("tool releases")); };
    const firstTools = setTimeout(toolRound, firstAfterMs + 30_000);
    const toolTimer = setInterval(toolRound, toolsEveryMs);
    for (const waiting of [first, timer, firstTools, toolTimer]) waiting.unref?.();
    return () => { stopReleases(); for (const waiting of [first, firstTools]) clearTimeout(waiting); for (const waiting of [timer, toolTimer]) clearInterval(waiting); };
  }

  return { inspect, look, tellSwitch, start };
}
