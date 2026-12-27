/**
 * The read-only tools, as the web process runs them for the agents runner (M37). The runner never
 * reads the server itself: it asks for a tool by name on a run it holds the lease of, and this
 * reads - as that run's person, through the same helpers and rules the pages use - and returns
 * text. The helper is reached only through registered read-only operations, and an operator read
 * (ADR-003) is never run for a run that reads as a viewer.
 *
 * Notes, plans and notifications are the service's (service.mjs); everything here only reads.
 */
import { quietPrefixes } from "../change-log.mjs";
import { alertSources, asRequest, backupSummary, maskedParameters } from "../assistant/facts.mjs";
import { createBm25, tokenize } from "../assistant/knowledge.mjs";
import { seesEveryAccount } from "../routes/access.mjs";
import { createRedactor, redactText } from "../../packages/harness/src/index.mjs";
import { searxSearch } from "./connectors.mjs";

// A query the model composed may quote a secret it was shown (M50): redacted before it is sent anywhere.
const queryRedactor = createRedactor();
import { exactTools } from "./deterministic.mjs";
import { decodeVector } from "./memory.mjs";
import { describePihole } from "./pihole.mjs";
import { platformItems, platformPlaces, platformVectors, whereAnswer } from "./platform.mjs";
import { describeTheyspy } from "./theyspy.mjs";
import { describeAppDisk, describeBackupGrowth, describeChanges, describeDns, describeExposure, describeSetup, describeShares, describeStray, describeVms } from "./house-reads.mjs";
import { learnedFor } from "./common.mjs";
import { roleAtLeast } from "./tool-catalog.mjs";
import { describeApps, describeAudit, describeCoverage, describeFirewall, describeForecast, describePlaces, describeProtection, describeReclaimable, describeRepair, describeServer, describeStorage, describeTunnel, describeUpdates, describeUsage, describeUsers, locate } from "./tool-text.mjs";

/** Whether an agent's allowlist lets it look at this app (spec.allow.apps: "*" or ids). */
export const appAllowed = (spec, appId) => !spec?.allow || spec.allow.apps === "*" || spec.allow.apps.includes(String(appId ?? "").replace(/^bp-/, ""));

/**
 * The knowledge a run may read: each source only when the agent's spec allows it and so does the
 * owner's switch for every agent (`sources`, the Knowledge tab's). The owner's documents only for
 * the owner or an operator, as the library's own page: a viewer asking the House Guide read all
 * of them (2026-10 sweep).
 *
 * @param {{ spec?: any, sources?: any, readRole?: string }} [options]
 */
export function readableSources({ spec, sources = null, readRole } = {}) {
  const own = spec?.knowledge ?? {};
  const owner = sources ?? {};
  const on = (key) => own[key] !== false && owner[key] !== false;
  return { docs: on("docs"), registry: on("registry"), catalog: on("catalog"), notes: on("notes"), documents: on("documents") && roleAtLeast(readRole, "operator") };
}

