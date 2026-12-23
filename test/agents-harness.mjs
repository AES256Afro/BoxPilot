/**
 * A whole agents setup for tests (M37): a real state store and agent store in a temporary
 * directory, the real registry, a stub helper and inventory, a stand-in model on a loopback port,
 * and the real runner loop talking straight to the service. Each test reads what the model was
 * sent (`fake.prompts()`), what the helper was asked (`helperCalls`) and what was stored.
 *
 * The clock is the harness's: `advance(ms)` moves the service, the store and the runner together.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOpenAiClient } from "../server/assistant/model-client.mjs";
import { createKnowledgeIndex } from "../server/assistant/knowledge.mjs";
import { startFakeModel } from "../server/agents/fake-model.mjs";
import { createRunner, directRunnerApi } from "../server/agents/runner.mjs";
import { createRuntime } from "../server/agents/runtime.mjs";
import { agentsRuntimeKey, createAgentService, defaultRuntimeSettings } from "../server/agents/service.mjs";
import { createAgentStore } from "../server/agents/store.mjs";
import { registry } from "../server/ops/index.mjs";
import { createRedactor } from "../server/redaction.mjs";
import { createStateStore } from "../server/state.mjs";

export const documents = {
  "AGENTS.md": "# Working on BoxPilot\n\n## Copy\n\nSay what the action does.\n",
  "docs/BACKUPS.md": "# Backups\n\n## Restore\n\nTo restore an app from a backup, open its card, pick a backup archive and approve the restore.\n",
};

export function defaultHelperAnswers() {
  return {
    "app.inspect": () => ({ applications: [
      { id: "pi-hole", name: "Pi-hole", installed: true, container: { running: true, status: "running", health: "healthy", restarts: 0 }, urls: [] },
      { id: "jellyfin", name: "Jellyfin", installed: true, container: { running: true, status: "running", health: "unhealthy", restarts: 3 }, urls: [] },
    ] }),
    "service.list": () => ({ units: [{ unit: "docker.service", active: "active", sub: "running", enabled: "enabled" }, { unit: "smartd.service", active: "failed", sub: "failed", enabled: "enabled" }], counts: { total: 2, active: 1, failed: 1 } }),
    "logs.read": (parameters) => ({ kind: parameters.kind, target: parameters.target, lines: ["2026-09-29T09:00:00 boxpilot: started", "2026-09-29T09:01:00 boxpilot: token=SENTINEL-LOG-1 refused"] }),
    "app.pihole.inspect": () => ({ placement: "boxpilot-app", container: "bp-pi-hole", running: true, available: true, blocking: true, last24h: { queries: 1000, blocked: 150, blockedPercent: 15 }, gravity: { domains: 90_000, updatedAt: "2026-09-27T00:00:00.000Z", ageDays: 2.4 }, upstreams: [{ upstream: "9.9.9.9#53", queries: 800, share: 100, averageReplyMs: 14 }], topBlocked: [{ domain: "ads.example.com", count: 40 }] }),
    "app.theyspy.inspect": () => ({ placement: "boxpilot-app", container: "bp-theyspy", running: true, available: true, version: "1.2.0", at: "2026-09-29T07:00:00.000Z", readAt: "2026-09-29T07:10:00.000Z", days: 7, pihole: { connected: true, lastTestOk: true }, sections: [],
      lookups: { total: 2, notFullyBlocked: 1, top: [{ device: "kids-ipad", indicator: "fearevolve[.]com", lookups: 3, blocked: 1, lastSeen: "2026-09-28T20:00:00.000Z" }] },
      exploited: { total: 0, top: [] }, evidence: { contacted: 1, newThisPeriod: 1, gaps: 2, top: [{ device: "work-laptop", indicator: "fearevolve[.]com", source: "the TheySpy agent", at: "2026-09-28T09:00:00.000Z" }], agents: 1, lastAgentReport: "2026-09-29T06:00:00.000Z" } }),
    "agents.runtime.inspect": () => ({ runtime: { installed: false, version: null }, service: { active: "inactive" }, models: [], diskFreeBytes: 100e9 }),
    // M47: the reads behind firewall.status, updates.status, protection.status, users.access and tunnel.exposure, as a plain home server answers them.
    "firewall.inspect": () => ({ installed: true, enabled: true, defaults: { incoming: "deny", outgoing: "allow", routed: "reject" }, rules: [{ action: "allow", direction: "in", port: "22", protocol: "tcp", source: null, interface: null, family: "v4", comment: "SSH" }, { action: "allow", direction: "in", port: "8787", protocol: "tcp", source: "192.0.2.0/24", interface: null, family: "v4", comment: "BoxPilot" }], dockerRules: true }),
    "apt.upgradable.inspect": () => ({ upgradable: [{ name: "openssl", suite: "noble-security", candidate: "3.0.13-0ubuntu3.5", installed: "3.0.13-0ubuntu3.4" }, { name: "curl", suite: "noble-updates", candidate: "8.5.0-2ubuntu10.6", installed: "8.5.0-2ubuntu10.5" }], count: 2, securityCount: 1, rebootRequired: false, needrestartPresent: true, servicesNeedingRestart: ["ssh.service"] }),
    "fail2ban.inspect": () => ({ installed: true, running: true, configured: true, config: { managed: true, maxRetry: 5, findTimeMinutes: 10, banTimeMinutes: 60, ignoreLan: true }, currentlyBanned: 1, totalBanned: 14 }),
    "users.inspect": () => ({ users: [{ name: "root", uid: 0, shell: "/bin/bash", sudo: true, keyCount: 1 }, { name: "owner", uid: 1000, shell: "/bin/bash", sudo: true, keyCount: 2 }], sshd: { passwordAuthentication: false, keyboardInteractive: false, pubkeyAuthentication: true, permitRootLogin: "prohibit-password", port: 22 }, sshActive: true }),
    "cloudflare.tunnel.inspect": () => ({ connected: true, tunnel: { id: "t-1", name: "boxpilot-testbox" }, routes: [{ hostname: "photos.example.org", appId: "immich", hostPort: 2283, publishedAt: "2026-10-01T00:00:00.000Z" }] }),
    // M47.6: the reads behind apps.usage, backups.coverage and space.reclaimable: Jellyfin busy, Nextcloud
    // never backed up, 2.5 GB the clean-up would free.
    "system.performance.inspect": () => ({ generatedAt: "2026-09-29T10:00:00.000Z", cpu: { model: "Intel N100", cores: 4, usagePercent: 12.4, perCore: [10, 14, 12, 13], load1: 0.42, load5: 0.5, load15: 0.61, loadPercent: 10 }, memory: { totalBytes: 16e9, usedBytes: 6e9, availableBytes: 10e9, usedPercent: 38 }, swap: { totalBytes: 2e9, usedBytes: 0, usedPercent: 0 }, uptimeSeconds: 86_400, temps: [], disks: [], statsAvailable: true, apps: [
      { id: "pi-hole", state: "running", running: true, cpuPercent: 1.2, memBytes: 120e6, containers: 1 },
      { id: "jellyfin", state: "running", running: true, cpuPercent: 48.6, memBytes: 1.3e9, containers: 2 },
      { id: "nextcloud", state: "exited", running: false, cpuPercent: 0, memBytes: 0, containers: 0 },
    ] }),
    "app.backup.protection": () => ({ available: true, generatedAt: "2026-09-29T10:00:00.000Z", apps: [
      { id: "pi-hole", name: "Pi-hole", protectable: true, backups: 3, newestAt: "2026-09-27T03:00:00.000Z" },
      { id: "jellyfin", name: "Jellyfin", protectable: false, backups: 0, newestAt: null },
      { id: "nextcloud", name: "Nextcloud", protectable: true, backups: 0, newestAt: null },
    ] }),
    "housekeeping.inspect": () => ({ generatedAt: "2026-09-29T10:00:00.000Z", categories: [
      { id: "boxpilot-versions", title: "Previous BoxPilot releases", items: 2, bytes: 410e6, humanBytes: "410 MB", detail: [], keeping: [], safe: true },
      { id: "docker-unused", title: "Docker images no app uses", items: 3, bytes: 2.1e9, humanBytes: "2.1 GB", detail: [], keeping: [], safe: true },
      { id: "restore-leftovers", title: "Unfinished restores", items: 1, bytes: 50e6, humanBytes: "50 MB", detail: [], keeping: [], safe: false, unavailable: "Recovery evidence. General cleanup cannot remove these folders." },
      { id: "job-logs", title: "Logs for jobs no longer listed", items: 0, bytes: 0, humanBytes: "0 B", detail: [], keeping: [], safe: true },
    ], totalBytes: 2.51e9, totalHumanBytes: "2.5 GB" }),
    "docker.disk.inspect": () => ({ available: true, rows: [
      { type: "Images", total: 12, active: 9, size: "6.2GB", reclaimable: "2.1GB (33%)" },
      { type: "Containers", total: 9, active: 8, size: "120MB", reclaimable: "0B (0%)" },
      { type: "Local Volumes", total: 7, active: 7, size: "3.4GB", reclaimable: "0B (0%)" },
      { type: "Build Cache", total: 0, active: 0, size: "0B", reclaimable: "0B" },
    ], logging: { configured: false, logDriver: null, maxSize: null, liveRestore: false } }),
    // M69: the reads behind the eight templates. A VM whose backup was never test-restored, a
    // stack and a container started outside BoxPilot, the blocker answering, a share whose folder is gone.
    "virtualization.inventory.inspect": () => ({ connected: true, error: null, domains: [
      { name: "dev-lab", state: "running", vcpus: 4, memoryKiB: 8 * 1024 ** 2, autostart: true, snapshotCount: 1, snapshots: [{ name: "before-upgrade", createdAt: "2026-09-20T08:00:00.000Z" }] },
      { name: "win11", state: "shut off", vcpus: 2, memoryKiB: 4 * 1024 ** 2, autostart: false, snapshotCount: 0, snapshots: [] },
    ] }),
    "compose.projects.inspect": () => ({ available: true, projects: [{ name: "old-wordpress", status: "exited(2)", configFiles: ["/opt/wordpress/docker-compose.yml"] }] }),
    "dns.blocker.verify": (parameters) => ({ address: parameters.address, answering: true, resolving: true, blocking: true, intercepted: false, control: { domain: "example.com" }, probe: { domain: "doubleclick.net" }, reason: null }),
    "dns.names.inspect": () => ({ available: true, reason: null, platform: { id: "pi-hole", label: "Pi-hole", running: true }, records: [{ address: "192.168.1.20", name: "jellyfin.lan" }], apps: [] }),
    "samba.diagnose": () => ({ ok: false, scope: "tailscale", checks: [
      { id: "running", state: "ok", title: "The file server is running", detail: "smbd is active.", hint: null, share: null },
      { id: "share.Media.path", state: "problem", title: "Media: the folder is missing", detail: "/mnt/media does not exist.", hint: "Mount the media drive, or point the share at another folder on the Storage page.", share: "Media" },
    ] }),
    // M40: the runner's processors, set at each run as the root helper does (server/agents/cpu.mjs).
    "agents.runtime.cpu": (parameters) => ({ processors: parameters.processors, background: parameters.background, quotaPercent: parameters.processors * 100, perSecond: `${parameters.processors}s`, resetAt: parameters.processors > parameters.background ? "2026-09-29T10:30:00.000Z" : null }),
  };
}

export async function createAgentsHarness({ limits = {}, runnerOptions = {}, serviceOptions = {}, start = new Date(2026, 8, 29, 10, 0, 0) } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-agents-"));
  const clock = { at: start.getTime() };
  const now = () => new Date(clock.at);
  const state = createStateStore({ stateDirectory: directory, now });
  const store = createAgentStore({ databasePath: state.databasePath, now });
  const accounts = {};
  accounts.owner = state.consumeBootstrapToken(state.createBootstrapToken().token, { username: "owner", passwordHash: "x" });
  accounts.operator = state.createOwnerAccount({ username: "operator", passwordHash: "x", role: "operator", createdBy: accounts.owner.id });
  accounts.viewer = state.createOwnerAccount({ username: "viewer", passwordHash: "x", role: "viewer", createdBy: accounts.owner.id });
  const caller = (role) => ({ id: accounts[role].id, role });

  const helperCalls = [];
  const helperAnswers = defaultHelperAnswers();
  const helper = {
    request: async (operation, parameters) => {
      helperCalls.push({ operation, parameters });
      const answer = helperAnswers[operation];
      if (!answer) throw new Error(`no stub for ${operation}`);
      return answer(parameters);
    },
  };
  const snapshot = {
    host: { hostname: "testbox", operatingSystem: "Ubuntu 24.04.3 LTS", kernel: "6.8.0-50-generic", architecture: "x64", uptimeSeconds: 90_000 },
    compute: { cpuCount: 16, cpuModel: "Example 8-core processor", load1: 0.4, loadPercent: 3, totalMemoryBytes: 32e9, usedMemoryBytes: 8e9, memoryUsedPercent: 25 },
    network: { addresses: [{ interface: "eth0", address: "192.168.1.20" }], tailscale: { installed: true, connected: true, dnsName: "testbox.example.ts.net" } },
    services: [{ unit: "docker.service", active: "active" }],
    storage: { root: { usedPercent: 42, freeBytes: 400e9, totalBytes: 700e9 }, filesystems: { available: true, mounts: [] }, smart: { available: true, status: "ok", summary: { healthy: 2 } } },
    docker: { available: true, containers: [{ name: "portainer", image: "portainer/portainer-ce", state: "running", health: "none", app: null }, { name: "bp-jellyfin", image: "jellyfin/jellyfin", state: "running", health: "healthy", app: "jellyfin", composeProject: "bp-jellyfin" }] },
  };
  const inventory = { inspect: async () => snapshot };
  const told = [];
  const healthAlerts = { tell: async (entry) => { told.push(entry); return { key: entry.key, notified: true }; } };
  const knowledge = createKnowledgeIndex({
    registry, catalog: null, root: "/repo",
    readDirectory: async () => Object.keys(documents).filter((name) => name.startsWith("docs/")).map((name) => name.slice(5)),
    readText: async (file) => {
      const relative = path.relative("/repo", file).replaceAll("\\", "/");
      if (!(relative in documents)) throw new Error("missing");
      return documents[relative];
    },
  });
  const fetched = [];
  const newerListing = { value: [] };
  const service = createAgentService({
    state, store, registry, helper, inventory, knowledge, healthAlerts, now,
    // M69: the Overview's list on a server with Docker and the firewall done and nothing else.
    setupChecklist: async () => ({ items: [
      { id: "firewall", title: "Turn on the firewall with a profile", view: "firewall", optional: false, known: true, done: true, detail: "Profile home applied." },
      { id: "updates", title: "Install security updates automatically", view: "updates", optional: false, known: true, done: false, detail: "One switch on the Updates page keeps the operating system patched without you." },
      { id: "ups", title: "Protect against power cuts", view: "system", optional: true, known: true, done: false, detail: "Set up UPS monitoring." },
    ] }),
    // M47: Repair's scan, as a server with nothing to fix answers it; an operator's reads only for a run that may make them.
    repairScan: async ({ operatorReads }) => ({ findings: [], dismissed: [], jobs: [], counts: { critical: 0, warning: 0, info: 0 }, checkedAt: now().toISOString(), sourceStatus: operatorReads ? "ready" : "partial", unavailableChecks: operatorReads ? [] : ["USB history (needs an operator)"] }),
    redactor: createRedactor({ additionalLiterals: ["SENTINEL-LITERAL-9"] }),
    tokenPath: path.join(directory, "agents", "runner.token"),
    fetchJson: async (url) => { fetched.push(url); return url.includes("?author=") ? newerListing.value : { siblings: [{ rfilename: "Qwen3.6-4B-UD-Q4_K_XL.gguf" }, { rfilename: "mmproj-F16.gguf" }] }; },
    hostLoad: () => 0,
    limits,
    // The owner's machine (a Ryzen 7 7800X3D: 16 processors, 8 cores), whatever runs the tests: a
    // person's run gets 8 processors and threads, the background 4 (M40).
    processors: 16, physicalCoreCount: 8,
    ...serviceOptions,
  });

  const fake = await startFakeModel({});
  state.setSetting(agentsRuntimeKey, { ...defaultRuntimeSettings(), driver: "external", endpoint: fake.url });
  const client = createOpenAiClient({ loopbackOnly: true });
  const runtime = createRuntime({ client });
  const runnerId = randomUUID();
  const runner = createRunner({ api: directRunnerApi(service, runnerId), runtime, client, now: () => clock.at, options: runnerOptions });

  /** Hand out the next run and carry it out, as the runner would; null when nothing was handed out. */
  async function runNext() {
    const claim = await service.runnerNext(runnerId, { waitMs: 0 });
    if (!claim) return null;
    await runner.execute(claim);
    return service.getRun(caller("owner"), claim.run.id);
  }

  return {
    directory, state, store, service, fake, helper, helperCalls, helperAnswers, inventory, snapshot, told, fetched, newerListing, accounts, caller, runnerId, runner, runtime, client, runNext,
    now, advance: (ms) => { clock.at += ms; }, setTime: (date) => { clock.at = date.getTime(); },
    enable: () => service.saveModule(caller("owner"), { enabled: true }),
    close: async () => {
      await fake.close();
      await runtime.stop("test over");
      // Turning agents on writes the runner's key in the background; this one waits behind it, so nothing is written into the folder while it is removed.
      await service.ensureRunnerToken().catch(() => {});
      store.close();
      state.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
