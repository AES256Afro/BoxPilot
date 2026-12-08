/**
 * What the seven reads behind the M69 templates say: the setup list, what changed, the VMs, DNS, an
 * app's disk, what runs in Docker outside BoxPilot, and the file shares; and M58's two, how the
 * backups grow and what is open to whom. Each states its facts
 * outright, a summary line first, as tool-text.mjs does for the older reads, so a 4B model has
 * nothing to fill in; and each takes what its read returned, checked field by field, since a
 * helper's answer is a remote reply.
 */
import { growthByApp } from "../app-data-growth.mjs";
import { projectDaysToFull } from "../disk-forecast.mjs";
import { platformCard } from "./platform.mjs";
import { sizeWords } from "./tool-text.mjs";

const plural = (count, word, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;
const list = (value) => (Array.isArray(value) ? value : []);
const text = (value, max = 160) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const day = (value) => { const at = Date.parse(value); return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : null; };
const minute = (value) => { const at = Date.parse(value); return Number.isFinite(at) ? `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` : null; };
const pageOf = (view) => platformCard.pages.find((page) => page.id === view)?.menu ?? null;

/**
 * setup.status: the Overview's list in the order a new owner takes it, Docker first since every app
 * needs it, then the essential steps, then the optional ones; the first not done named as next.
 *
 * @param {any} checklist what buildChecklist returned
 * @param {{ docker?: any }} [facts] the inventory's Docker read
 */
export function describeSetup(checklist, { docker = null } = {}) {
  if (!checklist) return "The setup list could not be read.";
  const items = list(checklist.items);
  const dockerStep = docker === null || docker === undefined
    ? { title: "Install Docker", known: false, done: false, detail: "Whether Docker is installed could not be read.", view: "system" }
    : { title: "Install Docker", known: true, done: docker.available === true, view: "system",
      detail: docker.available === true ? `Docker is installed: ${plural(list(docker.containers).length, "container")}.` : "Every app runs in Docker: install it first (System page, Docker)." };
  const essential = [dockerStep, ...items.filter((item) => !item.optional)];
  const optional = items.filter((item) => item.optional);
  const done = essential.filter((item) => item.known !== false && item.done).length;
  const next = essential.find((item) => item.known !== false && !item.done);
  const unknown = essential.filter((item) => item.known === false).length;
  const line = (item, index) => {
    const page = pageOf(item.view);
    const state = item.known === false ? "not known" : item.done ? "done" : "not done";
    return `${index === null ? "-" : `${index + 1}.`} ${text(item.title, 80)}: ${state}. ${text(item.detail, 300)}${!item.done && page ? ` (${page} page)` : ""}`;
  };
  const lines = [`Setup: ${done} of ${essential.length} essential steps done${unknown ? `, ${unknown} not known` : ""}.${next ? ` Next: ${text(next.title, 80)}.` : done === essential.length ? " Every essential step is done." : ""}`];
  essential.forEach((item, index) => lines.push(line(item, index)));
  if (optional.length) {
    lines.push("Optional:");
    for (const item of optional) lines.push(line(item, null));
  }
  return lines.join("\n");
}

/** Audit types that say nothing changed on the server: sign-ins, notices, the agents' own runs, jobs queued (their end is counted). */
const quietPrefixes = ["session.", "notifications.", "agents.", "test.", "health.alert."];
const quietTypes = new Set(["job.created", "plan.created", "schedule.run", "schedule.skipped", "flow.skipped", "stored-secrets.masked"]);
const changeLimit = 30;

/**
 * changes.since: the audit trail since `since`, newest first, as changes a person reads: an
 * operation by its title, anything else by its event's own words and the name it carries.
 *
 * @param {any[]} events newest first, as state.listAudit returns them
 * @param {{ since: Date, sinceWords: string, titleOf: (operationId: string) => string | null, everyone: boolean, full: boolean }} options
 *   `full`: the trail returned as many as it holds per read, so older ones may be cut.
 */
export function describeChanges(events, { since, sinceWords, titleOf, everyone, full }) {
  const within = list(events).filter((event) => Date.parse(event?.createdAt) >= since.getTime());
  const changes = within.filter((event) => typeof event?.type === "string" && !quietTypes.has(event.type) && !quietPrefixes.some((prefix) => event.type.startsWith(prefix)));
  const whose = everyone ? "every account's" : "your own";
  if (!changes.length) return `Nothing changed in the last ${sinceWords} (since ${minute(since.toISOString())}), in ${whose} changes on BoxPilot's audit trail.`;
  const named = (details) => ["name", "title", "appId", "app", "domain", "share", "hostname"].map((key) => details?.[key]).find((value) => typeof value === "string" && value.trim());
  const words = (event) => {
    const details = event.details && typeof event.details === "object" ? event.details : {};
    if (event.type === "job.completed" || event.type === "job.failed") {
      const operation = typeof details.type === "string" ? details.type : "";
      return `${event.type === "job.failed" ? "Failed" : "Done"}: ${text(titleOf(operation) ?? operation, 80) || "a job"}${operation ? ` (${text(operation, 60)})` : ""}`;
    }
    const what = text(event.type, 80).replace(/[._-]+/g, " ");
    const name = named(details);
    return `${what.charAt(0).toUpperCase()}${what.slice(1)}${name ? `: ${text(name, 60)}` : ""}`;
  };
  const failed = changes.filter((event) => event.type === "job.failed").length;
  const lines = [`${plural(changes.length, "change")} in the last ${sinceWords} (since ${minute(since.toISOString())}), ${whose}, from BoxPilot's audit trail${failed ? `; ${plural(failed, "job")} failed` : ""}:`];
  for (const event of changes.slice(0, changeLimit)) lines.push(`- ${minute(event.createdAt)}: ${words(event)}`);
  if (changes.length > changeLimit) lines.push(`(${changes.length - changeLimit} older not shown.)`);
  if (full) lines.push("The trail was read up to its last 200 entries, so changes before the oldest shown may be missing.");
  return lines.join("\n");
}

/**
 * vms.status: each VM, its snapshots, and its exports and encrypted backups with their drills.
 *
 * @param {{ inventory: any, exports?: any[], backups?: any[] }} reads
 */
export function describeVms({ inventory, exports = [], backups = [] }) {
  if (!inventory) return "The virtual machines could not be read.";
  if (inventory.connected === false) return `No virtual machines could be read: ${text(inventory.error, 160) || "libvirt did not answer"}. The VMs page sets libvirt up.`;
  const domains = list(inventory.domains).filter((domain) => typeof domain?.name === "string");
  if (!domains.length) return "No virtual machines on this server.";
  const running = domains.filter((domain) => domain.state === "running");
  const lines = [`${plural(domains.length, "virtual machine")}, ${running.length} running.`];
  for (const domain of domains.slice(0, 20)) {
    const name = text(domain.name, 64);
    const memory = Number.isFinite(domain.memoryKiB) && domain.memoryKiB > 0 ? `, ${sizeWords(domain.memoryKiB * 1024)} memory` : "";
    const snapshots = list(domain.snapshots);
    const newestSnapshot = [...snapshots].sort((a, b) => String(b?.createdAt ?? "").localeCompare(String(a?.createdAt ?? "")))[0];
    const snapshotWords = !Number.isInteger(domain.snapshotCount) ? "snapshots not read"
      : !domain.snapshotCount ? "no snapshots"
      : `${plural(domain.snapshotCount, "snapshot")}${newestSnapshot?.name ? ` (newest ${text(newestSnapshot.name, 40)}${day(newestSnapshot.createdAt) ? `, ${day(newestSnapshot.createdAt)}` : ""})` : ""}`;
    const ownExports = list(exports).filter((entry) => entry?.domainName === domain.name);
    const ownBackups = list(backups).filter((entry) => entry?.domainName === domain.name && entry.retained !== false);
    const newestBackup = ownBackups[0];
    const drilled = ownBackups.find((entry) => entry.restoreDrill?.passed === true || entry.protected === true);
    const backupWords = newestBackup
      ? `${plural(ownBackups.length, "encrypted backup")}, newest ${day(newestBackup.createdAt) ?? "of an unknown date"} (${sizeWords(newestBackup.sizeBytes)}); ${drilled ? `a test restore passed for the one of ${day(drilled.createdAt) ?? "an unknown date"}` : `no test restore has passed (newest backup id ${text(newestBackup.id, 40)})`}`
      : ownExports.length ? `${plural(ownExports.length, "export")}, newest ${day(ownExports[0].createdAt) ?? "of an unknown date"}, none copied to an encrypted backup` : "never exported or backed up";
    lines.push(`- ${name}: ${text(domain.state, 30) || "state unknown"}, ${plural(Number.isInteger(domain.vcpus) ? domain.vcpus : 0, "processor")}${memory}${domain.autostart ? ", starts with the server" : ""}; ${snapshotWords}; ${backupWords}.`);
  }
  if (domains.length > 20) lines.push(`(${domains.length - 20} more not shown.)`);
  return lines.join("\n");
}

/**
 * dns.status: the blocker asked the way a laptop asks it, the local names, and whether the house
 * keeps its DNS while this server is off.
 *
 * @param {{ blocker?: any, names?: any, resilience?: any }} reads each null when it could not be read
 */
export function describeDns({ blocker = null, names = null, resilience = null }) {
  const lines = [];
  if (!blocker) lines.push("Blocking: not checked (this server's network address could not be read, or the check did not answer).");
  else if (!blocker.answering) lines.push(`Blocking: nothing answered DNS at ${text(blocker.address, 45)}${blocker.reason ? ` (${text(blocker.reason, 160)})` : ""}.`);
  else {
    const resolving = blocker.resolving ? `resolves ${text(blocker.control?.domain, 60) || "a real name"}` : `could not resolve ${text(blocker.control?.domain, 60) || "a real name"}`;
    const blocking = blocker.blocking ? `blocks ${text(blocker.probe?.domain, 60) || "a listed domain"}` : `did not block ${text(blocker.probe?.domain, 60) || "a listed domain"}`;
    lines.push(`Blocking at ${text(blocker.address, 45)}: answers, ${resolving}, ${blocking}${blocker.intercepted ? "; something on the network answers in its place (the router or the ISP intercepts DNS)" : ""}.`);
  }
  if (!names) lines.push("Local names: could not be read.");
  else if (names.available === false) lines.push(`Local names: none. ${text(names.reason, 200)}`);
  else {
    const records = list(names.records);
    lines.push(`Local names (${text(names.platform?.label, 40) || "the DNS server"}${names.platform?.running === false ? ", not running" : ""}): ${records.length ? records.slice(0, 20).map((record) => `${text(record.name, 80)} → ${text(record.address, 45)}`).join(", ") : "none set"}.`);
  }
  if (!resilience) lines.push("With this server off: not known (the check could not run here).");
  else {
    lines.push(`With this server off: ${text(resilience.headline, 160)}. ${text(resilience.detail, 400)}`);
    for (const server of list(resilience.servers).slice(0, 6)) lines.push(`- ${text(server.address, 45)}${server.label ? ` (${text(server.label, 40)})` : ""}: ${text(server.verdict, 20) || "unknown"}. ${text(server.note, 200)}`);
    const rehearsal = resilience.rehearsal;
    lines.push(rehearsal ? `Last fallback rehearsal: ${day(rehearsal.at) ?? "date unknown"}, ${rehearsal.passed ? "passed" : "failed"}${resilience.rehearsalStale ? " (older than the current setup: rehearse again)" : ""}.` : "The fallback has never been rehearsed.");
    const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/;
    const lan = blocker?.address ?? resilience.lanAddress;
    if (ipv4.test(String(resilience.router ?? "")) && ipv4.test(String(lan ?? ""))) lines.push(`A rehearsal (dns.fallback.rehearse) would ask the router at ${resilience.router} with this server at ${lan}.`);
  }
  return lines.join("\n");
}

/**
 * apps.disk: one app's folders and their growth, the drive under them and how fast it fills, and
 * the app's processor use now.
 *
 * @param {{ app: string, drive?: string | null, history: any, disks: any, usage?: any, now: Date }} reads
 *   `history`: appDataUsageHistory; `disks`: diskUsageHistory; `usage`: the app's row of system.performance.inspect.
 */
export function describeAppDisk({ app, drive = null, history, disks, usage = null, now }) {
  const own = Object.fromEntries(Object.entries(history && typeof history === "object" ? history : {}).filter(([, samples]) => list(samples).at(-1)?.appId === app));
  const rows = growthByApp(own, { now, windowDays: 7, limit: 20 });
  const lines = [];
  if (!rows.length) lines.push(`${app}: BoxPilot has not measured its data folders yet (it measures them once a day; the Storage page can measure now).`);
  else {
    const total = rows.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0);
    const grew = rows.reduce((sum, row) => sum + (Number.isFinite(row.grewBytes) ? row.grewBytes : 0), 0);
    lines.push(`${app}'s data: ${sizeWords(total)} in ${plural(rows.length, "folder")}; ${grew > 0 ? `grew ${sizeWords(grew)} in the last 7 days` : grew < 0 ? `shrank ${sizeWords(-grew)} in the last 7 days` : "no change measured in the last 7 days"}.`);
    for (const row of [...rows].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, 8)) lines.push(`- ${text(row.path, 120)}: ${sizeWords(row.bytes)}${Number.isFinite(row.grewBytes) && row.grewBytes ? ` (${row.grewBytes > 0 ? "+" : "-"}${sizeWords(Math.abs(row.grewBytes))} this week)` : ""}, on ${text(row.mount, 120) || "an unknown drive"}`);
  }
  const largest = [...rows].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))[0];
  const target = drive ?? largest?.mount ?? null;
  const samples = target ? list(disks?.[target]) : [];
  const latest = samples.at(-1);
  if (!target) lines.push("The drive under it is not known yet.");
  else if (!latest) lines.push(`Drive ${target}: ${drive ? "not one BoxPilot measures (give the mount point of a mounted drive)" : "free space not measured yet"}.`);
  else {
    const days = projectDaysToFull(samples, { now });
    lines.push(`Drive ${target}: ${sizeWords(latest.availableBytes)} free${Number.isFinite(latest.totalBytes) ? ` of ${sizeWords(latest.totalBytes)}` : ""}; ${days === null ? "not filling at the recent rate" : days < 1 ? "full now, or within a day" : `full in about ${Math.round(days)} days at the recent rate`}.`);
  }
  if (usage && Number.isFinite(usage.cpuPercent)) lines.push(`Now: ${usage.running === false ? "not running" : `${usage.cpuPercent.toFixed(0)}% of a processor core, ${sizeWords(usage.memBytes ?? 0)} memory`}${usage.running !== false && usage.cpuPercent >= 150 ? " (high: a media server is likely transcoding)" : ""}.`);
  else if (usage === null) lines.push("Its processor use now could not be read.");
  return lines.join("\n");
}

