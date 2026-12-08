/**
 * The runbook as a viewer may read it (audit 2026-12-03 A1.2): one section at a time, for the
 * Documentation Writer, whose pages everyone signed in reads.
 *
 * forAudience trims the runbook for an operator; this builds a viewer's copy from nothing, copying
 * only fields a viewer's own tools already show or that say nothing about where things are. No
 * path, address, URL, image, secret name, backup folder, archive name, destination, schedule
 * parameter or alert text is read here, so a new fact added to the runbook stays out until someone
 * adds it below on purpose. Pure: facts in, text out.
 */
import { approvalFor, clean, formatBytes, formatTime } from "./runbook.mjs";

export const viewerSectionIds = Object.freeze(["server", "apps", "storage", "network", "backups", "automation", "restore"]);

/** A tool's answer on a 16k-context model: the longest section, a house of twenty apps, fits. */
const maxChars = 3_000;

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const when = (iso) => formatTime(iso) ?? "time not recorded";
const name = (value, max = 60) => clean(value, max) || "unnamed";
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
const reachWords = Object.freeze({ loopback: "this server only", lan: "home network", tailnet: "tailnet", host: "every address (host network)" });
const destinationWords = Object.freeze({ drive: "a backup drive", ssh: "another machine over SSH", cloud: "cloud storage" });

function action(operations, id) {
  const operation = operations?.[id];
  return `${clean(operation?.title ?? id, 80)} (${approvalFor(operation)})`;
}

function appBackup(app) {
  const backups = app.backups ?? {};
  if (backups.available === false) return "backups not readable";
  if (backups.protectable === false) return "nothing to back up";
  if (!count(backups.count)) return "no backup yet";
  const drill = backups.verification ? `, last restore drill ${backups.verification.verified ? "passed" : "failed"}` : "";
  return `${plural(count(backups.count), "backup")}, newest ${when(backups.newestAt)}${drill}`;
}

function serverSection(facts) {
  const host = facts.server?.host ?? {};
  const tailnet = facts.server?.tailnet ?? {};
  return [
    `Hostname: ${host.hostname ? name(host.hostname, 63) : "not read"}.`,
    `Operating system: ${host.operatingSystem ? clean(host.operatingSystem, 80) : "not read"}.`,
    `BoxPilot: ${clean(facts.version, 30) || "version not recorded"}.`,
    `Tailscale: ${tailnet.available === false ? "not readable" : tailnet.connected ? "connected" : "not connected"}.`,
  ];
}

function appsSection(facts) {
  const apps = facts.apps ?? {};
  if (apps.available === false) return ["The installed apps could not be read."];
  const items = apps.items ?? [];
  if (!items.length) return ["No catalog app is installed."];
  const lines = [`${plural(items.length, "catalog app")} installed.`];
  for (const app of items) {
    const ports = (app.ports ?? []).filter((port) => Number.isInteger(port.host)).map((port) => `${name(port.label, 30)} ${port.host}/${port.protocol === "udp" ? "udp" : "tcp"} (${reachWords[port.reach] ?? "reach not recorded"})`);
    const reach = app.networkMode === "host" ? "host network" : app.exposure === "tailnet" ? "tailnet only" : app.exposure === "lan" ? "home network" : "reach not recorded";
    lines.push(`- ${name(app.name || app.id)}: ${reach}; ${ports.length ? `ports ${ports.join(", ")}` : "no ports"}; ${appBackup(app)}.`);
  }
  return lines;
}

function storageSection(facts) {
  const storage = facts.storage ?? {};
  if (storage.available === false) return ["The drives could not be read."];
  const lines = [];
  const drives = storage.drives ?? [];
  lines.push(drives.length ? `${plural(drives.length, "drive")} mounted through BoxPilot:` : "No drive is mounted through BoxPilot.");
  for (const drive of drives) {
    const state = drive.mounted === true ? `mounted${drive.readOnly ? " read-only" : ""}` : drive.mounted === false ? "not mounted now" : "mount state not read";
    const size = formatBytes(drive.sizeBytes);
    const free = formatBytes(drive.availableBytes);
    lines.push(`- ${name(drive.name)}: ${clean(drive.fstype, 20) || "filesystem not read"}, ${state}${size ? `, ${size}` : ""}${free ? `, ${free} free` : ""}${drive.smart?.health ? `, health ${clean(drive.smart.health, 20)}` : ""}.`);
  }
  const shares = storage.shares ?? [];
  if (shares.length) lines.push(`Network shares: ${shares.map((share) => `${name(share.name)} (${share.kind === "smb" ? "SMB" : "NFS"}, ${share.mounted ? "mounted" : "not mounted now"})`).join("; ")}.`);
  return lines;
}

function networkSection(facts) {
  const network = facts.network ?? {};
  const firewall = network.firewall ?? {};
  const tailnet = facts.server?.tailnet ?? {};
  const tunnel = network.tunnel ?? {};
  const serves = network.serves ?? {};
  const rules = Array.isArray(firewall.rules) ? firewall.rules.length : 0;
  return [
    `Firewall: ${firewall.available === false ? "not readable" : firewall.installed === false ? "ufw is not installed" : `ufw is ${firewall.enabled === true ? "on" : firewall.enabled === false ? "off" : "in an unknown state"}, ${plural(rules, "rule")}`}.`,
    `Tailscale: ${tailnet.available === false ? "not readable" : tailnet.connected ? "connected" : "not connected"}.`,
    `Apps published on the tailnet over HTTPS: ${serves.available === false ? "not readable" : count((serves.items ?? []).length)}.`,
    `Public tunnel (Cloudflare): ${tunnel.installed === true ? `installed${tunnel.running === true ? " and running" : tunnel.running === false ? ", not running" : ""}` : tunnel.installed === false ? "not installed" : "not readable"}. Which names it publishes is the owner's to read.`,
  ];
}