const clip = (text, max) => { const value = String(text ?? ""); return value.length > max ? `${value.slice(0, max - 1)}…` : value; };
const gigabytes = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1e9).toFixed(bytes >= 100e9 ? 0 : 1)} GB` : "unknown");

export class ToolError extends Error {
  constructor(message) { super(message); this.code = "tool_failed"; }
}

/**
 * BoxPilot's documents for the people building it rather than the owner running it: the roadmap,
 * the decision records, the architecture and page notes, hand-offs and the contributors' guide.
 */
export const internalDocuments = /^(AGENTS\.md|docs\/(ROADMAP[^/]*|DECISIONS|ARCHITECTURE|HARNESS|UI-PAGES|HANDOFF[^/]*|spikes\/[^/]+)\.md)$/i;
export const internalDocument = (chunk) => chunk?.kind === "doc" && internalDocuments.test(String(chunk.ref?.path ?? chunk.title?.split(" › ")[0] ?? ""));
/** A question about how BoxPilot itself is planned or built, which those documents do answer. */
export const aboutBuildingBoxPilot = (query) => /\b(roadmap|milestones?|M\d{2}(?:\.\d+)?|ADR-?\d+|decisions? records?|architecture|design decisions?|release plan|changelog|contribut\w*|hand-?off notes?|spike)\b/i.test(String(query ?? ""));

/** Longest a `since` may reach back: a week. */
export function sinceWithinWeek(since) {
  const minutes = sinceMinutes(since);
  return minutes >= 1 && minutes <= 7 * 1440;
}
const sinceMinutes = (since) => {
  const match = /^(\d{1,3})([mhd])$/.exec(String(since ?? ""));
  return match ? Number(match[1]) * { m: 1, h: 60, d: 1440 }[match[2]] : 0;
};
const sinceWords = (since) => {
  const match = /^(\d{1,3})([mhd])$/.exec(String(since));
  const count = Number(match?.[1] ?? 0);
  const unit = { m: "minute", h: "hour", d: "day" }[match?.[2] ?? "d"];
  return `${count === 1 ? "" : `${count} `}${unit}${count === 1 ? "" : "s"}`;
};
/** A private IPv4 address of this server, for asking its DNS the way a laptop on the LAN would. */
const lanAddressOf = (snapshot) => (Array.isArray(snapshot?.network?.addresses) ? snapshot.network.addresses : [])
  .map((entry) => String(entry?.address ?? "")).find((address) => /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(address)) ?? null;

export function createToolRunner({ state, store, registry, helper = null, inventory = null, knowledge = null, catalog = null, secretEnvNamesFor = null, now = () => new Date(), helperTimeoutMs = 30_000, webSearch = () => ({ enabled: false, endpoint: null }), fetcher = fetch, repairScan = null, appGlances = null, runbookSection = null, setupChecklist = null, dnsResilience = null, audit = null }) {
  let appsRead = null;
  /** app.inspect, shared for fifteen seconds: a run asks several tools that all start from it. */
  function readApps() {
    if (!helper) return Promise.resolve(null);
    const at = now().getTime();
    if (appsRead && at - appsRead.at < 15_000) return appsRead.promise;
    const promise = helper.request("app.inspect", {}, { timeoutMs: helperTimeoutMs });
    appsRead = { at, promise };
    promise.catch(() => { if (appsRead?.promise === promise) appsRead = null; });
    return promise;
  }

  /** A registered read, refused for a role it is not open to - the same check the operations route makes. */
  async function read(operationId, parameters, { readRole }) {
    const operation = registry.get(operationId);
    if (!operation?.readOnly) throw new ToolError(`${operationId} is not a read`);
    if (operation.elevatedOnly) throw new ToolError(`${operation.title} reveals secrets, so no agent reads it`);
    if (operation.minimumRole === "operator" && !["owner", "operator"].includes(readRole)) throw new ToolError(`${operation.title} needs an operator`);
    if (operation.minimumRole === "owner" && readRole !== "owner") throw new ToolError(`${operation.title} is the owner's to read`);
    const problem = registry.validate(operationId, parameters);
    if (problem) throw new ToolError(problem);
    if (!helper) throw new ToolError("BoxPilot's admin service is not available");
    return helper.request(operationId, parameters, { timeoutMs: Math.min(operation.timeoutMs ?? helperTimeoutMs, helperTimeoutMs) });
  }

  const tools = {
    async "server.facts"() {
      const snapshot = await inventory?.inspect();
      if (!snapshot) throw new ToolError("The server's facts could not be read");
      return describeServer(snapshot);
    },

    async "apps.list"({ about = false } = {}, context) {
      // Each app's one line from its catalog manifest (audit 2026-12-03 B2.3): "what is it for" was a
      // docs.search per app, 430 to 850 tokens each, with operations ahead of the app's own line.
      const [apps, snapshot, manifests] = await Promise.all([readApps().catch(() => null), inventory?.inspect().catch(() => null), about && catalog ? catalog.all().then((read) => read.manifests).catch(() => []) : []]);
      const applications = Array.isArray(apps?.applications) ? apps.applications.filter((app) => appAllowed(context?.spec, app?.id)) : null;
      const others = (snapshot?.docker?.containers ?? []).filter((container) => !container.app && !String(container.name ?? "").startsWith("bp-"));
      // The apps the owner stopped from BoxPilot (M44): stopped on purpose, not a fault to report.
      let stops = {};
      try { stops = state.getSetting?.("appStops", {}) ?? {}; } catch { stops = {}; }
      const descriptions = Object.fromEntries((manifests ?? []).filter((manifest) => typeof manifest?.description === "string").map((manifest) => [manifest.id, manifest.description]));
      return describeApps(applications, others, { stops, descriptions });
    },

    async "runbook.section"({ section }) {
      if (!runbookSection) throw new ToolError("The runbook is not available");
      const text = await runbookSection(section);
      if (text === null) throw new ToolError(`There is no runbook section "${section}"`);
      return text;
    },

    "storage.forecast"(_input, context) {
      const setting = (name) => { try { return state.getSetting?.(name, {}) ?? {}; } catch { return {}; } };
      return describeForecast({ disks: setting("diskUsageHistory"), apps: setting("appDataUsageHistory"), now: now(), appSizes: roleAtLeast(context?.readRole, "operator") });
    },

    async "services.status"({ unit = null }, context) {
      const listed = await read("service.list", {}, context);
      const units = Array.isArray(listed?.units) ? listed.units : [];
      if (unit) {
        const found = units.find((entry) => entry.unit === unit);
        return found ? `${found.unit}: ${found.active} (${found.sub}), ${found.enabled}${found.description ? ` - ${found.description}` : ""}.` : `${unit} is not a service on this server.`;
      }
      const failed = units.filter((entry) => entry.active === "failed");
      return [
        `${listed?.counts?.total ?? units.length} units, ${listed?.counts?.active ?? "?"} active, ${failed.length} failed.`,
        failed.length ? `Failed: ${failed.slice(0, 15).map((entry) => entry.unit).join(", ")}.` : "Nothing has failed.",
      ].join("\n");
    },

    async "logs.query"({ kind, target, lines = 60, since = null, filter = null }, context) {
      if (since && !sinceWithinWeek(since)) throw new ToolError("since reaches back at most 7d");
      if (kind === "container" && !appAllowed(context.spec, target)) throw new ToolError(`This agent may not look at ${target}`);
      const result = await read("logs.read", { kind, target, lines, ...(since ? { since } : {}), ...(filter ? { filter } : {}) }, context);
      const entries = Array.isArray(result?.lines) ? result.lines.slice(-lines) : [];
      return entries.length ? `${entries.length} lines from ${kind} ${target}${since ? ` since ${since}` : ""}:\n${entries.join("\n")}` : `No lines from ${kind} ${target}${since ? ` since ${since}` : ""}.`;
    },

    async "storage.health"() {
      const snapshot = await inventory?.inspect().catch(() => null);
      if (!snapshot?.storage) return "Storage and drive health could not be read.";
      return describeStorage(snapshot);
    },

    // M47: eyes on what the agents said every night they could not see. Each is the registered
    // read the matching page makes, held to the run's role by read().
    async "firewall.status"(_input, context) { return describeFirewall(await read("firewall.inspect", {}, context)); },
    async "updates.status"(_input, context) { return describeUpdates(await read("apt.upgradable.inspect", {}, context)); },
    async "protection.status"(_input, context) { return describeProtection(await read("fail2ban.inspect", {}, context)); },
    async "users.access"(_input, context) { return describeUsers(await read("users.inspect", {}, context)); },
    async "tunnel.exposure"(_input, context) {
      const result = await read("cloudflare.tunnel.inspect", {}, context);
      // M48.3: the published names are the house's too; kept so the stand-ins hide them on every run on Claude and in every export.
      const hosts = (Array.isArray(result?.routes) ? result.routes : []).map((route) => String(route?.hostname ?? "").toLowerCase()).filter((host) => /^[a-z0-9.-]{3,253}$/.test(host) && host.includes("."));
      if (hosts.length && state.setSetting) {
        const known = state.getSetting?.("agentsKnownDomains", null);
        const merged = [...new Set([...(Array.isArray(known?.hosts) ? known.hosts : []), ...hosts])].slice(0, 200);
        if (merged.length !== (known?.hosts?.length ?? 0)) state.setSetting("agentsKnownDomains", { hosts: merged }, { updatedBy: null });
      }
      return describeTunnel(result);
    },
    // M47.6: the three the templates still said they could not see. Each the registered read the
    // Performance, Backups and Storage pages make; the clean-up's read is an operator's (ADR-003).
    // M48.3: each within the agent's app allowlist, as apps.list is; the schedules as the run's person may see them.
    async "apps.usage"(_input, context) {
      const result = await read("system.performance.inspect", {}, context);
      return describeUsage(result ? { ...result, apps: (Array.isArray(result.apps) ? result.apps : []).filter((app) => appAllowed(context.spec, app.id)) } : result);
    },
    async "backups.coverage"(_input, context) {
      const result = await read("app.backup.protection", {}, context);
      const request = asRequest({ id: context.readAs, role: context.readRole });
      const schedules = (state.listSchedules?.() ?? []).filter((schedule) => seesEveryAccount(request) || schedule.createdBy === context.readAs);
      return describeCoverage(result ? { ...result, apps: (Array.isArray(result.apps) ? result.apps : []).filter((app) => appAllowed(context.spec, app.id)) } : result, { schedules, now: now().getTime() });
    },
    async "space.reclaimable"(_input, context) {
      // Docker's figures are the second half: when they cannot be read the first half still answers.
      const [housekeeping, docker] = await Promise.all([read("housekeeping.inspect", {}, context), read("docker.disk.inspect", {}, context).catch(() => null)]);
      return describeReclaimable(housekeeping, docker);
    },
    async "repair.findings"(_input, context) {
      if (!repairScan) throw new ToolError("Repair's findings are not available here");
      // The same scan the Repair page runs, as this run's person: the operator reads only for a run
      // that may read as an operator, the jobs only those its person may see.
      const operatorReads = ["owner", "operator"].includes(context.readRole);
      const request = asRequest({ id: context.readAs, role: context.readRole });
      const visibleJobs = state.listJobs?.(200, seesEveryAccount(request) ? {} : { createdBy: context.readAs }) ?? [];
      return describeRepair(await repairScan({ operatorReads, visibleJobs }));
    },

    // M69: the reads the eight new templates stand on, each the read its page makes (house-reads.mjs).
    async "setup.status"() {
      if (!setupChecklist) throw new ToolError("The setup list is not available here");
      const [checklist, snapshot] = await Promise.all([setupChecklist(), inventory ? inventory.inspect().catch(() => null) : null]);
      return describeSetup(checklist, { docker: snapshot?.docker ?? null });
    },
    "changes.since"({ since = "1d" }, context) {
      if (!sinceWithinWeek(since)) throw new ToolError("since reaches back at most 7d");
      // The Audit page's rule: the owner reads every account's changes, anyone else their own.
      const everyone = seesEveryAccount(asRequest({ id: context.readAs, role: context.readRole }));
      const from = new Date(now().getTime() - sinceMinutes(since) * 60_000);
      const events = state.listAudit?.(200, { ...(everyone ? {} : { actorId: context.readAs }), since: from.toISOString(), except: quietPrefixes }) ?? [];
      return describeChanges(events, { since: from, sinceWords: sinceWords(since), titleOf: (id) => registry.get(id)?.title ?? null, everyone, full: events.length >= 200 && Date.parse(events.at(-1)?.createdAt) >= from.getTime() });
    },
    async "vms.status"(_input, context) {
      const domains = await read("virtualization.inventory.inspect", { scope: "domains" }, context);
      return describeVms({ inventory: domains, exports: state.listVmExports?.(100) ?? [], backups: state.listVmBackups?.(200) ?? [] });
    },
    async "dns.status"(_input, context) {
      // Pi-hole's counts behind the verdict are an operator's read (ADR-003), as on the Network page.
      const resilience = dnsResilience ? await dnsResilience.check({ counts: roleAtLeast(context.readRole, "operator") }).catch(() => null) : null;
      const snapshot = resilience?.lanAddress ? null : await inventory?.inspect().catch(() => null);
      const address = /^\d{1,3}(\.\d{1,3}){3}$/.test(String(resilience?.lanAddress ?? "")) ? resilience.lanAddress : lanAddressOf(snapshot);
      const [blocker, names] = await Promise.all([
        address ? read("dns.blocker.verify", { address }, context).catch(() => null) : null,
        read("dns.names.inspect", {}, context).catch(() => null),
      ]);
      return describeDns({ blocker, names, resilience });
    },
    async "apps.disk"({ app, drive = null }, context) {
      // Its folders' sizes are app.data.usage's, an operator's read (ADR-003), kept in a setting the helper is not asked for.
      if (!roleAtLeast(context.readRole, "operator")) throw new ToolError("An app's disk needs an operator");
      if (!appAllowed(context.spec, app)) throw new ToolError(`This agent may not look at ${app}`);
      if (drive && drive.split("/").includes("..")) throw new ToolError("drive must be a mount point, such as /mnt/media");
      const setting = (name) => { try { return state.getSetting?.(name, {}) ?? {}; } catch { return {}; } };
      const performance = await read("system.performance.inspect", {}, context).catch(() => null);
      const row = Array.isArray(performance?.apps) ? performance.apps.find((entry) => entry?.id === app) : null;
      const usage = performance ? row ?? { running: false, cpuPercent: 0 } : null;
      return describeAppDisk({ app, drive: drive ? drive.replace(/\/+$/, "") || "/" : null, history: setting("appDataUsageHistory"), disks: setting("diskUsageHistory"), usage, now: now() });
    },
    async "compose.projects"(_input, context) {
      // Each read below fails soft, so the role is held here rather than by the first one's refusal.
      if (!roleAtLeast(context.readRole, "operator")) throw new ToolError("What runs outside BoxPilot needs an operator");
      const [projects, snapshot, docker] = await Promise.all([
        read("compose.projects.inspect", {}, context).catch(() => null),
        inventory ? inventory.inspect().catch(() => null) : null,
        read("docker.disk.inspect", {}, context).catch(() => null),
      ]);
      const containers = Array.isArray(snapshot?.docker?.containers) ? snapshot.docker.containers.filter((container) => !container?.app || appAllowed(context.spec, container.app)) : null;
      return describeStray({ projects, containers, docker });
    },
    async "shares.status"(_input, context) { return describeShares(await read("samba.diagnose", {}, context)); },
    // M58: the backups' own records, as the Backups page lists them for everyone signed in.
    async "backups.growth"(_input, context) {
      return describeBackupGrowth(state.listBackups?.(200) ?? [], { now: now().getTime(), allowed: (app) => appAllowed(context.spec, app) });
    },
    async "exposure.summary"(_input, context) {
      // The tunnel's routes are the owner's read (tunnel.exposure); a count is all this gives even them.
      const owner = context.readRole === "owner";
      const [apps, snapshot, firewall, tunnel] = await Promise.all([
        readApps().catch(() => null),
        inventory ? inventory.inspect().catch(() => null) : null,
        read("firewall.inspect", {}, context).catch(() => null),
        owner ? read("cloudflare.tunnel.inspect", {}, context).catch(() => null) : null,
      ]);
      const applications = Array.isArray(apps?.applications) ? { applications: apps.applications.filter((app) => appAllowed(context.spec, app?.id)) } : null;
      return describeExposure({ firewall, apps: applications, containers: snapshot?.docker?.containers ?? null, tunnel, tunnelRead: owner });
    },

    async "docs.search"({ query, limit = 4 }, context) {
      const sources = readableSources(context);
      // M68: the pages and the release notes are BoxPilot's documents; the areas of operations are its registry.
      const kinds = [sources.docs && "doc", sources.docs && "page", sources.docs && "release", sources.registry && "operation", sources.registry && "area", sources.catalog && "app"].filter(Boolean);
      const hits = [];
      if (knowledge && kinds.length) {
        await knowledge.ensure().catch(() => null);
        // BoxPilot's own plans and records of how it is built answer questions about building BoxPilot,
        // never about this server: they come back only when that is what was asked.
        const internalToo = aboutBuildingBoxPilot(query);
        const found = knowledge.search(query, { limit: internalToo ? limit : limit + 24, kinds }).filter((hit) => internalToo || !internalDocument(hit.chunk));
        for (const hit of found.slice(0, limit)) hits.push({ score: hit.score, title: hit.chunk.title, text: hit.chunk.text });
      }
      if (sources.documents) {
        const documents = store.listDocuments({ enabled: true });
        if (documents.length) {
          const chunks = documents.map((document) => ({ title: `Owner's document: ${document.title}`, text: document.text.slice(0, 4_000), weight: 1.2 }));
          for (const [index, score] of createBm25(chunks).search(tokenize(query))) hits.push({ score, title: chunks[index].title, text: chunks[index].text });
        }
      }
      // The pages for-everyone agents keep (M115, audit A3.2): the House Guide keeps no memory, and the
      // Documentation Writer's network page was the answer it could not see. Every page here is one
      // a viewer's run wrote, so any run may read it; one kept after something that looked like an
      // instruction, or in one person's question, waits for the owner, as on the Server docs tab. The asking agent's own pages
      // already come with its request.
      if (sources.notes) {
        const pages = (store.listAgents?.() ?? []).filter((agent) => agent.spec?.memory?.forEveryone && agent.id !== context.run?.agentId).flatMap((agent) => store.listNotes(agent.id, { limit: 200 })
          .filter((note) => note.readRole === "viewer" && !note.source?.injection && learnedFor(note.source, state) === null)
          .map((note) => {
            const stale = note.freshUntil && Date.parse(note.freshUntil) < now().getTime();
            return { title: `${agent.name}'s page: ${note.title} (written ${note.updatedAt.slice(0, 10)}${stale ? ", may be out of date" : ""})`, text: `${note.title}\n${note.body}` };
          }));
        if (pages.length) for (const [index, score] of createBm25(pages).search(tokenize(query))) hits.push({ score, title: pages[index].title, text: pages[index].text });
      }
      if (!hits.length) return `Nothing in the documents matched "${clip(query, 80)}".`;
      return hits.sort((a, b) => b.score - a.score).slice(0, limit).map((hit) => `## ${hit.title}\n${clip(hit.text, 900)}`).join("\n\n");
    },

    /**
     * Where in BoxPilot (M68): the page, the feature and the matching operation, from the platform
     * card. The operation is said only where the owner lets agents read the registry, as
     * docs.search does; the pages are what everyone signed in sees in the menu.
     */
    async "help.where"({ task }, context) {
      const sources = readableSources(context);
      if (knowledge) await knowledge.ensure().catch(() => null);
      const { vector = null, embedModel = null } = context;
      let vectorOf = null;
      if (vector && embedModel && store?.vectorsFor) {
        const stored = platformVectors(store, embedModel, platformItems(), decodeVector);
        // By meaning only once every place is embedded: on the first night, the places an index run
        // had reached would rank above the rest for being in both lists.
        if (stored.size === platformPlaces.length) vectorOf = (id) => stored.get(id) ?? null;
      }
      return whereAnswer(task, { registry, knowledge, operations: sources.registry, vector, vectorOf });
    },

    async "jobs.recent"({ state: which = "failed", limit = 5 }, context) {
      const request = asRequest({ id: context.readAs, role: context.readRole });
      const scope = seesEveryAccount(request) ? {} : { createdBy: context.readAs };
      const jobs = (state.listJobs?.(50, scope) ?? []).filter((job) => which === "all" || job.state === "failed").slice(0, limit);
      if (!jobs.length) return which === "failed" ? "No failed jobs to see." : "No jobs to see.";
      const pieces = [];
      for (const job of jobs) {
        const operationId = typeof job.type === "string" && job.type.startsWith("op:") ? job.type.slice(3) : null;
        const parameters = await maskedParameters(job, { registry, secretEnvNamesFor });
        pieces.push([
          `Job ${job.id}: ${job.title ?? "untitled"}${operationId ? ` (operation ${operationId})` : ""}, ${job.state}, last changed ${job.updatedAt ?? job.createdAt ?? "at an unknown time"}.`,
          job.error ? `Error: ${clip(job.error, 500)}` : null,
          job.timeout ? "It ran out of time." : null,
          parameters && Object.keys(parameters).length ? `Parameters: ${clip(JSON.stringify(parameters), 300)}` : null,
        ].filter(Boolean).join("\n"));
      }
      return pieces.join("\n\n");
    },

    async "alerts.active"(_input, context) {
      const sources = alertSources({ caller: { id: context.readAs, role: context.readRole }, state, focusKey: null, limit: 20 });
      return sources.length ? sources.map((source) => source.text).join("\n") : "No health alerts are live, and no news is waiting.";
    },

    async "backups.status"(_input, context) {
      // The backup drive's own record of its copies; a run that reads as a viewer goes without it.
      const snapshots = await read("host.snapshot.inspect", {}, context).catch(() => null);
      return backupSummary(state, { sourceChars: 3_000, sync: snapshots?.sync ?? null }).text;
    },

    async "pihole.stats"(_input, context) {
      if (!appAllowed(context.spec, "pi-hole")) throw new ToolError("This agent may not look at Pi-hole");
      return describePihole(await read("app.pihole.inspect", {}, context));
    },

    // M51.1: BaselineWatch's latest digest, read by the web service over the app's own API (the
    // catalog app installed, running and answering). Its words are a third party's feeds: the
    // harness boxes them as untrusted like every tool's output.
    async "baselinewatch.digest"(_input, context) {
      if (!appAllowed(context.spec, "baselinewatch")) throw new ToolError("This agent may not look at BaselineWatch");
      if (!appGlances) throw new ToolError("BaselineWatch cannot be read here");
      return appGlances.digest("baselinewatch");
    },

    // M117: the audit's last run. The catalog makes it the owner's; the findings' words come
    // from Cloudflare and GitHub, so the harness boxes them as untrusted like every tool's output.
    async "audit.findings"() {
      if (!audit) throw new ToolError("The audit is not running here");
      return describeAudit(audit.findingsForAgents({ limit: 30 }));
    },

    async "theyspy.status"(_input, context) {
      if (!appAllowed(context.spec, "theyspy")) throw new ToolError("This agent may not look at TheySpy");
      return describeTheyspy(await read("app.theyspy.inspect", {}, context));
    },

    async "records.query"({ collection, contains = null, limit = 10 }, context) {
      const request = asRequest({ id: context.readAs, role: context.readRole });
      const everyone = seesEveryAccount(request);
      const wanted = contains ? contains.toLowerCase() : null;
      const keep = (line) => !wanted || line.toLowerCase().includes(wanted);
      let lines = [];
      if (collection === "jobs") {
        const jobs = state.listJobs?.(100, everyone ? {} : { createdBy: context.readAs }) ?? [];
        lines = jobs.map((job) => `${job.createdAt ?? ""} ${job.type ?? ""} "${job.title ?? ""}" ${job.state}${job.error ? `: ${clip(job.error, 160)}` : ""}`);
      } else if (collection === "schedules") {
        const schedules = (state.listSchedules?.() ?? []).filter((schedule) => everyone || schedule.createdBy === context.readAs);
        lines = schedules.map((schedule) => `${schedule.operationId} ${schedule.frequency}${schedule.hour !== null && schedule.hour !== undefined ? ` at ${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute ?? 0).padStart(2, "0")}` : ""}, ${schedule.enabled ? "on" : "off"}, next ${schedule.nextDueAt ?? "not set"}`);
      } else if (collection === "flows") {
        // Automations are shared (every role reads them); their steps are named, never their parameters.
        lines = (state.listFlows?.() ?? []).map((flow) => `"${flow.name}": ${(flow.steps ?? []).map((step) => step.operationId).join(" → ")}; ${flow.enabled === false ? "paused" : "on"}${flow.frequency ? `, ${flow.frequency}` : ""}${flow.lastRunAt ? `, last ran ${flow.lastRunAt}` : ""}`);
      } else if (collection === "backups") {
        lines = (state.listBackups?.(100) ?? []).filter((backup) => appAllowed(context.spec, backup.applicationId)).map((backup) => `${backup.createdAt} ${backup.applicationId} to ${backup.destination}, ${gigabytes(backup.sizeBytes)}${backup.restoreDrill?.verified === false ? ", restore check failed" : backup.restoreDrill ? ", restore checked" : ""}`);
      }
      const found = lines.filter(keep).slice(0, limit);
      return found.length ? `${found.length} of ${lines.length} ${collection}${wanted ? ` mentioning "${contains}"` : ""}:\n${found.join("\n")}` : `No ${collection}${wanted ? ` mention "${contains}"` : " to see"}.`;
    },

    async "document.read"({ title, from = 0 }, context) {
      if (!roleAtLeast(context?.readRole, "operator")) throw new ToolError("The owner's documents are for the owner and operators");
      if (context.spec?.knowledge?.documents === false) throw new ToolError("This agent does not read the owner's documents");
      if (!readableSources(context).documents) throw new ToolError("The owner's documents are switched off for every agent");
      const document = store.findDocument(title);
      if (!document) throw new ToolError(`There is no document called "${clip(title, 80)}"; docs.search lists them`);
      const piece = document.text.slice(from, from + 6_000);
      return `${document.title} (${document.characters} characters; from ${from}):\n${piece}${from + 6_000 < document.characters ? `\n… ${document.characters - from - 6_000} more characters: read again from ${from + 6_000}.` : ""}`;
    },

    async "web.search"({ query, limit = 5 }) {
      const settings = webSearch();
      if (!settings.enabled) throw new ToolError("Web search is off on this server");
      return searxSearch({ endpoint: settings.endpoint, query: redactText(String(query ?? ""), queryRedactor).slice(0, 400), limit }, { fetcher });
    },

    ...Object.fromEntries(Object.entries(exactTools).map(([id, fn]) => [id, (input) => Promise.resolve().then(() => fn(input, { now })).catch((error) => { throw new ToolError(error.message); })])),

    async "where.runs"({ name }, context) {
      const found = await whereRuns(name, context);
      return describePlaces(name, found.places, { unread: found.unread });
    },
  };

  /** Every service and timer on the host, running or not. */
  const readUnits = async () => (helper ? await helper.request("service.list", {}, { timeoutMs: helperTimeoutMs }) : null);

  /** Where something runs, as places: a BoxPilot app, another container, a unit on the host. */
  async function whereRuns(name, context = null) {
    const [apps, snapshot, units] = await Promise.all([
      readApps().catch(() => null),
      inventory?.inspect().catch(() => null),
      readUnits().catch(() => null),
    ]);
    const places = locate(name, {
      applications: (apps?.applications ?? []).filter((entry) => appAllowed(context?.spec, entry?.id)),
      containers: snapshot?.docker?.containers ?? [],
      units: units?.units ?? [],
    });
    return { places, unread: !apps || !snapshot || !units };
  }

  /** Run one read tool. `context` carries the run's role, whom it reads as, and the agent's spec. */
  async function run(toolId, input, context) {
    const tool = tools[toolId];
    if (!tool) throw new ToolError(`${toolId} is not a read tool`);
    return tool(input ?? {}, context);
  }

  return { run, has: (toolId) => Object.hasOwn(tools, toolId), readApps, readUnits, whereRuns };
}