/**
 * compose.projects: what runs in Docker that BoxPilot did not start, and what Docker's clean-up
 * would free.
 *
 * @param {{ projects?: any, containers?: any[] | null, docker?: any }} reads
 */
export function describeStray({ projects = null, containers = null, docker = null }) {
  const lines = [];
  const stacks = !projects || projects.available === false ? null : list(projects.projects);
  if (stacks === null) lines.push("Compose stacks from elsewhere: could not be read.");
  else lines.push(stacks.length ? `${plural(stacks.length, "compose stack")} BoxPilot did not start: ${stacks.slice(0, 15).map((stack) => `${text(stack.name, 60)} (${text(stack.status, 40) || "status unknown"}${list(stack.configFiles)[0] ? `, ${text(list(stack.configFiles)[0], 120)}` : ""})`).join("; ")}.` : "No compose stack runs that BoxPilot did not start.");
  if (containers === null) lines.push("Containers: could not be read.");
  else {
    const byHand = containers.filter((container) => !container?.app && !container?.composeProject && !String(container?.name ?? "").startsWith("bp-"));
    const stopped = containers.filter((container) => container?.state && container.state !== "running");
    lines.push(byHand.length ? `Started by hand (no app, no compose stack): ${byHand.slice(0, 15).map((container) => `${text(container.name, 60)} (${text(container.image, 80) || "image unknown"}, ${text(container.state, 30) || "state unknown"})`).join("; ")}.` : "No container was started by hand.");
    lines.push(stopped.length ? `Stopped containers, which a clean-up removes: ${stopped.slice(0, 15).map((container) => `${text(container.name, 60)}${container.app ? ` (app ${text(container.app, 40)})` : ""}`).join(", ")}.` : "No container is stopped.");
  }
  if (!docker || docker.available === false) lines.push("What a clean-up would free: could not be read.");
  else {
    const rows = list(docker.rows);
    lines.push(`What Docker's clean-up (docker.prune) would free: ${rows.map((row) => `${text(row.type, 20)} ${text(row.reclaimable, 20) || "?"}`).join(", ") || "nothing reported"}. Volumes are never pruned.`);
  }
  return lines.join("\n");
}

