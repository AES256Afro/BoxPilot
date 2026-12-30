/**
 * Host and evidence routes: the catalog listing/precheck, capability matrix, inventory,
 * network assessment, logs, controller backup evidence, audit, support bundle, and the
 * GitHub SSH-key proxy. Mounted at /api/v1 behind the session.
 */
import { Router } from "express";
import { helperFailure, sendHelperFailure } from "../helper-errors.mjs";
import { productVersion } from "../version.mjs";
import { runtimeDiagnostics } from "../runtime-diagnostics.mjs";
import { registry, riskTiers } from "../ops/index.mjs";
import { approvalModes, elevationTtlMs } from "../ops/risk.mjs";
import { findPortConflicts, freePortNear, listListeners } from "../ports.mjs";
import { keepsBackupData, resolveValues } from "../catalog/schema.mjs";
import { optionalPortsIn } from "../catalog/compose.mjs";
import { createAppGlances } from "../app-glances.mjs";
import { createAppReleaseNotes } from "../app-release-notes.mjs";
import { readChanges, takeLook } from "../change-log.mjs";
import { hashPassword, renderAutoinstall, validateAutoinstallInput } from "../autoinstall.mjs";
import { readTlsStatus } from "../tls-status.mjs";
import { collectStorage } from "../storage-inventory.mjs";
import { scanRemediations } from "../remediations-scan.mjs";
import { latestOutageCheck } from "../outage-dns.mjs";
import { inspectNameLookups } from "../name-lookups.mjs";
import { attemptsKey, dismissalFrom, dismissalsKey, findingIdPattern, jobIdPattern, withAttempt, withDismissal } from "../repair-ledger.mjs";
import { callerId, readsThroughHelper, seesEveryAccount, withOwnActors } from "./access.mjs";
import { readBounded } from "../../packages/harness/src/index.mjs";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { accessRulesOf, appAccessKey, mayUse } from "../app-access.mjs";

/**
 * The ports an installed app is already holding, as `port/protocol`, so reconfiguring it does not
 * report the app conflicting with itself.
 *
 * This used to read `own.urls`, which is not the app's ports: `urls` is the list of links worth
 * offering to open in a browser, so it keeps only TCP ports that Tailscale Serve can front. Pi-hole's
 * 53/tcp and 53/udp are left out of it on purpose, which meant Pi-hole was told its own DNS ports
 * were already in use, by itself, and could not be reconfigured at all. The stored values are the
 * real inventory, and the protocol has to come from the manifest rather than be assumed to be TCP.
 */
export function portsHeldByApp(manifest, own) {
  if (!own?.installed) return new Set();
  const stored = own.state?.values?.ports ?? {};
  // On the host's own network an app holds its container ports, which its record lists as published.
  return new Set([...(manifest.ports ?? []).map((port) => ({ host: stored[port.id] ?? port.host, protocol: port.protocol })), ...(own.published ?? [])]
    .filter((port) => Number.isInteger(port.host))
    .map((port) => `${port.host}/${port.protocol === "udp" ? "udp" : "tcp"}`));
}

/**
 * The values to precheck an installed app's settings with: each required secret the form left blank
 * stands in as given. Saved settings never hold a secret (only the app's .env does), so the Settings
 * form for the Cloudflare Tunnel or Cloudflare DDNS sends its token blank; the change itself takes it
 * from .env (app-helper withSavedSecrets), and the precheck refused it with "is required". For the
 * check only: these values go nowhere else.
 */
export function withSavedSecretsAssumed(manifest, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  if (raw.env !== undefined && (!raw.env || typeof raw.env !== "object" || Array.isArray(raw.env))) return raw;
  const env = { ...(raw.env ?? {}) };
  for (const entry of manifest.env ?? []) {
    if (!entry.secret || !entry.required || entry.fixed || entry.generate || (entry.default !== null && entry.default !== undefined)) continue;
    if (env[entry.name] === undefined || env[entry.name] === null || env[entry.name] === "") env[entry.name] = entry.options?.[0] ?? "saved";
  }
  return { ...raw, env };
}

/**
 * Every way to reach the control plane, from the bind, the local certificate, and whether Tailscale
 * Serve publishes us. Pure so it can be checked directly. `encrypted` is whether the link is HTTPS;
 * `trusted` is whether the certificate is trusted without installing anything (loopback and the real
 * ts.net certificate are; the local-CA LAN certificate is not until the CA is installed).
 */