function backupsSection(facts) {
  const backups = facts.backups ?? {};
  const database = backups.database ?? {};
  const snapshots = backups.snapshots ?? {};
  const apps = (facts.apps?.items ?? []).filter((app) => app.backups?.protectable !== false);
  const covered = apps.filter((app) => app.backups?.available !== false && count(app.backups?.count) > 0).length;
  const copies = (backups.destinations ?? []).filter((destination) => destination.configured === true).map((destination) => destinationWords[destination.kind] ?? "another place");
  const scheduled = (facts.automation?.schedules ?? []).filter((schedule) => schedule.backup);
  return [
    `BoxPilot's database: ${count(database.count) ? `${plural(count(database.count), "backup")}, newest ${when(database.latest?.at)}, ${database.latest?.drillPassed ? "restore drill passed" : "no passing restore drill"}` : "no backup"}; encrypted copy: ${database.protected ? "yes" : "none"}.`,
    `Machine snapshots: ${snapshots.available === false ? "not readable" : count(snapshots.count) ? `${plural(count(snapshots.count), "snapshot")}, newest ${when(snapshots.latest?.at)}` : "none"}.`,
    `Apps: ${apps.length ? `${covered} of ${plural(apps.length, "app")} with data worth keeping have a backup` : "no installed app has data worth backing up"}.`,
    `Backup schedules: ${scheduled.length ? scheduled.map((schedule) => `${clean(schedule.title, 60)}, ${clean(schedule.cadence, 40)}${schedule.enabled === false ? ", paused" : ""}`).join("; ") : "none"}.`,
    `Second copy off this server's disks: ${copies.length ? `kept on ${copies.join(" and ")}; where is the owner's to read` : "none, so the backups share the server's disks"}.`,
  ];
}

function automationSection(facts) {
  const automation = facts.automation ?? {};
  if (automation.available === false) return ["The schedules could not be read."];
  const schedules = automation.schedules ?? [];
  const flows = automation.flows ?? [];
  // Title and cadence only: a schedule's subject and parameters can name a path or a host.
  return [
    `Schedules: ${schedules.length ? schedules.map((schedule) => `${clean(schedule.title, 60)}, ${clean(schedule.cadence, 40)}${schedule.enabled === false ? ", paused" : ""}`).join("; ") : "none"}.`,
    `Automations: ${flows.length ? flows.map((flow) => `${name(flow.name)} (${plural(count((flow.steps ?? []).length), "step")}${flow.enabled === false ? ", paused" : ""})`).join("; ") : "none"}.`,
  ];
}

function restoreSection(facts) {
  const operations = facts.operations ?? {};
  const backups = facts.backups ?? {};
  const database = backups.database ?? {};
  const drive = (backups.destinations ?? []).some((destination) => destination.kind === "drive" && destination.configured === true);
  const offBox = (backups.destinations ?? []).some((destination) => destination.kind !== "drive" && destination.configured === true);
  const lines = [
    "The whole server:",
    `1. Install Ubuntu Server, then BoxPilot ${clean(facts.version, 30) || "(the same release)"}. Bring up Tailscale and sign in; a fresh install asks for the owner first.`,
    `2. ${drive ? `Plug in the backup drive and mount it: ${action(operations, "storage.mount")}.` : offBox ? "Copy the backups back from the copy kept off this server; the owner knows where it is." : "No copy of the backups is kept off this server's disks: if they are lost, there is nothing to restore from."}`,
    `3. ${database.protected || count(database.count) ? "The owner restores BoxPilot's own database from a console (docs/CONTROLLER-BACKUPS.md)." : "BoxPilot's database has no backup: accounts and settings are set up again by hand."}`,
    `4. ${action(operations, "host.snapshot.discover")}, then ${action(operations, "host.snapshot.restore")}: it reinstalls the apps with their settings and restores each app's newest backup.`,
    `5. Review what it staged: ${action(operations, "host.snapshot.restores")}. Then ${action(operations, "controller.backup.create")}.`,
  ];
  const apps = facts.apps?.items ?? [];
  if (apps.length) {
    lines.push(`One app: ${action(operations, "app.backup.restore")}; one file or folder: ${action(operations, "app.backup.restore-path")}. Each app:`);
    for (const app of apps) lines.push(`- ${name(app.name || app.id)}: ${appBackup(app)}.`);
  }
  return lines;
}

const builders = { server: serverSection, apps: appsSection, storage: storageSection, network: networkSection, backups: backupsSection, automation: automationSection, restore: restoreSection };

/** One section of the runbook, as a viewer may read it, or null for an id that is not one. */
export function viewerRunbookSection(facts, sectionId) {
  const build = Object.hasOwn(builders, sectionId) ? builders[sectionId] : null;
  if (!build) return null;
  const lines = build(facts ?? {});
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) { kept.push(`(${lines.length - kept.length} more lines not shown.)`); break; }
    kept.push(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}