/** shares.status: the file server's own check, problems first, each with what to do. */
export function describeShares(result) {
  if (!result) return "File sharing could not be checked.";
  const checks = list(result.checks).filter((check) => check && typeof check.title === "string");
  if (!checks.length) return "File sharing: Samba is not set up on this server (Storage page, Shares).";
  const rank = { problem: 0, warn: 1, info: 2, ok: 3 };
  const problems = checks.filter((check) => (rank[check.state] ?? 2) < 2);
  const lines = [`File sharing${result.scope ? ` (reachable on ${text(result.scope, 30)})` : ""}: ${problems.length ? `${plural(problems.length, "problem")} found` : "every check passed"}.`];
  for (const check of [...checks].sort((a, b) => (rank[a.state] ?? 2) - (rank[b.state] ?? 2))) {
    lines.push(`- ${check.state === "ok" ? "OK" : check.state === "info" ? "Note" : "Problem"}: ${text(check.title, 120)}. ${text(check.detail, 240)}${check.hint ? ` To fix: ${text(check.hint, 240)}` : ""}`);
  }
  return lines.join("\n");
}

const weekMs = 7 * 24 * 60 * 60 * 1000;

/**
 * backups.growth (M58): each app's newest backup against its oldest in the last 30 days, and how
 * much that is a week, fastest first; the newest copies' total leads.
 *
 * @param {any[]} backups state.listBackups(), newest first
 * @param {{ now: number, allowed?: (app: string) => boolean }} options
 */