export function buildReachability({ webHost, webPort, lanIp, dnsName, tls, servePublished, serveOverLoopback = false }) {
  const onLan = webHost === "0.0.0.0";
  const ways = [
    { id: "loopback", label: "On this server", url: `http://127.0.0.1:${webPort}`, scope: "Only from the server itself", encrypted: false, trusted: true },
  ];
  if (onLan && lanIp) ways.push({ id: "lan", label: "On your home network", url: `http://${lanIp}:${webPort}`, scope: "Any device on your network", encrypted: false, trusted: false });
  if (onLan && tls?.provisioned) {
    for (const host of [...(tls.names ?? []), ...(tls.ipAddresses ?? [])]) {
      ways.push({ id: `lan-https:${host}`, label: "On your home network, encrypted", url: `https://${host}:${tls.port}`, scope: "Any device on your network, after installing the certificate", encrypted: true, trusted: false });
    }
  }
  if (servePublished && dnsName) ways.push({ id: "tailnet", label: "Over Tailscale, from anywhere", url: `https://${dnsName}`, scope: "Any device on your tailnet", encrypted: true, trusted: true });
  return { ways, onLan, tlsProvisioned: Boolean(tls?.provisioned), servePublished: Boolean(servePublished), serveOverLoopback: Boolean(servePublished && serveOverLoopback) };
}