export function describeBackupGrowth(backups, { now, allowed = () => true }) {
  const byApp = new Map();
  for (const backup of list(backups)) {
    const app = text(backup?.applicationId, 64);
    const at = Date.parse(backup?.createdAt);
    const size = Number(backup?.sizeBytes);
    if (!app || !allowed(app) || !Number.isFinite(at) || !Number.isFinite(size) || size < 0) continue;
    if (!byApp.has(app)) byApp.set(app, []);
    byApp.get(app).push({ at, size });
  }
  if (!byApp.size) return "No backups to measure yet.";
  const rows = [...byApp].map(([app, copies]) => {
    copies.sort((a, b) => a.at - b.at);
    const newest = copies.at(-1);
    const window = copies.filter((copy) => copy.at >= now - 30 * 24 * 60 * 60 * 1000 && copy.at < newest.at);
    const from = window[0] ?? null;
    const perWeek = from && newest.at - from.at >= 24 * 60 * 60 * 1000 ? ((newest.size - from.size) / (newest.at - from.at)) * weekMs : null;
    return { app, newest, from, perWeek };
  }).sort((a, b) => (b.perWeek ?? -Infinity) - (a.perWeek ?? -Infinity));
  const total = rows.reduce((sum, row) => sum + row.newest.size, 0);
  const lines = [`${plural(rows.length, "app")} with backups; their newest copies take ${sizeWords(total)}.`];
  for (const row of rows.slice(0, 15)) {
    const newestWords = `${row.app}: ${sizeWords(row.newest.size)} on ${day(new Date(row.newest.at).toISOString())}`;
    if (!row.from || row.perWeek === null) { lines.push(`- ${newestWords}; no earlier copy in the last 30 days to compare.`); continue; }
    const change = row.newest.size - row.from.size;
    const percent = row.from.size > 0 ? Math.round((change / row.from.size) * 100) : null;
    const trend = change === 0 ? "unchanged" : `${change > 0 ? "+" : "-"}${sizeWords(Math.abs(change))}${percent === null ? "" : ` (${percent > 0 ? "+" : ""}${percent}%)`}`;
    lines.push(`- ${newestWords}, from ${sizeWords(row.from.size)} on ${day(new Date(row.from.at).toISOString())}: ${trend}, about ${row.perWeek >= 0 ? "+" : "-"}${sizeWords(Math.abs(row.perWeek))} a week.`);
  }
  if (rows.length > 15) lines.push(`(${rows.length - 15} more apps not shown.)`);
  return lines.join("\n");
}

const everyAddress = new Set(["0.0.0.0", "::", "[::]", "*", ""]);

/** "0.0.0.0:8080->80/tcp, :::8080->80/tcp" as the host ports published on every address. */
function openPorts(ports) {
  const found = new Set();
  for (const mapping of String(ports ?? "").split(",")) {
    const match = /^(.*):(\d+)(?:-\d+)?->[\d-]+\/(tcp|udp)$/.exec(mapping.trim());
    if (match && everyAddress.has(match[1])) found.add(`${match[2]}/${match[3]}`);
  }
  return [...found];
}

/**
 * exposure.summary (M58): what is open to whom, from the reads BoxPilot already has: the firewall,
 * each app's addresses by how far they reach, containers BoxPilot did not start that publish on
 * every address, and, for the owner, how many names the Cloudflare Tunnel puts on the internet.
 *
 * @param {{ firewall?: any, apps?: any, containers?: any[] | null, tunnel?: any, tunnelRead?: boolean }} input
 */
export function describeExposure({ firewall = null, apps = null, containers = null, tunnel = null, tunnelRead = false }) {
  const lines = [];
  const groups = { lan: [], tailnet: [], loopback: [] };
  const applications = list(apps?.applications).filter((app) => app?.installed !== false);
  for (const app of applications) {
    for (const url of list(app.urls)) {
      const port = Number.isInteger(url?.host) ? url.host : null;
      const where = ["lan", "tailnet", "loopback"].includes(url?.exposure) ? url.exposure : null;
      if (where) groups[where].push(`${text(app.name ?? app.id, 48)}${port ? ` (${port})` : ""}`);
    }
  }
  const stray = list(containers).filter((container) => !container?.app && !String(container?.name ?? "").startsWith("bp-"))
    .map((container) => ({ name: text(container.name, 64), open: openPorts(container.ports) })).filter((container) => container.open.length);
  const lan = groups.lan.length + stray.length;
  lines.push(apps ? `${plural(lan, "app or container", "apps or containers")} open to every device on your network; ${groups.tailnet.length} on your tailnet only; ${groups.loopback.length} on this server only.` : "The apps' addresses could not be read.");
  if (!firewall) lines.push("Firewall: could not be read.");
  else if (!firewall.installed) lines.push("Firewall: ufw is not installed, so nothing filters what is open.");
  else lines.push(`Firewall: ${firewall.enabled === true ? "on" : firewall.enabled === false ? "off" : "state unknown"}${firewall.defaults?.incoming ? `, incoming ${text(firewall.defaults.incoming, 16)} by default` : ""}.${firewall.dockerRules ? " Docker's published ports are reachable whatever ufw says." : ""}`);
  if (groups.lan.length) lines.push(`- On your network: ${groups.lan.slice(0, 20).join(", ")}.`);
  for (const container of stray.slice(0, 10)) lines.push(`- On your network, not started by BoxPilot: ${container.name} publishes ${container.open.slice(0, 6).join(", ")} on every address.`);
  if (groups.tailnet.length) lines.push(`- On your tailnet only: ${groups.tailnet.slice(0, 20).join(", ")}.`);
  if (groups.loopback.length) lines.push(`- On this server only: ${groups.loopback.slice(0, 20).join(", ")}.`);
  if (!tunnelRead) lines.push("Cloudflare Tunnel: only the owner's agents read it (tunnel.exposure).");
  else if (!tunnel) lines.push("Cloudflare Tunnel: could not be read.");
  else if (tunnel.installed === false || tunnel.configured === false) lines.push("Cloudflare Tunnel: not set up, so nothing is published to the internet through it.");
  else {
    const routes = list(tunnel.routes).filter((route) => typeof route?.hostname === "string");
    lines.push(routes.length ? `Cloudflare Tunnel: ${plural(routes.length, "name")} published to the internet; tunnel.exposure lists them.` : "Cloudflare Tunnel: set up, publishing no names.");
  }
  return lines.join("\n");
}