export function createHostRouter({ state, helper, catalogService, inventory, network, appGlances = createAppGlances({ helper }), releaseNotes = createAppReleaseNotes(), dnsResilience = null, notifications = null, raisedAgents = null, controllerProtection, controllerRetention, githubProvenance, releaseUpdates, runtimes = null, updatesOverview = null, updateNights = null, repositoryRun = null, setup, supportBundle, auth, identity = null, now = () => new Date(), webHost = "127.0.0.1", webPort = 8787, tlsDir = process.env.BOXPILOT_TLS_DIR ?? "/etc/boxpilot/tls", collect = collectStorage, fileExists = (file) => access(file).then(() => true, () => false), readListeners = listListeners, inspectNames = inspectNameLookups, hostname = os.hostname() }) {
  const router = Router();
  router.get("/diagnostics/runtime", async (_request, response) => {
    const [web, worker] = await Promise.allSettled([
      runtimeDiagnostics.inspect(),
      helper.request("system.runtime.inspect", {}, { timeoutMs: 10_000 }),
    ]);
    response.json({
      web: web.status === "fulfilled" ? web.value : null,
      helper: worker.status === "fulfilled" ? worker.value : null,
      helperAvailable: worker.status === "fulfilled",
      transport: helper.diagnostics?.() ?? null,
      cache: runtimeDiagnostics.cacheStats(),
    });
  });


  // Catalog: manifests come from the working tree; live state comes from the helper (tolerated when unavailable).
  /** The summary view of each catalog the service has loaded, by that catalog object itself. */
  const summaries = new WeakMap();
  router.get("/catalog", async (request, response) => {
    // Three unrelated questions - what is in the catalog, what is running, and how to reach this
    // box - so they are asked at once. Only the first is required; the other two degrade.
    const [catalog, liveResult, snapshotResult] = await Promise.all([
      catalogService.all(),
      helper.request("app.inspect", {}, { timeoutMs: 30_000 }).then((value) => ({ value }), (error) => ({ error: helperFailure(error)?.error ?? error.message })),
      inventory.inspect().catch(() => null),
    ]);
    const { manifests, problems } = catalog;
    const live = liveResult.error ? null : liveResult.value;
    const liveError = liveResult.error ?? null;
    const host = { lanAddress: snapshotResult?.network?.addresses?.find((entry) => /^\d+\.\d+\.\d+\.\d+$/.test(entry.address))?.address ?? null, tailscaleDnsName: snapshotResult?.network?.tailscale?.dnsName ?? null };
    // Verdicts from the last restore rehearsal, recorded per app so they outlive job pruning.
    // Carried on the card because that is where the app's backups already are.
    const verifications = state.getSetting("appBackupVerifications", {}) ?? {};
    // Likewise the kill-switch drill. Recording that an app leaked outside its VPN and then showing
    // nobody is worse than not drilling: the owner believes it is covered because a drill ran.
    const drills = state.getSetting("killSwitchDrills", {}) ?? {};
    // Apps the owner stopped from BoxPilot, so Home can say "Stopped" rather than calling them down.
    const stops = state.getSetting("appStops", {}) ?? {};
    // Which apps are the caller's (M63): Home draws its tiles from those, so each person's launcher
    // holds their own apps. Management pages list every app as before.
    const access = accessRulesOf(state.getSetting(appAccessKey, {}));
    const caller = request.boxpilotSession?.owner ?? null;
    // Six pages fetch this and five of them read id, name, category, icon and the volumes' host
    // paths - of 442 KB, most of it env definitions, notes and install steps only the catalog page
    // itself shows. ?view=summary hands those five what they use: about a tenth of the bytes, on
    // every Overview and Storage load. The catalog page keeps the whole manifest.
    const summary = request.query.view === "summary";
    // The summaries are the same for as long as the catalog is: made once per catalog the service
    // loaded (it hands back the same object until the files change), not on every page's every load.
    const summarize = (manifest) => ({
      id: manifest.id, name: manifest.name, category: manifest.category, icon: manifest.icon ?? null, website: manifest.website ?? null,
      description: manifest.description, image: { version: manifest.image?.version ?? null },
      // Built in, or the owner's own from this server's private catalog (M71).
      source: manifest.source ?? "catalog",
      ports: (manifest.ports ?? []).map((port) => ({ id: port.id, label: port.label, host: port.host, protocol: port.protocol, exposure: port.exposure })),
      volumes: (manifest.volumes ?? []).map((volume) => ({ id: volume.id, label: volume.label ?? null, hostPath: volume.hostPath ?? null, configurable: Boolean(volume.configurable), readOnly: Boolean(volume.readOnly) })),
      // Whether an app backup archives anything of it, sidecars included, so the command bar offers
      // a quick "Back up X" (M36) only where it means something.
      keepsBackup: keepsBackupData(manifest),
    });
    if (summary && !summaries.has(catalog)) summaries.set(catalog, manifests.map(summarize));
    const projected = summary ? summaries.get(catalog) : manifests;
    // Each app's live row by id, the first of any that share one, found once rather than by a search per manifest.
    const liveById = new Map();
    for (const row of live?.applications ?? []) if (!liveById.has(row.id)) liveById.set(row.id, row);
    // The verdicts say who ran the drill; only the owner is told when that was another account.
    const applications = manifests.map((manifest, index) => {
      const entry = liveById.get(manifest.id) ?? null;
      return { manifest: projected[index], live: entry ? { ...entry, backupVerification: withOwnActors(request, verifications[manifest.id] ?? null), killSwitchDrill: withOwnActors(request, drills[manifest.id] ?? null), stoppedOnPurpose: stops[manifest.id] ? { at: stops[manifest.id].at ?? null } : null, forYou: mayUse(access, manifest.id, caller) } : null };
    });
    response.json({ applications, // The catalog is read on both sides, so the same file would otherwise be reported twice.
      problems: [...new Map([...problems, ...(live?.problems ?? [])].map((problem) => [problem.file, problem])).values()], liveError, host });
  });

  // Apps Today reads (M51): one glance per installed app that has a reader (server/app-glances.mjs),
  // read over the app's own API. Open to every role: each such app's reading is open on this
  // network, so nothing here is past what the caller could read themselves (ADR-003).
  router.get("/apps/glances", async (request, response) => {
    response.json(await appGlances.list());
  });

  // Precheck an install/reconfigure: validates values against the manifest and reports host port conflicts.
  // M59: the update preview's "what changes": the catalog version's release notes, public text from
  // the app's own project, so everyone signed in may read them.
  router.get("/catalog/:id/release-notes", async (request, response) => {
    const id = String(request.params.id ?? "");
    const manifest = /^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? await catalogService.get(id).catch(() => null) : null;
    if (!manifest) return response.status(404).json({ error: "No such app in the catalog" });
    response.json(await releaseNotes.read(manifest));
  });

  router.post("/catalog/:id/precheck", auth.requireCsrf, async (request, response) => {
    const manifest = await catalogService.get(request.params.id);
    if (!manifest) return response.status(404).json({ error: "Application not found", code: "application_not_found" });
    // Whether the app is installed decides what its blank secrets mean, so it is asked first.
    const [listeners, live, docker] = await Promise.all([
      Promise.resolve().then(() => readListeners()).catch(() => null),
      helper.request("app.inspect", {}, { timeoutMs: 15_000 }).catch(() => null),
      // Names the container behind a docker-proxy listener; optional, so a failure just omits it.
      helper.request("container.docker.inventory", {}, { timeoutMs: 15_000 }).catch(() => null),
    ]);
    const own = live?.applications?.find((entry) => entry.id === manifest.id) ?? null;
    const given = request.body?.values ?? {};
    const { values, errors } = resolveValues(manifest, own?.installed ? withSavedSecretsAssumed(manifest, given) : given);
    if (errors.length) return response.status(400).json({ ok: false, errors, conflicts: [] });
    // On the host's own network the app binds its container ports itself, and one its own settings
    // let it start without (Pi-hole's admin page, `80o`) is warned about by the install, not refused.
    const hostNetwork = (values.networkMode ?? manifest.network) === "host";
    const optional = hostNetwork ? optionalPortsIn(Object.values(values.env ?? {})) : new Set();
    const requested = manifest.ports
      .filter((port) => !(hostNetwork && optional.has(port.container)))
      .map((port) => ({ id: port.id, label: port.label, host: hostNetwork ? port.container : values.ports[port.id], protocol: port.protocol, exposure: port.exposure }));
    let conflicts = [];
    try {
      // The ports this app is already holding are not conflicts with itself.
      const ownPorts = portsHeldByApp(manifest, own);
      conflicts = findPortConflicts(requested, listeners ?? [], docker?.containers ?? null).filter((conflict) => !ownPorts.has(`${conflict.port}/${conflict.protocol}`));
    } catch { /* conflicts are advisory */ }
    // A port to offer instead: the next one above the one asked for that no program listens on and
    // no other port of this install wants (nor an earlier suggestion took), 1024 or higher. None on
    // the host's own network, where the app binds the ports it was built with.
    const taken = new Set(requested.map((port) => `${port.host}/${port.protocol}`));
    const suggest = (conflict) => {
      const suggested = hostNetwork || !Number.isInteger(conflict.port) ? null : freePortNear(Math.max(conflict.port, 1023), { protocol: conflict.protocol, listeners: listeners ?? [], taken });
      if (suggested !== null) taken.add(`${suggested}/${conflict.protocol}`);
      return suggested;
    };
    return response.json({ ok: conflicts.length === 0, errors: [], conflicts: conflicts.map((conflict) => ({ ...conflict, label: requested.find((port) => port.id === conflict.id)?.label ?? conflict.id, suggested: suggest(conflict) })) });
  });

  // Fetch a GitHub user's public SSH keys (server-side because github.com has no CORS for browsers).
  // Operators and the owner: adding a key is theirs, and each call is a request to GitHub (M50).
  router.get("/ssh-keys/github/:user", auth.requireRole("owner", "operator"), async (request, response) => {
    const user = request.params.user;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(user)) return response.status(400).json({ error: "Invalid GitHub user name", code: "invalid_user" });
    try {
      const upstream = await fetch(`https://github.com/${user}.keys`, { headers: { "User-Agent": `BoxPilot/${productVersion}` }, signal: AbortSignal.timeout(10_000) });
      if (upstream.status === 404) return response.status(404).json({ error: `GitHub user ${user} was not found`, code: "github_user_not_found" });
      if (!upstream.ok) return response.status(502).json({ error: `GitHub returned ${upstream.status}`, code: "github_unavailable" });
      const keys = (await readBounded(upstream, 256 * 1024)).split("\n").map((line) => line.trim()).filter((line) => /^(ssh-|ecdsa-|sk-)/.test(line)).slice(0, 20);
      return response.json({ user, keys });
    } catch (error) {
      return response.status(502).json({ error: `Could not reach GitHub: ${error.message}`, code: "github_unavailable" });
    }
  });

  // Capability matrix: booleans, enums, and counts derived from the operation registry (M1.6).
  /**
   * Everything wrong with this server right now that BoxPilot knows how to fix, gathered from both
   * sides: the filesystem facts this process can read, the per-app state the helper reports, and the
   * verdicts recorded from earlier drills. Read-only — it finds problems and names the operation
   * that fixes each one; nothing runs until the owner approves it.
   */
  router.get("/remediations", async (request, response) => {
    // The Repair page asks for what is true now; Home's loop takes the drive evidence the helper
    // client holds for a few minutes (helper-client.mjs heldReadMs).
    if (request.query?.fresh === "1") helper?.invalidate?.(["storage.usb.events", "storage.unclean.events", "storage.volumes.state"]);
    // The scan is shared with the agents' repair.findings tool (M47): the same findings on the Repair page and in an agent's answer.
    const visibleJobs = typeof state.listJobs === "function" ? state.listJobs(200, seesEveryAccount(request) ? {} : { createdBy: callerId(request) }) : [];
    const scanned = await scanRemediations({ helper, state, catalogService, inventory, collect, fileExists, readListeners, notifications, raisedAgents, dnsResilience, inspectNames, hostname, operatorReadsWanted: readsThroughHelper(request), visibleJobsGiven: visibleJobs });
    response.json(withOwnActors(request, scanned));
  });

  /**
   * Set a finding aside (M35): "not now", with the reason in the owner's words. It comes back by
   * itself when what it says changes, and a critical one is never set aside. A failed job is let go
   * on the job itself (M36, POST /jobs/:id/dismiss). Viewers are refused by the role policy before
   * this runs; operators may, as they may fix.
   */
  router.post("/remediations/dismissals", auth.requireCsrf, (request, response) => {
    const made = dismissalFrom(request.body, { by: callerId(request) });
    if (made.error) return response.status(400).json({ error: made.error, code: "dismissal_rejected" });
    state.updateSetting(dismissalsKey, {}, (entries) => ({ value: withDismissal(entries, made.key, made.entry) }), callerId(request));
    state.recordAudit?.("repair.dismissed", { actorId: callerId(request), subjectId: made.key, details: { reason: made.entry.reason } });
    return response.status(201).json({ dismissed: made.key });
  });

  /** Bring a set-aside finding back. */
  router.delete("/remediations/dismissals/:id", auth.requireCsrf, (request, response) => {
    const key = String(request.params.id ?? "");
    const entries = state.getSetting(dismissalsKey, {}) ?? {};
    if (!Object.hasOwn(entries, key)) return response.status(404).json({ error: "Nothing is set aside under that name", code: "dismissal_not_found" });
    // Whoever set it aside brings it back, or the owner (M50); any operator could before.
    if ((request.boxpilotSession?.owner?.role ?? "disabled") !== "owner" && entries[key]?.by !== callerId(request)) return response.status(404).json({ error: "Nothing is set aside under that name", code: "dismissal_not_found" });
    state.updateSetting(dismissalsKey, {}, (current) => { const { [key]: _gone, ...rest } = current ?? {}; return { value: rest }; }, callerId(request));
    state.recordAudit?.("repair.restored", { actorId: callerId(request), subjectId: key });
    return response.json({ restored: key });
  });

  /**
   * Which finding a job was started from (M35), so its outcome is shown on that finding and a failure
   * drops away once the finding is gone. Only a job the caller may read, and only an operation's.
   */
  router.post("/remediations/attempts", auth.requireCsrf, (request, response) => {
    const { findingId, jobId } = request.body ?? {};
    if (typeof findingId !== "string" || !findingIdPattern.test(findingId) || typeof jobId !== "string" || !jobIdPattern.test(jobId)) return response.status(400).json({ error: "Name the finding and the job", code: "attempt_rejected" });
    const job = state.getJob?.(jobId);
    if (!job || (!seesEveryAccount(request) && job.createdBy !== callerId(request))) return response.status(404).json({ error: "Job not found", code: "job_not_found" });
    if (!String(job.type).startsWith("op:")) return response.status(400).json({ error: "Only an operation's job fixes a finding", code: "attempt_rejected" });
    state.updateSetting(attemptsKey, {}, (entries) => ({ value: withAttempt(entries, jobId, findingId) }), callerId(request));
    return response.status(201).json({ recorded: jobId });
  });

  /**
   * The certificate authority BoxPilot signs its own HTTPS certificate with, so a browser on
   * another machine can be told to trust it. Only ever ca.crt: the filename is fixed here, the
   * matching ca.key is 0600 and root-owned, and nothing in this process reads it. Installing this
   * concerns reaching BoxPilot's own web interface over HTTPS - file shares use SMB and no
   * certificate is involved in opening one.
   */
  router.get("/tls/ca.crt", async (_request, response) => {
    const certificate = await readFile(path.join(tlsDir, "ca.crt"), "utf8").catch(() => null);
    if (certificate === null) return response.status(404).json({ error: "No certificate has been issued for this server yet", code: "tls_not_provisioned" });
    response.setHeader("Content-Type", "application/x-x509-ca-cert");
    response.setHeader("Content-Disposition", 'attachment; filename="boxpilot-ca.crt"');
    return response.send(certificate);
  });

  router.get("/capabilities", async (_request, response) => {
    const has = (id) => registry.has(id);
    const catalogApps = await catalogService.all().then(({ manifests }) => manifests.length).catch(() => 0);
    const tls = await readTlsStatus({ dir: tlsDir });
    response.json({
      version: productVersion,
      approvals: { modes: approvalModes, riskTiers, elevationTtlMs },
      jobs: { durable: true, liveOutput: true, events: true },
      operations: registry.ids(),
      packages: { refresh: has("apt.refresh"), upgrade: has("apt.upgrade"), install: has("apt.install"), remove: has("apt.remove"), purge: has("apt.purge"), autoremove: has("apt.autoremove"), reboot: has("system.reboot") },
      services: { list: has("service.list"), control: has("service.action"), journal: has("service.journal") },
      catalog: { apps: catalogApps, install: has("app.install"), uninstall: has("app.uninstall"), purge: has("app.purge"), update: has("app.update"), reconfigure: has("app.reconfigure"), logs: has("app.logs"), secrets: has("app.secrets") },
      vms: { create: true, cloudImages: has("vm.cloud.create"), lifecycle: true, snapshots: true, exports: true, protection: true, restoreDrills: true, recovery: true, delete: false, console: false },
      backups: { controller: true, applications: true, vms: true, restic: true, restoreDrills: true, retention: true, schedules: true },
      identity: { password: true, tailscale: true, github: true, passkeys: true, roles: ["owner", "operator", "viewer"] },
      network: { bind: webHost, port: webPort, lan: webHost === "0.0.0.0", canSet: has("system.web.lan.set") },
      tls: { ...tls, canProvision: has("system.web.tls.provision") },
    });
  });

  router.get("/integrations/github", async (_request, response) => {
    response.json(await githubProvenance.inspect());
  });

  // Self-update: the running version against the latest published GitHub release (cached 15 min).
  router.get("/system/update", async (request, response) => {
    // A viewer reads the kept answer (M50): the fresh look is a request to GitHub.
    response.json(await releaseUpdates.inspect({ refresh: request.query.refresh === "1" && (request.boxpilotSession?.owner?.role ?? "disabled") !== "viewer" }));
  });

  // A viewer gets the kept answers, since a fresh look asks other sites, and not the pipx tools in
  // people's homes, which they could not read themselves (ADR-003). The repositories and websites
  // map the owner's accounts, so they are in the owner's answer only (ADR-021).
  const readAs = (request) => {
    const role = request.boxpilotSession?.owner?.role ?? "disabled";
    return { refresh: request.query.refresh === "1" && role !== "viewer", people: role !== "viewer", owner: role === "owner" };
  };

  // Everything on this server that can be out of date, one row each. Open to every role, as the
  // package, app and release reads it joins are.
  router.get("/updates/overview", async (request, response) => {
    if (!updatesOverview) return response.status(503).json({ error: "The updates are not read on this server", code: "updates_unavailable" });
    // A part that failed is a row in the answer.
    return response.json(await updatesOverview.inspect(readAs(request)));
  });

  // The hours in which small updates install themselves, and what the last nights did.
  router.get("/updates/window", (request, response) => {
    if (!updateNights) return response.status(503).json({ error: "The update window is not available on this server", code: "updates_unavailable" });
    return response.json(updateNights.status(readAs(request)));
  });

  // The owner's: every update in it is approved in their name.
  router.put("/updates/window", auth.requireCsrf, auth.requireRole("owner"), (request, response) => {
    if (!updateNights) return response.status(503).json({ error: "The update window is not available on this server", code: "updates_unavailable" });
    const body = request.body ?? {};
    const patch = Object.fromEntries(["enabled", "startsAt", "endsAt", "kinds"].filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]));
    const problem = updateNights.change(patch, request.boxpilotSession.owner.id);
    return problem ? response.status(400).json({ error: problem, code: "invalid_setting" }) : response.json(updateNights.status());
  });

  // "Update everything": what the owner chose, on this server and in their repositories. All the
  // owner's, because each update in it is approved in their name.
  const runStatus = () => ({ server: updateNights?.status().run ?? null, repositories: repositoryRun?.status() ?? null });
  router.get("/updates/run", auth.requireRole("owner"), (_request, response) => response.json(runStatus()));

  router.post("/updates/run", auth.requireCsrf, auth.requireRole("owner"), async (request, response) => {
    if (!updateNights || !repositoryRun) return response.status(503).json({ error: "Updates cannot be started on this server", code: "updates_unavailable" });
    const { rows = [], updates = [], setup: added = [], sites = [] } = request.body ?? {};
    const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 300;
    const isUpdate = (value) => value !== null && typeof value === "object" && text(value.repository) && Number.isInteger(value.number) && [value.unchecked, value.anyway].every((flag) => [undefined, true, false].includes(flag));
    if (![rows, updates, added, sites].every((list) => Array.isArray(list) && list.length <= 200) || !rows.every(text) || !added.every(text) || !sites.every(text) || !updates.every(isUpdate)) return response.status(400).json({ error: "Name the rows, the updates, the repositories and the websites to update", code: "invalid_run" });
    if (!rows.length && !updates.length && !added.length && !sites.length) return response.status(400).json({ error: "Choose at least one update", code: "invalid_run" });
    const by = request.boxpilotSession.owner.id;
    // The two run beside each other, so one that cannot start does not hold up the other.
    const problems = [await updateNights.run(rows, by), await repositoryRun.begin({ updates, setup: added, sites, by })].filter(Boolean);
    const started = Number(rows.length > 0) + Number(updates.length + added.length + sites.length > 0) > problems.length;
    return response.status(started ? 202 : 409).json({ ...runStatus(), started, problems, ...(started ? {} : { error: problems.join(". "), code: "run_refused" }) });
  });

  router.post("/updates/run/stop", auth.requireCsrf, auth.requireRole("owner"), async (_request, response) => {
    updateNights?.stopRun();
    await repositoryRun?.stop();
    return response.json(runStatus());
  });

  // Node.js, PHP and Python on this server, each beside its newest release.
  router.get("/runtimes", async (request, response) => {
    if (!runtimes) return response.status(503).json({ error: "The runtimes are not read on this server", code: "runtimes_unavailable" });
    try {
      return response.json(await runtimes.inspect(readAs(request)));
    } catch (error) {
      if (sendHelperFailure(response, error)) return undefined;
      return response.status(503).json({ error: "The runtimes on this server could not be read. Try again in a moment.", code: "runtimes_unreadable" });
    }
  });

  // First-run setup profiles resolved against live state (M4.2).
  router.get("/setup", async (request, response) => {
    // Home reads only whether this server is set up (M50): that view asks the helper for the apps alone.
    if (request.query.view === "first-run" && typeof setup.firstRun === "function") return response.json(await setup.firstRun());
    response.json(await setup.describe());
  });

  // Ubuntu autoinstall user-data for a *new* server (M4.3). Nothing on this host changes; the
  // new account's password is hashed here with openssl and never stored.
  router.post("/setup/autoinstall", auth.requireCsrf, async (request, response) => {
    const input = request.body ?? {};
    const errors = validateAutoinstallInput(input);
    if (errors.length) return response.status(400).json({ error: errors.join("; "), code: "invalid_autoinstall" });
    try {
      const passwordHash = await hashPassword(input.password);
      const rendered = renderAutoinstall(input, { passwordHash });
      state.recordAudit("setup.autoinstall.generated", { actorId: request.boxpilotSession.owner.id, subjectId: input.hostname, details: { hostname: input.hostname, username: input.username, network: input.network?.mode, disk: input.disk?.layout, ref: rendered.ref } });
      return response.json(rendered);
    } catch (error) {
      return response.status(503).json({ error: error.message, code: "autoinstall_failed" });
    }
  });

  // The bundle includes journal excerpts, so it needs the same role as reading the journal directly.
  // An operator's bundle carries their own audit trail and job failures, not every account's (M29.4).
  router.get("/support-bundle", auth.requireRole("owner", "operator"), async (request, response) => {
    response.json(await supportBundle.inspect(seesEveryAccount(request) ? {} : { actorId: callerId(request) }));
  });

  router.get("/inventory", async (_request, response) => {
    response.json(await inventory.inspect());
  });

  router.get("/network/topology", async (_request, response) => {
    response.json(await network.inspect());
  });

  // Every device on the owner's tailnet (M24.1): names, addresses, roles, and reachability, so the
  // Network page shows the tailnet the way it shows the LAN. Read-only; nothing here mutates.
  // The sign-in link is left out for a viewer: whoever opens it picks the tailnet this server joins.
  router.get("/network/tailnet", async (request, response) => {
    const tailnet = await network.tailnet();
    response.json(readsThroughHelper(request) ? tailnet : { ...tailnet, loginUrl: null });
  });

  // Whether the house keeps its DNS while this server is off (M39.2): what the router hands out, each
  // server asked directly, the last rehearsal, and the last check after a power cut. Open to every
  // role like the topology it is read from; `?fresh=1` reads it again rather than the kept answer.
  router.get("/network/dns-resilience", async (request, response) => {
    if (!dnsResilience) return response.status(404).json({ error: "Not found", code: "not_found" });
    try {
      const verdict = await dnsResilience.check({ fresh: request.query?.fresh === "1" && (request.boxpilotSession?.owner?.role ?? "disabled") !== "viewer", counts: readsThroughHelper(request) });
      return response.json(withOwnActors(request, { ...verdict, afterOutage: latestOutageCheck(state) }));
    } catch (error) {
      return response.status(500).json({ error: `The DNS check could not run: ${error.message}`, code: "dns_resilience_failed" });
    }
  });

  // Every way to reach the BoxPilot control plane, so "which URL do I use" has one honest answer
  // (M18.3). Assembled from the bind, the local certificate, and whether Tailscale Serve publishes us.
  router.get("/network/reachability", async (_request, response) => {
    const [topology, tls, servePublished, serveOverLoopback] = await Promise.all([
      network.inspect().catch(() => ({})),
      readTlsStatus({ dir: tlsDir }),
      identity?.servePublishesControlPlane ? identity.servePublishesControlPlane().catch(() => false) : Promise.resolve(false),
      identity?.serveOverLoopbackOnly ? identity.serveOverLoopbackOnly().catch(() => false) : Promise.resolve(false),
    ]);
    response.json(buildReachability({
      webHost, webPort,
      lanIp: topology.eligibleLanAddresses?.[0]?.address ?? null,
      dnsName: topology.tailscale?.dnsName ?? null,
      tls, servePublished, serveOverLoopback,
    }));
  });

  router.post("/network/plans", auth.requireCsrf, async (request, response) => {
    try {
      const plan = await network.plan(request.body, request.boxpilotSession.owner.id);
      response.status(201).json({ plan });
    } catch (error) {
      response.status(400).json({ error: error.message, code: "network_plan_failed" });
    }
  });

  // Backup evidence is the server's, open to every role; who took each one is the owner's to see.
  router.get("/backups", (request, response) => {
    response.json({ backups: withOwnActors(request, state.listBackups(50)) });
  });

  router.get("/controller-backup-protection", async (request, response) => {
    response.json(withOwnActors(request, await controllerProtection.list()));
  });

  router.get("/controller-backup-retention", async (request, response) => {
    try {
      response.json(withOwnActors(request, await controllerRetention.inspect()));
    } catch (error) {
      if (!sendHelperFailure(response, error)) response.status(503).json({ error: error.message, code: "controller_retention_inspection_failed" });
    }
  });

  // An audit trail is who did what: everyone but the owner reads only their own entries.
  const isoTime = (value) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]{5,15}Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null);
  const cursorOf = (value) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]{5,15}Z~\d{1,15}$/.test(value) ? value : isoTime(value));
  const ownTrail = (request) => (seesEveryAccount(request) ? null : callerId(request) ?? "nobody");
  router.get("/audit", (request, response) => {
    const events = state.listAudit(request.query.limit ?? 50, { actorId: ownTrail(request), before: cursorOf(request.query.before) });
    response.json({ available: true, persistent: true, events });
  });

  // The Changes page (M60): the trail in words, a page at a time; routine entries only when asked for.
  const titleOf = (operationId) => registry.get(operationId)?.title ?? null;
  router.get("/changes", (request, response) => {
    const limit = Math.min(Math.max(Number.parseInt(String(request.query.limit ?? "50"), 10) || 50, 1), 100);
    const page = readChanges(state, { limit, before: cursorOf(request.query.before), actorId: ownTrail(request), everything: request.query.everything === "1", titleOf });
    response.json({ ...page, everyone: seesEveryAccount(request) });
  });

  // Today's "since you last looked": what changed since this account's look before this one.
  router.post("/changes/look", auth.requireCsrf, (request, response) => {
    const self = callerId(request);
    if (!self) return response.status(401).json({ error: "Sign in first", code: "auth_required" });
    const at = now();
    const look = takeLook(state, self, at);
    const since = look.since ?? new Date(at.getTime() - 24 * 60 * 60_000).toISOString();
    const page = readChanges(state, { limit: 12, since, actorId: ownTrail(request), titleOf, maxRead: 600 });
    response.json({ since, first: look.first, entries: page.entries, more: page.next !== null, everyone: seesEveryAccount(request) });
  });

  return router;
}
