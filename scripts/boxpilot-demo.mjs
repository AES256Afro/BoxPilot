#!/usr/bin/env node
/**
 * BoxPilot demo: the real web UI on top of fictional data, no Ubuntu host required.
 *
 *   npm run build && npm run demo        # then open http://127.0.0.1:8799
 *
 * Every answer comes from the fixtures below (host "homebox", owner "alex", an example
 * tailnet); nothing is read from or written to the machine running it. Mutations return
 * a staged job that never executes. Used for the README screenshots and for trying the
 * interface before installing.
 */
import { createHash } from "node:crypto";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { loadCatalog } from "../server/catalog/index.mjs";
import { adviseFirewall, profiles, protectedRules, riskyPorts, services, buildPlan } from "../server/firewall-profiles.mjs";
import { annotateDevices, parseLsblkTree, sharesFrom, volumeGroupsFrom } from "../server/storage-inventory.mjs";
import { cloudProviders } from "../server/backup-cloud.mjs";
import { ownCloudFolder } from "../server/server-identity.mjs";
import { buildChecklist } from "../server/setup-checklist.mjs";
import { assessDriveChecks } from "../server/drive-checks.mjs";
import { backupsDue, detectRemediations, dnsLeansOnThisServer, fingerprintOf } from "../server/remediations.mjs";
import { judgeResilience } from "../server/dns-resilience.mjs";
import { applyLedger } from "../server/repair-ledger.mjs";
import { setupProfiles } from "../server/setup-profiles.mjs";
import { productVersion } from "../server/version.mjs";
import { describeRuntimes } from "../server/runtimes.mjs";
import { describeOverview } from "../server/updates-overview.mjs";
import { cloudCopyGuide, externalItems, recoveryOrder } from "../server/recovery-kit.mjs";
import { securityHeaders } from "../server/security-headers.mjs";
import { databaseCopyReport, databaseCopyRule, describeDatabaseCopy, humanBytes } from "../server/housekeeping.mjs";
import { cleanupBounds, cleanupCategoryIds, cleanupParameters, journalVacuumArgs, planJournalFolder } from "../server/space-recovery.mjs";
import { validateParameters } from "../server/ops/registry.mjs";
import { keepsBackupData } from "../server/catalog/schema.mjs";
import { registry as operationRegistry } from "../server/ops/index.mjs";
import { createAgentsDemo } from "./demo-agents.mjs";
import { demoAuditRefusal, demoAuditWorld, demoSourceUpdates } from "./demo-audit.mjs";
import { demoRunRefusal, demoUpdateRun, demoUpdateWindow } from "./demo-update-window.mjs";
import { readWindow } from "../server/update-window.mjs";
import { demoTrafficRefusal, demoTrafficStatus } from "./demo-traffic.mjs";
import { powerOnGuidance } from "../server/power-on-guidance.mjs";
import { alertTriggers } from "../server/alert-triggers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const port = Number.parseInt(process.env.PORT ?? "8799", 10);
const GiB = 1024 ** 3;
const now = () => new Date();
const ago = (hours) => new Date(Date.now() - hours * 3600_000).toISOString();
const digest = (seed) => createHash("sha256").update(`demo:${seed}`).digest("hex");

// ---------- the fictional server ----------
/** The id its backups carry (server/server-identity.mjs). */
const demoServer = { id: "4d3f0a9b7c614e2d8f5b1a6c9e0d7f32", name: "homebox" };
const host = { hostname: "homebox", lan: "192.168.50.20", gateway: "192.168.50.1", tailnet: "homebox.tail0a1b.ts.net", tailscaleIp: "100.101.102.103", owner: "alex" };
const installed = { "open-webui": 8088, jellyfin: 8096, "pi-hole": 8084, immich: 2283, vaultwarden: 8222, "uptime-kuma": 3001, homepage: 3000, nextcloud: 8087, scrutiny: 8086, qbittorrent: 8095, ntfy: 8093, zulip: 8543, "pingvin-share": 3022 };
// Installed apps with no port of their own: the Cloudflare Tunnel app shares the host's network (M42).
const installedWithoutPorts = new Set(["cloudflared"]);
// Apps set to "Tailnet only": their web port is on 127.0.0.1 and Tailscale Serve publishes it at the
// same port. Only these are served (app.serve.inspect below): an app on the home network publishes
// on every address, and Serve beside it at the same port is the trap Dockge fell into on 2026-09-29, which
// the demo depicted for Immich and Vaultwarden until scripts/demo-fixtures.test.mjs looked.
// Zulip is tailnet only by default (M38): its address is the Serve one, which its phone apps need.
const tailnetOnly = new Set(["vaultwarden", "zulip"]);
const stats = { jellyfin: { cpuPercent: 3.2, memBytes: 412 * 1024 ** 2, containers: 1 }, "pi-hole": { cpuPercent: 0.4, memBytes: 96 * 1024 ** 2, containers: 2 }, immich: { cpuPercent: 6.1, memBytes: 1.4 * GiB, containers: 4 }, vaultwarden: { cpuPercent: 0.1, memBytes: 48 * 1024 ** 2, containers: 1 }, "uptime-kuma": { cpuPercent: 0.8, memBytes: 120 * 1024 ** 2, containers: 1 }, homepage: { cpuPercent: 0.2, memBytes: 70 * 1024 ** 2, containers: 1 }, nextcloud: { cpuPercent: 1.9, memBytes: 620 * 1024 ** 2, containers: 3 }, scrutiny: { cpuPercent: 0.3, memBytes: 110 * 1024 ** 2, containers: 1 }, zulip: { cpuPercent: 1.2, memBytes: 1.3 * GiB, containers: 5 } };

const lsblk = JSON.stringify({ blockdevices: [
  { path: "/dev/nvme0n1", kname: "nvme0n1", pkname: null, type: "disk", size: 1024209543168, fstype: null, model: "Example NVMe SSD 1TB", tran: "nvme", mountpoints: [null], ro: false, rm: false },
  { path: "/dev/nvme0n1p1", kname: "nvme0n1p1", pkname: "nvme0n1", type: "part", size: GiB, fstype: "vfat", uuid: "1A2B-3C4D", mountpoints: ["/boot/efi"], ro: false, rm: false },
  { path: "/dev/nvme0n1p2", kname: "nvme0n1p2", pkname: "nvme0n1", type: "part", size: 2 * GiB, fstype: "ext4", uuid: "0e8c1a0e-boot", mountpoints: ["/boot"], ro: false, rm: false },
  { path: "/dev/nvme0n1p3", kname: "nvme0n1p3", pkname: "nvme0n1", type: "part", size: 1020 * GiB, fstype: "LVM2_member", mountpoints: [null], ro: false, rm: false },
  { path: "/dev/mapper/ubuntu--vg-ubuntu--lv", kname: "dm-0", pkname: "nvme0n1p3", type: "lvm", size: 700 * GiB, fstype: "ext4", uuid: "5f2d-root", mountpoints: ["/"], ro: false, rm: false },
  { path: "/dev/mapper/ubuntu--vg-boxpilot--snap--20260821--0900--before--upgrade", kname: "dm-3", pkname: "nvme0n1p3", type: "lvm", size: 20 * GiB, fstype: "ext4", mountpoints: [null], ro: false, rm: false },
  { path: "/dev/sda", kname: "sda", pkname: null, type: "disk", size: 4000 * GiB, fstype: null, model: "Example USB HDD 4TB", tran: "usb", mountpoints: [null], ro: false, rm: true },
  { path: "/dev/sda1", kname: "sda1", pkname: "sda", type: "part", size: 4000 * GiB, fstype: "ext4", uuid: "77aa-media", label: "media", mountpoints: ["/mnt/media"], ro: false, rm: true },
  { path: "/dev/sdb", kname: "sdb", pkname: null, type: "disk", size: 2000 * GiB, fstype: null, model: "Example USB HDD 2TB", tran: "usb", mountpoints: [null], ro: false, rm: true },
  { path: "/dev/sdb1", kname: "sdb1", pkname: "sdb", type: "part", size: 2000 * GiB, fstype: "exfat", uuid: "6B3F-1D2A", label: "Backup", mountpoints: [null], ro: false, rm: true },
] });
const fstab = [
  { device: "UUID=5f2d-root", mountpoint: "/", fstype: "ext4", options: "defaults", managedName: null },
  { device: "UUID=77aa-media", mountpoint: "/mnt/media", fstype: "ext4", options: "defaults,nofail", managedName: "media" },
  { device: "//nas.local/Public", mountpoint: "/mnt/nas-public", fstype: "cifs", options: "credentials=/etc/boxpilot/secrets/share-nas-public.cred,uid=1000,gid=1000,nofail,_netdev,x-systemd.automount", managedName: "share-nas-public" },
];
const mounts = [
  { target: "/", source: "/dev/mapper/ubuntu--vg-ubuntu--lv", fstype: "ext4", sizeBytes: 700 * GiB, usedBytes: 212 * GiB, availableBytes: 488 * GiB },
  { target: "/mnt/media", source: "/dev/sda1", fstype: "ext4", sizeBytes: 4000 * GiB, usedBytes: 2710 * GiB, availableBytes: 1290 * GiB },
  { target: "/mnt/nas-public", source: "//nas.local/Public", fstype: "cifs", sizeBytes: 8000 * GiB, usedBytes: 3100 * GiB, availableBytes: 4900 * GiB },
];
const devices = annotateDevices(parseLsblkTree(lsblk));
const volumeGroups = volumeGroupsFrom(devices);
const storageOverview = {
  devices, mounts, fstab, volumeGroups,
  snapshots: volumeGroups.flatMap((group) => group.logicalVolumes.filter((volume) => volume.snapshot).map((volume) => ({ path: volume.path, name: volume.name, volumeGroup: group.name, sizeBytes: volume.sizeBytes, origin: "/dev/mapper/ubuntu--vg-ubuntu--lv", sizeGiB: 20, createdAt: ago(9), suffix: "before-upgrade" }))),
  shares: sharesFrom(fstab, mounts),
  tools: { cifs: true, nfs: true, smbclient: true, showmount: true },
};

const firewallReport = {
  installed: true, enabled: true, defaults: { incoming: "drop", outgoing: "accept", routed: "reject" },
  rules: [
    { action: "allow", protocol: "tcp", port: 22, app: null, direction: "in", interface: null, comment: "BoxPilot keeps SSH reachable", family: "both" },
    { action: "allow", protocol: "udp", port: 41641, app: null, direction: "in", interface: null, comment: "BoxPilot keeps Tailscale reachable", family: "both" },
    { action: "allow", protocol: "any", port: null, app: null, direction: "in", interface: "tailscale0", comment: "BoxPilot keeps the tailnet reachable", family: "v4" },
    { action: "allow", protocol: "tcp", port: 53, app: null, direction: "in", interface: null, comment: "BoxPilot service: DNS server", family: "both" },
    { action: "allow", protocol: "udp", port: 53, app: null, direction: "in", interface: null, comment: "BoxPilot service: DNS server", family: "both" },
    { action: "allow", protocol: "tcp", port: 8096, app: null, direction: "in", interface: null, comment: "BoxPilot service: Jellyfin", family: "both" },
    { action: "allow", protocol: "tcp", port: 5432, app: null, direction: "in", interface: null, comment: "postgres for the laptop", family: "v4" },
  ],
};
const firewallProfile = { id: "home-server", services: ["dns", "jellyfin"], sshRateLimit: true, appliedAt: ago(30) };
const listeners = [{ protocol: "tcp", address: "0.0.0.0", port: 2283, scope: "wildcard" }, { protocol: "tcp", address: "0.0.0.0", port: 5432, scope: "wildcard" }];
const fail2ban = { installed: true, running: true, configured: true, config: { managed: true, maxRetry: 5, findTimeMinutes: 10, banTimeMinutes: 60, ignoreLan: true, ignore: ["127.0.0.1/8", "::1", "100.64.0.0/10", "192.168.50.0/24"], sshd: true }, currentlyBanned: 1, totalBanned: 14 };

// Power (M39): a short outage last night, which the UPS rode out, and an earlier one that ran the
// battery down, so the server shut itself down and came back when the mains did. Fictional.
const powerEvents = () => [
  { at: ago(9.9), event: "on-mains", charge: 97, runtime: 2310 },
  { at: ago(9.97), event: "on-battery", charge: 100, runtime: 2460 },
  { at: ago(76), event: "started" },
  { at: ago(77.2), event: "power-off" },
  { at: ago(77.21), event: "apps-stopped", containers: 9, drives: 1, busy: 0 },
  { at: ago(77.22), event: "shutdown", charge: 18, runtime: 290 },
  { at: ago(77.22), event: "low-battery", charge: 18, runtime: 290 },
  { at: ago(77.8), event: "on-battery", charge: 100, runtime: 2460 },
  { at: ago(24 * 20), event: "watching", charge: 100, runtime: 2460 },
];
const powerPolicy = { shutdownAtLowBattery: true, lowBatteryPercent: 20, lowRuntimeSeconds: 300, preparationSeconds: 60, configuredAt: ago(24 * 20) };
const upsReading = { installed: true, configured: true, available: true, state: "online", reason: "ok", deviceCount: 1, statusTokens: ["OL"], batteryChargePercent: 100, estimatedRuntimeSeconds: 2460, loadPercent: 18, lowBatteryPercent: 20, lowRuntimeSeconds: 300, source: "nut-localhost-fixed", boundary: { mutationPerformed: false, powerCommandAvailable: false, shutdownPolicyChanged: false, localhostOnly: true, remoteNetworkProbePerformed: false, browserTargetAccepted: false, rawOutputIncluded: false, deviceNameIncluded: false, serialIncluded: false } };

const inventory = () => ({
  generatedAt: now().toISOString(),
  host: { hostname: host.hostname, operatingSystem: "Ubuntu 24.04.3 LTS", kernel: "6.8.0-64-generic", architecture: "x64", uptimeSeconds: 19 * 86400 + 4 * 3600 },
  compute: { cpuCount: 8, cpuModel: "AMD Ryzen 5 5600G", load1: 0.84, load5: 0.71, load15: 0.66, loadPercent: 11, totalMemoryBytes: 32 * GiB, freeMemoryBytes: 21 * GiB, usedMemoryBytes: 11 * GiB, memoryUsedPercent: 34 },
  storage: {
    root: { totalBytes: 800 * GiB, usedBytes: 212 * GiB, freeBytes: 588 * GiB, usedPercent: 27 },
    filesystems: { available: true, mounts: [
      { target: "/", source: "/dev/mapper/ubuntu--vg-ubuntu--lv", filesystem: "ext4", totalBytes: 800 * GiB, usedBytes: 212 * GiB, availableBytes: 588 * GiB, usedPercent: 27, capacityState: "healthy", readOnly: false, optionNames: ["relatime", "rw"], errorEvidence: { supported: true, state: "healthy", errorsCount: 0, source: "ext4-sysfs-errors-count", reason: "ok" } },
      { target: "/mnt/media", source: "/dev/sda1", filesystem: "ext4", totalBytes: 4000 * GiB, usedBytes: 2710 * GiB, availableBytes: 1290 * GiB, usedPercent: 68, capacityState: "healthy", readOnly: false, optionNames: ["nofail", "relatime", "rw"], errorEvidence: { supported: true, state: "healthy", errorsCount: 0, source: "ext4-sysfs-errors-count", reason: "ok" } },
    ], summary: { healthy: 2, warning: 0, critical: 0, unavailable: 0 }, errors: { healthy: 2, critical: 0, unavailable: 0, unsupported: 0 } },
    // As lsblk lists them inside the web service's sandbox: partitions, and no device-mapper volume (M40).
    blockDevices: { available: true, devices: [
      { name: "/dev/nvme0n1", parent: null, type: "disk", filesystem: null, sizeBytes: 1024209543168, mountTargets: [], rotational: false, readOnly: false, transport: "nvme", model: "Example NVMe SSD 1TB" },
      { name: "/dev/nvme0n1p1", parent: "/dev/nvme0n1", type: "part", filesystem: "vfat", sizeBytes: 1 * GiB, mountTargets: ["/boot/efi"], rotational: false, readOnly: false, transport: "nvme", model: null },
      { name: "/dev/nvme0n1p2", parent: "/dev/nvme0n1", type: "part", filesystem: "ext4", sizeBytes: 2 * GiB, mountTargets: ["/boot"], rotational: false, readOnly: false, transport: "nvme", model: null },
      { name: "/dev/nvme0n1p3", parent: "/dev/nvme0n1", type: "part", filesystem: "LVM2_member", sizeBytes: 950 * GiB, mountTargets: [], rotational: false, readOnly: false, transport: "nvme", model: null },
      { name: "/dev/sda", parent: null, type: "disk", filesystem: null, sizeBytes: 4000 * GiB, mountTargets: [], rotational: true, readOnly: false, transport: "usb", model: "Example USB HDD 4TB" },
      { name: "/dev/sda1", parent: "/dev/sda", type: "part", filesystem: "ext4", sizeBytes: 4000 * GiB, mountTargets: ["/mnt/media"], rotational: true, readOnly: false, transport: "usb", model: null },
    ] },
    smart: { available: true, status: "healthy", reason: "fixed-root-scan", generatedAt: ago(2), stale: false, disks: [{ device: "/dev/nvme0n1", health: "healthy", passed: true, temperatureCelsius: 41, powerOnHours: 6120, percentageUsed: 3, mediaErrors: 0, unsafeShutdowns: 2, selfTest: { latest: { kind: "short", result: "passed", hours: 6100 }, running: null } }, { device: "/dev/sda", health: "healthy", passed: true, temperatureCelsius: 36, powerOnHours: 14800, percentageUsed: null, mediaErrors: 0, unsafeShutdowns: 0, reason: "ok", transport: "usb", deviceType: "sat", readAt: ago(2) },
      // A data drive that spins down: the scan leaves it asleep and keeps what it last said (M36).
      { device: "/dev/sdb", health: "unavailable", passed: null, temperatureCelsius: null, powerOnHours: null, percentageUsed: null, mediaErrors: null, unsafeShutdowns: null, reason: "asleep", transport: "sata", deviceType: "auto", lastHealth: "healthy", lastReadAt: ago(26) }] },
  },
  maintenance: { system: { available: true, state: "running", failedServiceCount: 0, failedServiceCountTruncated: false }, reboot: { available: true, required: false }, packageManager: { available: true, state: "ready", pendingUpdateFragments: 0, countTruncated: false }, aptMetadata: { available: true, state: "current", updatedAt: ago(5), ageHours: 5 }, automaticSecurityUpdates: { available: true, state: "enabled-active", enabled: true, active: true } },
  power: { ups: upsReading, events: powerEvents().slice(0, 20), eventsAvailable: "yes", policy: powerPolicy },
  network: { addresses: [{ interface: "eno1", address: host.lan, cidr: `${host.lan}/24` }, { interface: "tailscale0", address: host.tailscaleIp, cidr: `${host.tailscaleIp}/32` }], tailscale: { installed: true, connected: true, dnsName: host.tailnet } },
  services: [{ unit: "boxpilot.service", load: "loaded", active: "active", sub: "running", enabled: "enabled" }, { unit: "boxpilot-helper.service", load: "loaded", active: "active", sub: "running", enabled: "enabled" }, { unit: "docker.service", load: "loaded", active: "active", sub: "running", enabled: "enabled" }, { unit: "tailscaled.service", load: "loaded", active: "active", sub: "running", enabled: "enabled" }],
  docker: { available: true, containers: Object.keys(installed).map((id) => ({ id: id.slice(0, 6), name: `bp-${id}`, image: `${id}:latest`, state: "running", status: "Up 19 days", health: "healthy", ports: `${host.lan}:${installed[id]}`, networks: `bp-${id}_default` })), images: [], networks: [], volumes: [], projects: [] },
});

const topology = () => ({
  generatedAt: now().toISOString(),
  collectors: { addresses: true, routes: true, resolvers: true, listeners: true, tailscale: true, neighbors: true },
  addresses: [{ interface: "eno1", address: host.lan, cidr: `${host.lan}/24` }],
  eligibleLanAddresses: [{ interface: "eno1", address: host.lan, cidr: `${host.lan}/24` }],
  defaultRoutes: [{ gateway: host.gateway, interface: "eno1", protocol: "dhcp" }],
  resolverLinks: [], defaultResolvers: ["127.0.0.53"],
  tailscale: { connected: true, dnsName: host.tailnet, address: host.tailscaleIp, resolverPresent: true, defaultDnsObserved: false, overrideState: "split-resolver", exitNodeAdvertised: true, advertisedRoutes: ["192.168.50.0/24"], approvedRoutes: ["192.168.50.0/24"], lanSubnets: ["192.168.50.0/24"] },
  dnsListeners: [{ protocol: "udp", address: host.lan, port: 53, scope: "address", interface: "eno1" }, { protocol: "tcp", address: "127.0.0.53", port: 53, scope: "loopback", interface: null }],
  devices: [
    { address: host.gateway, mac: "02:00:00:aa:00:01", interface: "eno1", state: "REACHABLE" },
    { address: "192.168.50.30", mac: "02:00:00:aa:00:30", interface: "eno1", state: "REACHABLE" },
    { address: "192.168.50.41", mac: "02:00:00:aa:00:41", interface: "eno1", state: "STALE" },
    { address: "192.168.50.77", mac: "02:00:00:aa:00:77", interface: "eno1", state: "REACHABLE" },
  ],
  routerCatalog: [], mutationSupported: false,
});

const jobs = [
  { id: "d1", type: "op:apt.upgrade", title: "Install all updates", state: "completed", risk: "medium", error: null, result: null, createdAt: ago(3), steps: [], approvals: [] },
  { id: "d2", type: "op:storage.lvm.snapshot.create", title: "Take a snapshot", state: "completed", risk: "medium", error: null, result: null, createdAt: ago(9), steps: [], approvals: [] },
  { id: "d3", type: "op:backup.cloud.sync", title: "Mirror local backups to the cloud destination", state: "completed", risk: "medium", error: null, result: null, createdAt: ago(26), steps: [], approvals: [] },
  { id: "d4", type: "op:app.update", title: "Update application", state: "completed", risk: "medium", error: null, result: null, createdAt: ago(50), steps: [], approvals: [] },
  // The three jobs the Update night flow's last run left behind, one per step.
  { id: "j1", type: "op:host.snapshot.create", title: "Create a machine snapshot", state: "completed", risk: "medium", error: null, result: null, createdAt: ago(30), steps: [], approvals: [] },
  { id: "j2", type: "op:apt.refresh", title: "Refresh package lists", state: "completed", risk: "low", error: null, result: null, createdAt: ago(30), steps: [], approvals: [] },
  { id: "j3", type: "op:apt.upgrade", title: "Install package updates", state: "completed", risk: "medium", error: null, result: null, createdAt: ago(30), steps: [], approvals: [] },
  // Nights of app backups and one restore drill, each naming its app the way app.backup records it:
  // what Ops' backup matrix reads (M33.3). Kept after the others, whose order the trouble world uses.
  ...[["jellyfin", 11], ["pi-hole", 12], ["open-webui", 5], ["jellyfin", 35], ["pi-hole", 36], ["jellyfin", 59], ["pi-hole", 60], ["jellyfin", 83]].map(([id, hours], index) => ({
    id: `b${index + 1}`, type: "op:app.backup", title: "Back up application data", state: "completed", risk: "medium", error: null, result: null,
    parameters: { id, keep: 5 }, createdAt: ago(hours), updatedAt: ago(hours - 0.05), steps: [], approvals: [],
  })),
  { id: "v1", type: "op:app.backup.verify", title: "Rehearse restoring a backup", state: "completed", risk: "medium", error: null, result: null, parameters: { id: "jellyfin" }, createdAt: ago(10.5), updatedAt: ago(10.4), steps: [], approvals: [] },
];
// What each job's terminal would have shown; the demo serves it from /jobs/:id/output like the product.
const jobOutputs = {
  j1: "Snapshotting boxpilot state...\nApps: 8 included, project files and backups packed\nWrote machine-snapshot-20260826T030004Z-c9d0e1f2.tar.gz (41.2 MiB)\nChecksum recorded; snapshot verified readable.\n",
  j2: "Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease\nGet:2 http://archive.ubuntu.com/ubuntu noble-updates InRelease [126 kB]\nGet:3 http://security.ubuntu.com/ubuntu noble-security InRelease [126 kB]\nFetched 252 kB in 1s (198 kB/s)\nReading package lists...\n4 packages can be upgraded.\n",
  j3: "Reading package lists...\nBuilding dependency tree...\nThe following upgrades will be installed:\n  openssl curl libcurl4t64 tailscale\nUnpacking openssl (3.0.13-0ubuntu3.6) over (3.0.13-0ubuntu3.5)...\nSetting up openssl (3.0.13-0ubuntu3.6)...\nProcessing triggers for man-db...\nScanning for services running old libraries...\nRestarted: cron.service\nAll updates installed.\n",
  d1: "Reading package lists...\nAll packages are up to date.\n",
  d2: "Creating LVM snapshot boxpilot-pre-change...\n  Logical volume \"boxpilot-pre-change\" created.\nSnapshot ready; changes can be rolled back from the Storage page.\n",
  d3: "Mirroring local backups to boxpilot:homebox-backups/homebox\nTransferred: 58.1 MiB, 3 files, no errors\n",
  d4: "Pulling image for the new version...\nRecreating container...\nHealthy after 6s; previous image kept for rollback.\n",
};
const backups = [
  { id: "10000000-0000-4000-8000-000000000003", applicationId: "boxpilot-controller", destination: "local-managed", checksumSha256: digest("c"), sizeBytes: 6 * 1024 ** 2, downtimeMs: 0, restoreDrill: { passed: true }, createdAt: ago(3) },
  { id: "10000000-0000-4000-8000-000000000002", applicationId: "boxpilot-controller", destination: "local-managed", checksumSha256: digest("b"), sizeBytes: 6 * 1024 ** 2, downtimeMs: 0, restoreDrill: { passed: true }, createdAt: ago(27) },
  { id: "10000000-0000-4000-8000-000000000001", applicationId: "boxpilot-controller", destination: "local-managed", checksumSha256: digest("a"), sizeBytes: 5 * 1024 ** 2, downtimeMs: 0, restoreDrill: { passed: true }, createdAt: ago(51) },
];
const machineState = {
  snapshots: [
    { artifact: "machine-snapshot-20260821T020000Z-a1b2c3d4.tar.gz", sizeBytes: 41 * 1024 ** 2, checksumSha256: digest("d"), createdAt: ago(20), contents: { apps: Object.keys(installed).map((id) => ({ id, installed: true, projectFiles: 3, backups: ({ vaultwarden: 4, immich: 2, jellyfin: 2, homepage: 1 })[id] ?? 0 })), vms: { domains: ["dev-lab"] } } },
    { artifact: "machine-snapshot-20260814T020000Z-e5f6a7b8.tar.gz", sizeBytes: 39 * 1024 ** 2, checksumSha256: digest("e"), createdAt: ago(188), contents: { apps: Object.keys(installed).slice(0, 6).map((id) => ({ id, installed: true, projectFiles: 3, backups: ({ vaultwarden: 3, jellyfin: 1 })[id] ?? 0 })), vms: { domains: [] } } },
  ],
  keep: 3,
  sync: { destination: "/mnt/boxpilot/backup/boxpilot-local-mirror", mount: { mounted: true, freeBytes: 1290 * GiB }, lastSync: { completedAt: ago(20), copiedCount: 12 } },
};

// Exported so a test can hold these to the operations the interface actually calls: a page whose
// operation has no fixture here gets `{}` from the demo, and an empty object is exactly the shape
// that breaks code expecting a field — which is how three crashes reached a real server.
/**
 * The database copies updates took (M36): three the owner made by hand one August evening, from
 * before the secret scrub, and one per update since. Answered with the rule the page asks for, so
 * changing it in the demo changes the list as it would on a server.
 */
function demoDatabaseCopies(parameters = {}) {
  const stamp = (hours) => new Date(Date.now() - hours * 3600_000).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const made = [["1.121.0", 24 * 44 + 0.6, 38], ["1.121.0", 24 * 44 + 0.4, 38], ["1.121.0", 24 * 44, 38], ["1.126.0", 24 * 21, 41], ["1.131.0", 24 * 1.6, 44], ["1.132.0", 24 * 1.4, 44], ["1.136.0", 30, 46], ["1.137.0", 20, 46]];
  const copies = made.map(([version, hours, mebibytes]) => describeDatabaseCopy(`boxpilot-rollback-${version}-${stamp(hours)}.sqlite3`, { bytes: mebibytes * 1024 ** 2, mtimeMs: Date.now() - hours * 3600_000 }));
  let rule;
  try { rule = databaseCopyRule(parameters); } catch { rule = databaseCopyRule(); }
  return databaseCopyReport(copies, { rule, now: Date.now(), directory: "/var/lib/boxpilot" });
}

/*
 * Where the disk space went, and a cleanup preview that follows the bounds asked for (M30.8): a
 * journal of 1.4 GiB in weekly archives, a month of job logs, APT's cache after an upgrade, and the
 * images an update left dangling. The journal half is planned by the product's own vacuum model.
 */
const demoMachineId = "0123456789abcdef0123456789abcdef";
const demoJournalFolder = `/var/log/journal/${demoMachineId}`;
const demoJournalFiles = () => {
  const hex = (value, width) => BigInt(Math.round(value)).toString(16).padStart(width, "0");
  const archived = Array.from({ length: 12 }, (_, index) => {
    const startedMs = Date.now() - (12 - index) * 7 * 86_400_000;
    return { name: `system@${"a".repeat(32)}-${hex(index * 50_000 + 1, 16)}-${hex(startedMs * 1000, 16)}.journal`, bytes: 112 * 1024 ** 2 };
  });
  return [...archived, { name: "system.journal", bytes: 64 * 1024 ** 2 }, { name: "user-1000.journal", bytes: 8 * 1024 ** 2 }];
};
const demoJobLogs = [
  ...Array.from({ length: 9 }, (_, index) => ({ id: `0b1c2d3e-0000-4000-8000-00000000000${index}`, days: 20 + index * 4, bytes: (120 + index * 30) * 1024, state: "completed" })),
  ...Array.from({ length: 5 }, (_, index) => ({ id: `0b1c2d3e-0000-4000-8000-00000000001${index}`, days: 2 + index * 2, bytes: 90 * 1024, state: "completed" })),
  { id: "0b1c2d3e-0000-4000-8000-000000000020", days: 16, bytes: 640 * 1024, state: "failed" },
];
const demoAptFiles = [["linux-image-6.8.0-45-generic_6.8.0-45.45_amd64.deb", 14.6], ["linux-modules-6.8.0-45-generic_6.8.0-45.45_amd64.deb", 38.2], ["docker-ce_5%3a28.0.0-1~ubuntu.24.04~noble_amd64.deb", 27.4], ["containerd.io_1.7.25-1_amd64.deb", 30.1], ["openssl_3.0.13-0ubuntu3.4_amd64.deb", 1.6]].map(([name, mebibytes]) => ({ what: `/var/cache/apt/archives/${name}`, bytes: Math.round(mebibytes * 1024 ** 2) }))
  .concat([{ what: "/var/cache/apt/pkgcache.bin", bytes: 46 * 1024 ** 2 }, { what: "/var/cache/apt/srcpkgcache.bin", bytes: 45 * 1024 ** 2 }]);
const demoDangling = [{ what: "sha256:5f1e0c2b9a7d", bytes: 412_000_000 }, { what: "sha256:9c3a71d40e28", bytes: 188_000_000 }];

function demoSpaceInspect() {
  const journal = demoJournalFiles();
  const sum = (list) => list.reduce((total, entry) => total + entry.bytes, 0);
  const active = journal.filter((file) => !file.name.includes("@"));
  const logs = (filter) => { const list = demoJobLogs.filter(filter); return { count: list.length, bytes: sum(list) }; };
  const measured = (entry) => ({ ...entry, available: true, unavailable: null, humanBytes: humanBytes(entry.bytes) });
  return {
    generatedAt: now().toISOString(),
    categories: [
      measured({ id: "journal", title: "System journal", path: "/var/log/journal", bytes: sum(journal), inodes: journal.length + 1, filesystem: "2049",
        detail: { journaldReportedBytes: Math.round(sum(journal) / (0.1 * GiB)) * 0.1 * GiB, folders: 1, activeFiles: active.length, activeBytes: sum(active), archivedFiles: journal.length - active.length, archivedBytes: sum(journal) - sum(active) } }),
      measured({ id: "job-logs", title: "BoxPilot job logs", path: "/run/boxpilot/job-logs", bytes: sum(demoJobLogs), inodes: demoJobLogs.length, filesystem: "26",
        detail: { retentionDays: cleanupBounds.jobLogDefaultDays, active: logs(() => false), "past-retention": logs((log) => log.state === "completed" && log.days > 14), completed: logs((log) => log.state === "completed" && log.days <= 14), failed: logs((log) => log.state === "failed"), unlisted: logs(() => false) } }),
      measured({ id: "apt-cache", title: "APT download cache", path: "/var/cache/apt", bytes: sum(demoAptFiles) + 4096 * 6, inodes: demoAptFiles.length + 6, filesystem: "2049",
        detail: { cleanableFiles: demoAptFiles.length, cleanableBytes: sum(demoAptFiles), packages: demoAptFiles.filter((file) => file.what.endsWith(".deb")).length } }),
      measured({ id: "docker", title: "Docker", path: "/var/lib/docker", bytes: 14_184_000_000, inodes: null, filesystem: "2049",
        detail: { rows: [
          { type: "Images", total: 22, active: 14, bytes: 10_100_000_000, reclaimableBytes: 1_180_000_000, reclaimablePercent: 11 },
          { type: "Containers", total: 14, active: 13, bytes: 644_000_000, reclaimableBytes: 12_300_000, reclaimablePercent: 1 },
          { type: "Local Volumes", total: 9, active: 9, bytes: 3_440_000_000, reclaimableBytes: 0, reclaimablePercent: 0 },
          { type: "Build Cache", total: 0, active: 0, bytes: 0, reclaimableBytes: 0, reclaimablePercent: null },
        ], danglingImages: { count: demoDangling.length, bytes: sum(demoDangling), usedByContainers: 0 } } }),
      measured({ id: "backups", title: "Local backups", path: "/var/lib/boxpilot-managed/backups/catalog", bytes: 21.4 * GiB, inodes: 412, filesystem: "2049",
        detail: { roots: [
          { id: "application", title: "Application backups", path: "/var/lib/boxpilot-managed/backups/catalog", bytes: 19.8 * GiB, inodes: 380, files: 352, retention: "Each backup keeps the newest copies of its own kind. Reclaim disk space offers those beyond the newest 3 of each kind, keeping any a machine snapshot restores from.", beyondNewest: { count: 5, bytes: 780 * 1024 ** 2, keepsPerKind: 3 } },
          { id: "database", title: "BoxPilot database backups", path: "/var/lib/boxpilot-managed/backups/boxpilot-controller", bytes: 1.6 * GiB, inodes: 32, files: 30, retention: "Each new backup keeps the newest 10 local copies." },
          { id: "machine-snapshots", title: "Machine snapshots", path: "/var/lib/boxpilot-managed/machine-snapshots", bytes: null, inodes: null, files: null, retention: "Each new snapshot keeps the newest 3.", unavailable: "Not created yet" },
        ] } }),
    ],
    filesystems: [
      { key: "2049", path: "/var/log/journal", freeBytes: 411 * GiB, totalBytes: 492 * GiB, freeInodes: 30_412_000, totalInodes: 32_768_000, categories: ["journal", "apt-cache", "docker", "backups"] },
      { key: "26", path: "/run/boxpilot/job-logs", freeBytes: 3.1 * GiB, totalBytes: 3.2 * GiB, freeInodes: 812_000, totalInodes: 813_000, categories: ["job-logs"] },
    ],
  };
}

/** The keys one account accepts (M63), as userKeysList answers; the counts match users.inspect's. */
function demoAccountKeys(username) {
  const keys = {
    [host.owner]: [
      { type: "ssh-ed25519", fingerprint: "SHA256:ExampleLaptopKeyExampleLaptopKeyExampleLapt", comment: `${host.owner}@laptop`, options: false },
      { type: "ecdsa-sha2-nistp256", fingerprint: "SHA256:ExamplePhoneKey0ExamplePhoneKey0ExamplePhon", comment: "phone", options: true },
    ],
    sam: [{ type: "ssh-ed25519", fingerprint: "SHA256:ExampleSamDesk00ExampleSamDesk00ExampleSamD", comment: "sam@desk", options: false }],
  };
  return { username, keys: keys[username] ?? [], otherLines: 0 };
}

/** The preview for the bounds asked for, as space.cleanup.preview answers; bounds it would refuse fall back to the defaults. */
function demoSpacePlan(parameters = {}) {
  const asked = validateParameters(cleanupParameters, parameters, "Disk-space cleanup") ? { categories: ["journal", "job-logs", "apt-cache"], journalMaxAgeDays: 30 } : parameters;
  const bounds = { journalMaxBytes: asked.journalMaxBytes ?? null, journalMaxAgeDays: asked.journalMaxAgeDays ?? null, jobLogRetentionDays: asked.jobLogRetentionDays ?? cleanupBounds.jobLogDefaultDays };
  const sum = (list) => list.reduce((total, entry) => total + entry.bytes, 0);
  const plans = {
    journal: () => {
      const planned = planJournalFolder(demoJournalFiles(), { maxBytes: bounds.journalMaxBytes, maxAgeDays: bounds.journalMaxAgeDays, now: Date.now() });
      const limits = [bounds.journalMaxBytes !== null ? `each journal folder is within ${humanBytes(bounds.journalMaxBytes)}` : null, bounds.journalMaxAgeDays !== null ? `no archived file starts more than ${bounds.journalMaxAgeDays} days ago` : null].filter(Boolean);
      return { bound: `Archived journal files, oldest first, until ${limits.join(" and ")} (journalctl ${journalVacuumArgs({ maxBytes: bounds.journalMaxBytes, maxAgeDays: bounds.journalMaxAgeDays }).join(" ")}).`,
        bytes: sum(planned.remove), inodes: planned.remove.length,
        items: planned.remove.map((file) => ({ what: `${demoJournalFolder}/${file.name}`, bytes: file.bytes, at: new Date(file.realtimeUs / 1000).toISOString() })), more: 0,
        keeping: [`${planned.activeFiles} active journal files (${humanBytes(planned.activeBytes)}), which journald is writing and never deletes`, ...(planned.kept.length ? [`${planned.kept.length} archived files within the bound (${humanBytes(sum(planned.kept))})`] : [])] };
    },
    "job-logs": () => {
      const remove = demoJobLogs.filter((log) => log.state === "completed" && log.days > bounds.jobLogRetentionDays);
      const newer = demoJobLogs.filter((log) => log.state === "completed" && log.days <= bounds.jobLogRetentionDays);
      return { bound: `Logs of completed jobs last written more than ${bounds.jobLogRetentionDays} days ago.`, bytes: sum(remove), inodes: remove.length,
        items: remove.map((log) => ({ what: `${log.id}.log`, bytes: log.bytes, at: ago(log.days * 24), detail: "Activity keeps the end of its output" })), more: 0,
        keeping: ["1 log of failed or canceled jobs, the record of what went wrong (640.0 KiB)", ...(newer.length ? [`${newer.length} completed jobs' logs newer than ${bounds.jobLogRetentionDays} days (${humanBytes(sum(newer))})`] : [])] };
    },
    "apt-cache": () => ({ bound: "Downloaded package files and APT's rebuildable package cache (apt-get clean).", bytes: sum(demoAptFiles), inodes: demoAptFiles.length, items: demoAptFiles, more: 0, keeping: ["The package lists, so the next install only downloads its own packages"] }),
    "docker-dangling": () => ({ bound: "Dangling images no container uses (docker image prune, without --all).", bytes: sum(demoDangling), inodes: null, items: demoDangling, more: 0, keeping: ["Every tagged image, every container, every volume, and the build cache", "Sizes are Docker's; layers an image shares with a kept one are not freed"] }),
  };
  const titles = { journal: "System journal", "job-logs": "BoxPilot job logs", "apt-cache": "APT download cache", "docker-dangling": "Dangling Docker images" };
  const categories = cleanupCategoryIds.filter((id) => asked.categories.includes(id)).map((id) => { const planned = plans[id](); return { id, title: titles[id], available: true, unavailable: null, ...planned, humanBytes: humanBytes(planned.bytes) }; });
  const totalBytes = sum(categories);
  return { generatedAt: now().toISOString(), bounds, categories, totalBytes, totalHumanBytes: humanBytes(totalBytes), totalInodes: categories.reduce((total, category) => total + (category.inodes ?? 0), 0) };
}

/** The room the app backups take (ADR-026), and what a number typed on the Backups page would delete of it. */
// App, size of one backup, then how many the drive and this server hold: nightly ones and those before a change.
// This server's are the counts app.backup.protection gives.
const demoBackupHeld = [
  ["immich", 1.9 * GiB, [112, 6], [2, 0]], ["jellyfin", 0.62 * GiB, [96, 9], [5, 4]], ["open-webui", 0.9 * GiB, [34, 2], [1, 0]], ["pi-hole", 0.02 * GiB, [88, 4], [4, 0]],
];
const demoBackupLimits = { server: 5, drive: 0, warnGib: 100 };
const demoBackupUsage = () => ({
  measuredAt: ago(0.1), all: demoBackupLimits, defaults: { server: 5, drive: 0, warnGib: 0 }, alwaysKept: 3,
  ranges: { server: [3, 30], drive: [3, 1000], warnGib: [1, 100_000] },
  places: {
    server: { answered: true, reason: null, freeBytes: 412 * GiB, totalBytes: 916 * GiB },
    drive: { answered: true, reason: null, freeBytes: 61 * GiB, totalBytes: 916 * GiB, addedPerDayBytes: Math.round(3.4 * GiB), fullInDays: 17 },
  },
  apps: demoBackupHeld.map(([id, bytes, drive, server]) => {
    const held = ([copies, beforeChange]) => ({ copies, beforeChange, bytes: Math.round(bytes * (copies + beforeChange)), over: bytes * (copies + beforeChange) > demoBackupLimits.warnGib * GiB });
    return { id, limits: { ...demoBackupLimits, own: false }, server: held(server), drive: held(drive) };
  }),
});
const demoOldBackups = ({ id, place }) => {
  const [, bytes, drive, server] = demoBackupHeld.find(([app]) => app === id) ?? demoBackupHeld[0];
  const [count] = place === "server" ? server : drive;
  return { id, place, archives: Array.from({ length: count }, (_, index) => {
    const createdAt = ago(24 * (count - index) - 16);
    return { artifact: `${createdAt.replace(/[-:]|\.\d+/g, "")}.tar.gz`, createdAt, sizeBytes: Math.round(bytes), beforeChange: false, keptBecause: index >= count - 5 ? (index >= count - 3 ? "newest" : "on-server") : null };
  }) };
};
const demoLimitsPreview = ({ id, server = 5, drive = 0 }) => {
  const going = demoBackupHeld.filter(([app]) => !id || app === id).flatMap(([app, bytes, onDrive, here]) => [["drive", onDrive[0], drive], ["server", here[0], server]]
    .filter(([, held, keep]) => keep > 0 && held > keep)
    .map(([place, held, keep]) => ({ place, id: app, copies: held - keep, bytes: Math.round(bytes * (held - keep)), oldestAt: ago(24 * held), newestAt: ago(24 * (keep + 1)) })));
  return { going, copies: going.reduce((sum, entry) => sum + entry.copies, 0), bytes: going.reduce((sum, entry) => sum + entry.bytes, 0), drive: { answered: true, reason: null } };
};

/**
 * The files on the two drives the demo mounts (ADR-027), as {name: [bytes, days since it changed,
 * what is in it]}: folders an app uses, BoxPilot's backups on the NAS, a folder too large to count
 * in time (`slow`), a drive's copy and the leftovers someone would delete.
 */
const jellyfinUses = (words) => ({ by: "app", words });
const demoDrives = {
  media: { mountpoint: "/mnt/media", source: "/dev/sda1", fstype: "ext4", sizeBytes: 4000 * GiB, freeBytes: 1290 * GiB, files: {
    films: { bytes: 1240 * GiB, days: 4, files: 812, blocked: jellyfinUses("Jellyfin uses this."), inside: { "Example Film (2019)": { bytes: 38 * GiB, days: 210, files: 3 }, "Another Film (2021)": { bytes: 24.5 * GiB, days: 96, files: 2 } } },
    series: { bytes: 610 * GiB, days: 1, files: 2304, blocked: jellyfinUses("Jellyfin uses this.") },
    "old-laptop-2019": { bytes: 412 * GiB, days: 1490, files: 184_220, inside: {
      Pictures: { bytes: 268 * GiB, days: 1502, files: 61_204 }, Documents: { bytes: 12.4 * GiB, days: 1490, files: 8_112 }, "Virtual Machines": { bytes: 118 * GiB, days: 1611, files: 14 }, Downloads: { bytes: 13.1 * GiB, days: 1495, files: 2_240 }, "disk-image.vhdx": { bytes: 0.5 * GiB, days: 1601, file: true } } },
    "copy-of-archive": { bytes: 268 * GiB, days: 38, files: 51_002, copyOf: "archive" },
    torrents: { bytes: 96 * GiB, days: 2, slow: true }, music: { bytes: 44 * GiB, days: 19, files: 9_480, blocked: jellyfinUses("Jellyfin uses this.") },
    "camera-sd-card.zip": { bytes: 29.7 * GiB, days: 402, file: true }, "notes.txt": { bytes: 4096, days: 800, file: true }, "lost+found": { bytes: 16_384, days: 1700, files: 0, blocked: { by: "filesystem", words: "The filesystem keeps this folder for repairs." } },
  } },
  "share-nas-public": { mountpoint: "/mnt/nas-public", source: "//nas.local/Public", fstype: "cifs", sizeBytes: 8000 * GiB, freeBytes: 4900 * GiB, files: {
    "boxpilot-local-mirror": { bytes: 653 * GiB, days: 0, files: 4_120, blocked: { by: "backups", words: "BoxPilot keeps its backups here. Delete old ones on the Backups page." } },
    "Family Videos": { bytes: 1420 * GiB, days: 61, slow: true }, "Phone Backup 2020": { bytes: 184 * GiB, days: 1980, files: 40_117 }, Scans: { bytes: 6.2 * GiB, days: 33, files: 911 },
  } },
};
const demoDrive = (name) => (Object.hasOwn(demoDrives, name) ? demoDrives[name] : demoDrives.media);
const demoFolder = (drive, folder = "") => String(folder).split("/").filter(Boolean).reduce((at, part) => ({ files: at.files?.[part]?.inside ?? {}, blocked: at.files?.[part]?.blocked ?? at.blocked ?? null }), { files: demoDrive(drive).files, blocked: null });
const demoFiles = ({ drive = "media", folder = "" }) => {
  const { mountpoint, source, fstype, sizeBytes, freeBytes } = demoDrive(drive);
  const { files, blocked } = demoFolder(drive, folder);
  return {
    drive: { name: drive, mountpoint, source, fstype, readOnly: false, sizeBytes, freeBytes }, folder, left: 0, more: false, finished: true, blocked, usesUnknown: null,
    entries: Object.entries(files).map(([name, item]) => ({ name, kind: item.file ? "file" : "folder", bytes: item.file ? item.bytes : null, modifiedAt: ago(24 * item.days), blocked: item.blocked ?? blocked })),
  };
};
const demoFileSizes = ({ drive = "media", folder = "", names = null }) => {
  const { files, blocked } = demoFolder(drive, folder);
  const wanted = Object.entries(files).filter(([name, item]) => (names ? names.includes(name) : !item.file));
  return { folder, usesUnknown: null, sizeBytes: demoDrive(drive).sizeBytes, freeBytes: demoDrive(drive).freeBytes,
    items: wanted.map(([name, item]) => ({ name, kind: item.file ? "file" : "folder", bytes: item.bytes, files: item.files ?? (item.slow ? 21_400 : 1), finished: !item.slow, blocked: item.blocked ?? blocked, copyOf: item.copyOf ?? null })) };
};
const demoFileTrash = ({ drive = "media" }) => ({
  readOnly: false, left: 0, sizeBytes: demoDrive(drive).sizeBytes, freeBytes: demoDrive(drive).freeBytes,
  items: drive !== "media" ? [] : [
    { id: "20260820T183000Z-1f0c22ab", name: "Windows.old", from: "old-laptop-2019/Windows.old", deletedAt: ago(26), kind: "folder", bytes: 31.2 * GiB, files: 118_400, finished: true, partly: false },
    { id: "20260817T090500Z-77aa10ce", name: "unsorted", from: "unsorted", deletedAt: ago(100), kind: "folder", bytes: 88 * GiB, files: 20_011, finished: false, partly: false },
  ],
});

export const inspections = {
  // The watchdog and Wake-on-LAN (M39): an AMD board whose watchdog Ubuntu does not load by itself,
  // and one wired port that can wake. The address is from the documentation range (RFC 7042).
  "power.hardware.inspect": {
    watchdog: { state: "loadable", usable: true, virtualization: "none", devices: [], driver: { name: "sp5100_tco", available: "module", loaded: false, blacklisted: true }, runtimeSeconds: 0, rebootSeconds: 600, managedByBoxPilot: false },
    wakeOnLan: { ethtool: true, ports: [{ name: "eno1", mac: "00:00:5e:00:53:01", driver: "r8169", up: true, supports: "pumbg", current: "d", supportsMagic: true, magicOn: false, linkFile: "/usr/lib/systemd/network/99-default.link", keptByBoxPilot: false }] },
    boardVendor: "ASUSTeK COMPUTER INC.",
  },
  // What Power off meets (system.poweroff.inspect): the media drive with Jellyfin on it and a
  // laptop on its share. Its USB disk is put to sleep before the power goes.
  "system.poweroff.inspect": {
    readAt: "2026-09-07T12:00:00Z",
    drives: [{ name: "media", mountpoint: "/mnt/media", mounted: true, connected: true, apps: ["bp-jellyfin"], shares: ["Media"], clients: ["192.168.1.40"], others: [], disks: [{ disk: "/dev/sda", health: "healthy", readAt: "2026-09-07T11:40:00Z", atPowerOff: "sleep" }] }],
  },
  "system.settings.inspect": {
    hostname: { static: host.hostname, live: host.hostname }, timezone: "UTC",
    timezones: ["UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Chicago", "America/Los_Angeles", "Asia/Tokyo", "Australia/Sydney"],
    locale: "en_US.UTF-8", locales: ["C.UTF-8", "en_US.UTF-8", "en_GB.UTF-8"], swappiness: 60,
    swap: [{ device: "/swap.img", type: "file", sizeKiB: 4 * 1024 ** 2, usedKiB: 0, priority: -2 }],
    memory: { memTotalKiB: 32 * 1024 ** 2, memAvailableKiB: 21 * 1024 ** 2, swapTotalKiB: 4 * 1024 ** 2, swapFreeKiB: 4 * 1024 ** 2 },
    fstrim: { active: "active", enabled: "enabled", nextRun: "Mon 2026-08-24 00:00:00 UTC" },
  },
  "controller.database.inspect": { checkedAt: "2026-09-07T12:00:00Z", status: "ready", checks: [{ id: "database-quick-check", title: "SQLite quick check", status: "pass", detail: "Core database structure passed SQLite quick_check", next: null }, { id: "database-core-tables", title: "Core BoxPilot tables", status: "pass", detail: "14 of 14 required backup tables present", next: null }] },
  "system.controller.inspect": { checkedAt: "2026-09-07T12:00:00Z", status: "warning", installedVersion: productVersion, checks: [{ id: "web-service", title: "Web service", status: "pass", detail: "active/running; restarts 0", next: null }, { id: "helper-service", title: "Root helper service", status: "pass", detail: "active/running; restarts 0", next: null }, { id: "free-space", title: "State filesystem free space", status: "warning", detail: "820 MiB available", next: "Review Storage and backup retention before removing data." }] },
  // The drive check tools (M26.3). Only a server missing them reads this, from Repair's "Review exact repair".
  "prerequisite.drive-tools.inspect": { tools: { smartctl: true, fsckExfat: true },
    packages: { exfatprogs: { installedVersion: "1.2.2-1build1", candidateVersion: "1.2.2-1build1" }, smartmontools: { installedVersion: "7.4-2build1", candidateVersion: "7.4-2build1" } },
    installed: true, missing: [], broken: [], candidatePackages: { exfatprogs: "1.2.2-1build1", smartmontools: "7.4-2build1" }, repairAvailable: false, source: "installed-tools", mutationPerformed: false, arbitraryPackageAccepted: false },
  "apt.health.inspect": { checkedAt: "2026-09-07T12:00:00Z", status: "needs-repair", repairAvailable: true, locks: { available: true, holders: [] }, audit: { ok: true, detail: "The following packages have been unpacked but not configured:\n example-tool" }, simulation: { ok: true, detail: "Conf example-tool (1.0 Ubuntu)" } },
  "apt.upgradable.inspect": { count: 7, securityCount: 4, rebootRequired: false, needrestartPresent: true, servicesNeedingRestart: [], upgradable: [
    { name: "openssl", suite: "noble-security", candidate: "3.0.13-0ubuntu3.6", installed: "3.0.13-0ubuntu3.5", architecture: "amd64", source: "security" },
    { name: "curl", suite: "noble-updates", candidate: "8.5.0-2ubuntu10.7", installed: "8.5.0-2ubuntu10.6", architecture: "amd64" },
    { name: "libcurl4t64", suite: "noble-updates", candidate: "8.5.0-2ubuntu10.7", installed: "8.5.0-2ubuntu10.6", architecture: "amd64" },
    ...["php8.3-cli", "php8.3-common", "php8.3-opcache"].map((name) => ({ name, suite: "noble-security", candidate: "8.3.6-0ubuntu0.24.04.9", installed: "8.3.6-0ubuntu0.24.04.8", architecture: "amd64", source: "php8.3" })),
    { name: "tailscale", suite: "stable", candidate: "1.92.1", installed: "1.90.4", architecture: "amd64" },
  ] },
  "apt.unattended.inspect": { installed: true, enabled: true, config: { updatePackageLists: "1", unattendedUpgrade: "1" } },
  "packages.curated.inspect": { packages: ["htop", "btop", "tmux", "git", "curl", "jq", "ncdu", "smartmontools", "restic", "nfs-common", "cifs-utils", "samba", "nut", "fail2ban", "rclone", "needrestart"].map((name) => ({ name, installed: ["htop", "git", "curl", "jq", "smartmontools", "cifs-utils", "samba", "nut", "fail2ban", "rclone"].includes(name), version: null })) },
  // A home server's units, as systemd lists them: BoxPilot's own and the services it leans on, and
  // the timers that keep the box tidy (M33.8: the Services page's reference picture).
  "service.list": { counts: { total: 20, active: 19, failed: 0 }, units: [
    { unit: "boxpilot.service", description: "BoxPilot", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: true },
    { unit: "boxpilot-helper.service", description: "BoxPilot root helper", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: true },
    { unit: "ssh.service", description: "OpenBSD Secure Shell server", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: true },
    { unit: "tailscaled.service", description: "Tailscale node agent", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: true },
    { unit: "docker.service", description: "Docker Application Container Engine", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "containerd.service", description: "containerd container runtime", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "cron.service", description: "Regular background program processing daemon", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "smartd.service", description: "Self Monitoring and Reporting Technology (SMART) Daemon", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "nut-monitor.service", description: "Network UPS Tools monitor", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "fail2ban.service", description: "Fail2Ban Service", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "ufw.service", description: "Uncomplicated firewall", load: "loaded", active: "active", sub: "exited", enabled: "enabled", guarded: "The firewall is turned on and off on the Firewall page", critical: false },
    { unit: "smbd.service", description: "Samba SMB Daemon", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "nfs-server.service", description: "NFS server and services", load: "loaded", active: "inactive", sub: "dead", enabled: "disabled", guarded: null, critical: false },
    { unit: "unattended-upgrades.service", description: "Unattended Upgrades Shutdown", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: false },
    { unit: "apt-daily.timer", description: "Daily apt download activities", load: "loaded", active: "active", sub: "waiting", enabled: "enabled", guarded: null, critical: false },
    { unit: "apt-daily-upgrade.timer", description: "Daily apt upgrade and clean activities", load: "loaded", active: "active", sub: "waiting", enabled: "enabled", guarded: null, critical: false },
    { unit: "fstrim.timer", description: "Discard unused filesystem blocks once a week", load: "loaded", active: "active", sub: "waiting", enabled: "enabled", guarded: null, critical: false },
    { unit: "logrotate.timer", description: "Daily rotation of log files", load: "loaded", active: "active", sub: "waiting", enabled: "enabled", guarded: null, critical: false },
    { unit: "e2scrub_all.timer", description: "Periodic ext4 Online Metadata Check for All Filesystems", load: "loaded", active: "active", sub: "waiting", enabled: "enabled", guarded: null, critical: false },
    { unit: "systemd-journald.service", description: "Journal Service", load: "loaded", active: "active", sub: "running", enabled: "static", guarded: null, critical: true },
  ] },
  // Vaultwarden, which is tailnet only, and an old entry for MinIO, which is not installed any more.
  // Zulip too (M38): tailnet only by default, at the address its phone apps need.
  "app.serve.inspect": { available: true, serves: [{ dnsName: host.tailnet, port: 8222, target: "http://127.0.0.1:8222" }, { dnsName: host.tailnet, port: 8543, target: "http://127.0.0.1:8543" }, { dnsName: host.tailnet, port: 9001, target: "http://127.0.0.1:9001" }] },
  "app.stats.inspect": { available: true, stats },
  "host.snapshot.inspect": machineState,
  // M91: kept backups of an app whose data was deleted, the database copies a restore can put back,
  // and the snapshots the cloud copy holds (one already here, one only in the bucket).
  "app.backups.counts": { available: true, counts: { vaultwarden: 4, immich: 2, jellyfin: 2, homepage: 1, paperless: 3 }, notInstalled: [{ id: "paperless", name: "Paperless-ngx", backups: 3, newestAt: ago(240) }] },
  "host.database.sources": { copies: [
    { kind: "backup", id: "4f1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", createdAt: ago(3), sizeBytes: 6 * 1024 ** 2, checksumSha256: digest("f") },
    { kind: "backup", id: "9a8b7c6d-5e4f-4a3b-9c1d-0e2f3a4b5c6d", createdAt: ago(27), sizeBytes: 6 * 1024 ** 2, checksumSha256: digest("a") },
  ] },
  "backup.cloud.snapshots": { snapshots: [
    { artifact: "machine-snapshot-20260821T020000Z-a1b2c3d4.tar.gz", sizeBytes: 41 * 1024 ** 2, modifiedAt: ago(19), hasMeta: true, local: true, server: demoServer },
    { artifact: "machine-snapshot-20260807T020000Z-c9d8e7f6.tar.gz", sizeBytes: 38 * 1024 ** 2, modifiedAt: ago(355), hasMeta: true, local: false, server: demoServer },
  ], total: 2, servers: [{ ...demoServer, self: true, lastMirroredAt: ago(26), snapshots: 2 }], otherFolders: [] },
  "backup.remote.inspect": { keyReady: true, publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleExam boxpilot-backup-mirror", fingerprint: "SHA256:ExampleFingerprintExampleFingerprintExample0", hostKeysPinned: 1, rsyncInstalled: true },
  "backup.cloud.inspect": { server: demoServer, ownFolder: ownCloudFolder(demoServer), rcloneInstalled: true, configured: true, provider: "b2", providers: Object.fromEntries(Object.entries(cloudProviders).map(([id, entry]) => [id, { label: entry.label, fields: entry.fields, secrets: entry.secrets, help: entry.help }])) },
  "fail2ban.inspect": fail2ban,
  "canary.verify": { ok: true },
  // server/ops/update.mjs: the update units, the upgrade log they wrote, and how the last one ended.
  "system.update.status": { units: [], log: [], outcome: null },
  "users.inspect": {
    users: [
      { name: "root", uid: 0, sudo: true, shell: "/bin/bash", keyCount: 0 },
      { name: host.owner, uid: 1000, sudo: true, shell: "/bin/bash", keyCount: 2 },
      { name: "sam", uid: 1001, sudo: false, shell: "/bin/bash", keyCount: 1 },
    ],
    sshd: { passwordAuthentication: false, keyboardInteractive: false, pubkeyAuthentication: true, permitRootLogin: "prohibit-password", port: 22 },
    sshActive: true,
  },
  // `docker system df`, as server/ops/system.mjs reads it: one row per kind, sizes in Docker's words.
  "docker.disk.inspect": { available: true, rows: [
    { type: "Images", total: 22, active: 14, size: "10.1GB", reclaimable: "1.18GB (11%)" },
    { type: "Containers", total: 14, active: 13, size: "644MB", reclaimable: "12.3MB (1%)" },
    { type: "Local Volumes", total: 9, active: 9, size: "3.44GB", reclaimable: "0B (0%)" },
    { type: "Build Cache", total: 0, active: 0, size: "0B", reclaimable: "0B" },
  ], logging: { configured: true, logDriver: "json-file", maxSize: "10m", liveRestore: true } },
  "housekeeping.database-copies.inspect": demoDatabaseCopies(),
  "space.inspect": demoSpaceInspect(),
  "space.cleanup.preview": demoSpacePlan({ categories: ["journal", "job-logs", "apt-cache"], journalMaxAgeDays: 30, jobLogRetentionDays: 14 }),
  "housekeeping.inspect": (() => {
    const categories = [
      { id: "boxpilot-versions", title: "Previous BoxPilot releases", summary: "Copies of BoxPilot that past updates left in /opt. The most recent working version is kept, so you can still put it back by hand, and so is the last update that failed its health check.", items: 4, bytes: 1.4 * GiB, detail: ["boxpilot.prev.1750", "boxpilot.prev.1746", "boxpilot.rollback-1741", "boxpilot-prev-1738"], keeping: ["boxpilot.prev.1752"], safe: true },
      { id: "docker-unused", title: "Orphaned image layers and build cache", summary: "Layers left behind when an image was replaced by a newer version, and what Docker cached while building. Nothing references either; both come back on their own if they are ever needed again.", items: 6, bytes: 1.1 * GiB, detail: ["6 orphaned layers: 902.0 MiB", "build cache: 224.0 MiB"], keeping: [], safe: true },
      { id: "docker-unreferenced-images", title: "Images no app uses", summary: "Complete images that no container references and no installed app needs. Left by apps you removed, versions replaced by updates, or a trial run. Installing one of these again downloads it again.", items: 3, bytes: 2.3 * GiB, detail: ["ghcr.io/example/oldapp:1.2 (980.0 MiB)", "ghcr.io/example/oldapp:1.1 (960.0 MiB)", "example/scratch:latest (416.0 MiB)"], keeping: [], safe: true },
      { id: "app-backups", title: "Older application backups", summary: "Backup archives beyond the newest 3 for each app. The newest 3 are always kept, and any copy already mirrored off this server is unaffected.", items: 5, bytes: 780 * 1024 ** 2, detail: ["immich: 3 archive(s)", "nextcloud: 2 archive(s)"], keeping: [], safe: true },
      { id: "restore-leftovers", title: "Unfinished restores", summary: "Staging or previous-data folders beside an app. They may contain an active restore or the only recoverable original.", items: 1, bytes: 256 * 1024 ** 2, detail: ["jellyfin: jellyfin.replaced"], keeping: ["jellyfin.replaced"], safe: false, unavailable: "Recovery evidence. General cleanup cannot remove these folders." },
      { id: "job-logs", title: "Logs for jobs no longer listed", summary: "Output from jobs older than 90 days, which is longer than the history keeps them; nothing lists those jobs any more.", items: 214, bytes: 18 * 1024 ** 2, detail: [], keeping: [], safe: true },
    ].map((category) => ({ ...category, humanBytes: humanBytes(category.bytes) }));
    const totalBytes = categories.filter((category) => category.safe).reduce((sum, category) => sum + category.bytes, 0);
    return { generatedAt: now().toISOString(), categories, totalBytes, totalHumanBytes: humanBytes(totalBytes) };
  })(),
  // Why is it slow (M60): Immich making thumbnails, read twice a second apart on the demo's box.
  "system.slowness.inspect": (() => {
    const MiB = 1_048_576;
    const busiest = [
      { pid: 41822, name: "ffmpeg", container: "immich", cpuPercent: 312.4, memoryBytes: 640 * MiB, readBytesPerSecond: 18 * MiB, writeBytesPerSecond: 4 * MiB },
      { pid: 2210, name: "jellyfin", container: "jellyfin", cpuPercent: 34.2, memoryBytes: 412 * MiB, readBytesPerSecond: 0, writeBytesPerSecond: 0 },
      { pid: 3302, name: "postgres", container: "immich-database", cpuPercent: 11.5, memoryBytes: 280 * MiB, readBytesPerSecond: 2 * MiB, writeBytesPerSecond: 9 * MiB },
    ];
    const reading = { at: now().toISOString(), available: true, seconds: 1, cpu: { busyPercent: 88.4, iowaitPercent: 6.1 }, memory: { totalBytes: 32_000 * MiB, availableBytes: 14_200 * MiB, swapPagesPerSecond: 0 }, pressure: { cpu: { some: { avg10: 46.2 } }, memory: null, io: { full: { avg10: 2.1 } } }, busiest, disk: [busiest[0], busiest[2]] };
    return { ...reading, explanation: { verdict: "slow", lines: [
      { resource: "cpu", status: "danger", words: "The processors are the hold-up: 88.4% in use, and work waited for them 46.2% of the last ten seconds. The busiest is ffmpeg (in immich), at 312.4% of one thread." },
    ] } };
  })(),
  "system.performance.inspect": (() => {
    const perApp = { jellyfin: [34.2, 412], immich: [11.8, 1430], "pi-hole": [0.9, 96], nextcloud: [4.1, 620], "uptime-kuma": [1.2, 120], homepage: [0.3, 70], vaultwarden: [0.2, 48], scrutiny: [0.4, 110] };
    return {
      generatedAt: now().toISOString(),
      cpu: { model: "AMD Ryzen 7 7800X3D 8-Core Processor", cores: 16, usagePercent: 27.4, perCore: [41, 18, 12, 63, 9, 22, 7, 15, 33, 11, 8, 19, 6, 24, 13, 10], load1: 2.31, load5: 1.84, load15: 1.42, loadPercent: 14 },
      memory: { totalBytes: 32 * GiB, usedBytes: 11 * GiB, availableBytes: 21 * GiB, usedPercent: 34 },
      swap: { totalBytes: 4 * GiB, usedBytes: 0, usedPercent: 0 },
      uptimeSeconds: 19 * 86400 + 5 * 3600,
      temps: [{ label: "k10temp: Tctl", celsius: 52.4 }, { label: "nvme: Composite", celsius: 41.9 }],
      disks: [
        { mount: "/", fstype: "ext4", totalBytes: 492 * GiB, usedBytes: 60 * GiB, availableBytes: 411 * GiB, usedPercent: 13 },
        { mount: "/mnt/media", fstype: "ext4", totalBytes: 4000 * GiB, usedBytes: 2710 * GiB, availableBytes: 1290 * GiB, usedPercent: 68 },
      ],
      statsAvailable: true,
      apps: Object.entries(installed).map(([id]) => ({ id, state: id === "open-webui" ? "paused" : "running", running: true, cpuPercent: id === "open-webui" ? 0 : perApp[id]?.[0] ?? 0.5, memBytes: (perApp[id]?.[1] ?? (id === "open-webui" ? 6100 : 64)) * 1024 ** 2, containers: id === "open-webui" ? 2 : 1 })),
    };
  })(),
  "app.models.inspect": { id: "open-webui", available: true, reason: null, models: [
    { name: "hermes3:8b", id: "1b226e2802db", size: "4.7 GB", modified: "2 days ago", bytes: 4.7e9 },
    { name: "qwen3:30b-a3b", id: "aabbccddeeff", size: "19 GB", modified: "3 weeks ago", bytes: 19e9 },
    { name: "nomic-embed-text:latest", id: "0a109f422b47", size: "274 MB", modified: "3 weeks ago", bytes: 274e6 },
  ] },
  "app.backups.usage": demoBackupUsage(),
  "app.backups.oldest": demoOldBackups({ id: "immich", place: "drive" }),
  "app.backups.limits.preview": demoLimitsPreview({}),
  "app.backup.protection": { available: true, generatedAt: now().toISOString(), keepPerApp: 5, apps: [
    { id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 0, newestAt: null },
    { id: "immich", name: "Immich", protectable: true, backups: 2, newestAt: ago(24 * 63) },
    { id: "nextcloud", name: "Nextcloud", protectable: true, backups: 0, newestAt: null },
    { id: "jellyfin", name: "Jellyfin", protectable: true, backups: 9, newestAt: ago(11) },
    { id: "pi-hole", name: "Pi-hole", protectable: true, backups: 4, newestAt: ago(30) },
    { id: "open-webui", name: "Open WebUI + Ollama", protectable: true, backups: 1, newestAt: ago(5) },
    { id: "homepage", name: "Homepage", protectable: true, backups: 0, newestAt: null },
  ] },
  "app.config.inspect": { id: "homepage", name: "Homepage", directory: "/var/lib/boxpilot-managed/catalog/homepage", compose: null, composeProtected: true, env: [{ name: "HOMEPAGE_ALLOWED_HOSTS", value: "*", secret: false }, { name: "PUID", value: "1000", secret: false }, { name: "SECRET", value: "********", secret: true }] },
  "app.compose.inspect": { id: "homepage", compose: "name: bp-homepage\nservices:\n  homepage:\n    image: ghcr.io/gethomepage/homepage:v1.5.0\n    restart: unless-stopped\n    ports:\n      - 192.168.1.10:3000:3000\n" },
  // Every dialog the interface can open needs an answer here; see scripts/demo-fixtures.test.mjs.
  "app.vpn.inspect": { id: "qbittorrent", tunneled: true, sidecarId: "vpn", running: true, status: "running", exit: { ip: "203.0.113.7", location: "Netherlands, North Holland, Amsterdam", at: "2026-08-25T03:00:00Z" } },
  "samba.diagnose": { ok: true, scope: "tailscale", discovery: { installed: false, running: false }, checks: [
    { id: "running", state: "ok", title: "The file server is running", detail: "smbd is active.", hint: null, share: null },
    { id: "config", state: "ok", title: "The configuration is valid", detail: "2 share(s) defined.", hint: null, share: null },
    { id: "listening", state: "ok", title: "Listening for connections", detail: "Answering on 100.100.20.10:445.", hint: null, share: null },
    { id: "firewall", state: "info", title: "The firewall is not filtering", detail: "ufw is inactive.", hint: null, share: null },
    { id: "discovery", state: "info", title: "Windows will not list this server", detail: "Windows browses with WS-Discovery, which Samba does not speak.", hint: null, share: null },
    { id: "share.Media.write", state: "ok", title: "Media: read-only, as configured", detail: "/mnt/media is shared read-only.", hint: null, share: "Media" },
    { id: "share.Documents.write", state: "ok", title: "Documents: writable", detail: "Writes land as alex.", hint: null, share: "Documents" },
  ] },
  "storage.files.list": demoFiles({}),
  "storage.files.measure": demoFileSizes({}),
  "storage.files.trash.list": demoFileTrash({}),
  "storage.folders": { path: "/mnt/media", folders: ["/mnt/media/films", "/mnt/media/music", "/mnt/media/series", "/mnt/media/torrents"], truncated: false },
  "storage.fs-snapshots.inspect": { supported: true, btrfs: { toolPresent: true, filesystems: [{ target: "/mnt/pool", source: "/dev/sdc1", snapshots: [{ name: "before-reorg", path: "/mnt/pool/.boxpilot-snapshots/before-reorg" }] }] }, zfs: { toolPresent: true, datasets: [{ name: "tank/media", mountpoint: "/tank/media", snapshots: [{ name: "nightly", path: "tank/media@nightly", used: "1.2G" }] }] } },
  "compose.project.logs": { name: "old-wordpress", lines: [
    "wordpress_1  | [28-Aug-2026] WordPress database connection failed",
    "db_1         | 2026-08-28  [Warning] Aborted connection to db",
    "wordpress_1  | AH00558: apache2: Could not reliably determine the server's fully qualified domain name",
  ] },
  "compose.projects.inspect": { available: true, projects: [
    { name: "old-wordpress", status: "exited(2)", configFiles: ["/opt/wordpress/docker-compose.yml"] },
  ] },
  "credentials.inspect": { credentials: [
    { name: "ntfy-token", createdAt: "2026-08-20T10:00:00.000Z", updatedAt: "2026-08-26T09:30:00.000Z" },
    { name: "weather-api", createdAt: "2026-08-24T18:00:00.000Z", updatedAt: "2026-08-24T18:00:00.000Z" },
  ] },
  // Apps → Private apps (M71): the registries private apps pull from. User names only, never a token.
  "registry.inspect": { registries: [{ registry: "ghcr.io", username: "example-user" }] },
  "app.reachability.inspect": { headline: null, probedFrom: "this server", addresses: [
    { id: "probe-0", portId: "web", portLabel: "Web UI", kind: "lan", url: "http://192.168.1.10:8096", probe: true, note: null, outcome: "answered", status: 200, ms: 14, verdict: "Answers (HTTP 200 in 14ms)." },
    { id: "probe-1", portId: "web", portLabel: "Web UI", kind: "tailnet", url: "http://100.101.102.103:8096", probe: true, note: "In a browser on your tailnet, use http://homebox:<port> (the short name; the full ts.net name only works for https through Serve).", outcome: "answered", status: 200, ms: 21, verdict: "Answers (HTTP 200 in 21ms)." },
    { id: "probe-2", portId: null, portLabel: null, kind: "browser-rule", url: "http://homebox.tail0a1b.ts.net:<port>", probe: false, note: "Browsers refuse this form outright: ts.net is on their built-in HSTS preload list, so plain http on the full name is rewritten to https and nothing answers. Use the short name or the Serve address.", outcome: "not-probed", verdict: "Browsers refuse this form outright: ts.net is on their built-in HSTS preload list, so plain http on the full name is rewritten to https and nothing answers. Use the short name or the Serve address." },
  ] },
  "app.logs": { id: "jellyfin", container: null, lines: [
    "[2026-08-25 06:12:04] [INF] Startup complete 00:00:07.2118863",
    "[2026-08-25 06:12:09] [INF] Loading library db",
    "[2026-08-25 07:41:22] [INF] Playback start: Blade Runner 2049 (user: alex)",
    "[2026-08-25 07:41:23] [INF] Direct play, no transcode required",
  ] },
  "app.backups.inspect": { id: "jellyfin", directory: "/var/lib/boxpilot-managed/backups/catalog/jellyfin", backups: [
    { artifact: "20260825T031400Z.tar.gz", createdAt: ago(11), sizeBytes: 84 * 1024 ** 2, checksumSha256: "5cadc3b554cd25b0f7b1c1e2a9d4f6b3c8e0a1d2f3b4c5d6e7f8a9b0c1d2e3f4", contents: ["compose.yaml", ".env", "config"], downtimeMs: 10268, skippedVolumes: [], skippedHostPaths: ["/srv/media"], image: "jellyfin/jellyfin:10.10.7" },
    { artifact: "20260824T031400Z.tar.gz", createdAt: ago(35), sizeBytes: 83 * 1024 ** 2, checksumSha256: "21871c8a3ea0e84d9b2f4c6a8e0d2b4f6a8c0e2d4b6f8a0c2e4d6b8f0a2c4e6d", contents: ["compose.yaml", ".env", "config"], downtimeMs: 209, skippedVolumes: [], skippedHostPaths: ["/srv/media"], image: "jellyfin/jellyfin:10.10.7" },
  ] },
  "app.backup.files": { id: "jellyfin", backup: "20260825T031400Z.tar.gz", truncated: false, files: [
    { path: "compose.yaml", sizeBytes: 812 }, { path: ".env", sizeBytes: 214 },
    { path: "config/system.xml", sizeBytes: 4210 }, { path: "config/data/library.db", sizeBytes: 61 * 1024 ** 2 },
  ] },
  "app.secrets": { id: "vaultwarden", secrets: [{ name: "ADMIN_TOKEN", label: "Admin page token", value: "demo-token-not-a-real-secret" }] },
  "service.journal": { unit: "boxpilot.service", lines: [
    "2026-08-25T06:11:58+0000 homebox systemd[1]: Started BoxPilot.",
    "2026-08-25T06:12:01+0000 homebox node[812]: BoxPilot listening on 127.0.0.1:8787",
    "2026-08-25T07:15:44+0000 homebox node[812]: job completed: app.backup (jellyfin)",
  ] },
  "logs.read": { lines: ["demo: nothing is read from this machine"], truncated: false },
  "host.snapshot.restores": { restores: [{
    name: "20260825T140000Z", stagedAt: "/var/lib/boxpilot/snapshots/restored/20260825T140000Z",
    files: [
      { path: "system/netplan/00-installer-config.yaml", area: "system", sizeBytes: 312, content: "network:\n  version: 2\n  ethernets:\n    eno1:\n      dhcp4: false\n      addresses: [192.168.50.20/24]\n      routes:\n        - to: default\n          via: 192.168.50.1\n" },
      { path: "system/ufw/user.rules", area: "system", sizeBytes: 1840, content: "### RULES ###\n-A ufw-user-input -p tcp --dport 22 -j ACCEPT\n-A ufw-user-input -p tcp --dport 8096 -j ACCEPT\n" },
      { path: "system/fstab", area: "system", sizeBytes: 640, content: "UUID=1a2b3c4d / ext4 defaults 0 1\n//nas.local/backups /mnt/backup cifs credentials=/etc/cifs.cred,nofail 0 0\n" },
      { path: "vms/dev-lab.xml", area: "vms", sizeBytes: 2410, content: "<domain type=\"kvm\">\n  <name>dev-lab</name>\n  <vcpu>4</vcpu>\n  <memory unit=\"GiB\">8</memory>\n</domain>\n" },
      { path: "controller/boxpilot.sqlite3", area: "controller", sizeBytes: 845824, content: null },
    ],
  }], pending: null },
  "host.snapshot.discover": { locations: [
    { root: "/mnt/backup-drive/boxpilot-local-mirror/machine-snapshots", mount: { target: "/mnt/backup-drive", source: "//nas.local/backups", filesystem: "cifs" },
      snapshots: [{ artifact: "machine-snapshot-20260820T020000Z-9f3c1a77.tar.gz", sizeBytes: 184320, createdAt: ago(30), checksumSha256: "b".repeat(64), apps: 11 }] },
  ], unanswered: [] },
  "host.snapshot.sources": {
    mount: { mounted: true, blocker: null },
    sources: [
      { source: "local", root: "/var/lib/boxpilot-managed/machine-snapshots", available: true, snapshots: [
        { artifact: "machine-snapshot-20260824T141228Z-5cadc3b5.tar.gz", sizeBytes: 41 * 1024 ** 2, createdAt: ago(26), checksumSha256: "5cadc3b554cd25b0f7b1c1e2a9d4f6b3c8e0a1d2f3b4c5d6e7f8a9b0c1d2e3f4", apps: 9 },
        { artifact: "machine-snapshot-20260817T141228Z-21871c8a.tar.gz", sizeBytes: 39 * 1024 ** 2, createdAt: ago(194), checksumSha256: "21871c8a3ea0e84d9b2f4c6a8e0d2b4f6a8c0e2d4b6f8a0c2e4d6b8f0a2c4e6d", apps: 6 },
      ] },
      { source: "mirror", root: "/mnt/boxpilot/backup/boxpilot-local-mirror/machine-snapshots", available: true, snapshots: [
        { artifact: "machine-snapshot-20260824T141228Z-5cadc3b5.tar.gz", sizeBytes: 41 * 1024 ** 2, createdAt: ago(26), checksumSha256: "5cadc3b554cd25b0f7b1c1e2a9d4f6b3c8e0a1d2f3b4c5d6e7f8a9b0c1d2e3f4", apps: 9 },
      ] },
    ],
  },
  "host.snapshot.describe": {
    source: "local", artifact: "machine-snapshot-20260824T141228Z-5cadc3b5.tar.gz", createdAt: ago(26),
    checksumSha256: "5cadc3b554cd25b0f7b1c1e2a9d4f6b3c8e0a1d2f3b4c5d6e7f8a9b0c1d2e3f4",
    apps: Object.keys(installed).map((id) => ({ id, installed: true, newestBackup: ago(11), dataAvailable: true, dataLocation: "local" })),
    system: { netplan: true, firewall: true, fstab: true, database: true },
    vms: { domains: ["dev-lab"], disksIncluded: false, diskRepository: "/var/lib/libvirt/images", diskRepositoryReachable: true },
  },
  "dns.names.inspect": {
    available: true, reason: null, platform: { id: "pi-hole", label: "Pi-hole", running: true },
    file: "/var/lib/boxpilot-managed/catalog/pi-hole/etc-pihole/hosts/boxpilot.list",
    records: [{ address: host.lan, name: "jellyfin.lan" }, { address: host.lan, name: "immich.lan" }],
    apps: Object.entries(installed).map(([id, port]) => ({ id, name: id, port })),
  },
  "dns.blocker.clients": { available: true, reason: null, platform: { id: "pi-hole", label: "Pi-hole", running: true },
    clients: [{ address: "192.168.50.31", queries: 812 }, { address: "192.168.50.44", queries: 240 }, { address: "192.168.50.52", queries: 96 }], self: 14 },
  "dns.blocker.verify": { address: host.lan, answering: true, resolving: true, blocking: true, intercepted: false, interceptorBlocking: null,
    control: { domain: "example.com", addresses: ["93.184.216.34"], error: null },
    probe: { domain: "doubleclick.net", addresses: ["0.0.0.0"], error: null }, reason: null },
  // M39.3: the heartbeat on, pinging a dead man's switch every five minutes; the last one taken.
  "heartbeat.inspect": { configured: true, host: "hc-ping.com", installed: true, enabled: true, intervalMinutes: 5, watchBoxPilot: true, last: { at: ago(0.04), ok: true, status: 200, ms: 142, error: null }, intervals: [1, 2, 5, 10, 15, 30, 60] },
  // M42: Cloudflare connected, and Pingvin Share published at a name on the owner's (fictional) domain.
  "cloudflare.tunnel.inspect": {
    connected: true, account: { id: "0f1e2d3c4b5a69788796a5b4c3d2e1f0", name: "Example household" }, tunnel: { id: "6f0c2e9a-4b1d-4c7e-9a3f-2d5b8e1c0a47", name: `boxpilot-${host.hostname}` },
    plannedTunnelName: `boxpilot-${host.hostname}`, zones: [{ id: "4d3c2b1a0f9e8d7c6b5a49382716f5e4", name: "example.com" }],
    routes: [{ hostname: "share.example.com", url: "https://share.example.com", appId: "pingvin-share", portId: "web", hostPort: 3022, service: "http://127.0.0.1:3022", publishedAt: ago(30) }],
    connectedAt: ago(31), problem: null,
  },
  "cloudflare.tunnel.check": { status: "healthy", connectors: 1, routesAtCloudflare: ["share.example.com"], checkedAt: now().toISOString() },
  "router.inspect": { configured: true, reachable: true, host: "192.168.1.1", username: "root", model: "GL-MT6000", firmware: "4.7.0", reason: null },
  "router.leases": { host: "192.168.1.1", leases: [
    { name: "homebox", address: host.lan, mac: "aa:bb:cc:dd:ee:02", online: true, reserved: true },
    { name: "alex-laptop", address: "192.168.1.26", mac: "aa:bb:cc:dd:ee:01", online: true, reserved: false },
    { name: "living-room-tv", address: "192.168.1.51", mac: "aa:bb:cc:dd:ee:04", online: false, reserved: false },
  ] },
  "logs.sources": { groups: [{ id: "boxpilot", label: "BoxPilot" }, { id: "system", label: "System journal" }, { id: "docker", label: "Docker" }], units: [{ unit: "boxpilot.service", description: "BoxPilot", active: "active" }, { unit: "docker.service", description: "Docker Engine", active: "active" }, { unit: "tailscaled.service", description: "Tailscale", active: "active" }], dockerAvailable: true, containers: Object.keys(installed).map((id) => ({ name: `bp-${id}`, state: "running", image: `${id}:latest` })) },
  "vm.cloud.images": { images: [
    { id: "ubuntu-24.04", label: "Ubuntu 24.04 LTS (Noble)", defaultUser: "ubuntu", cached: true, digest: "a".repeat(64) },
    { id: "debian-12", label: "Debian 12 (Bookworm)", defaultUser: "debian", cached: false, digest: null },
  ] },
  // A running VM's counters, the shape vm.stats.inspect returns (M7.8); the page works its rates
  // out from two reads, and the demo's reads move a little (vmStatsRead) so there is a rate to show.
  "vm.stats.inspect": { sampledAt: now().toISOString(), domains: [{ name: "dev-lab", state: "running", cpuTimeNs: 8.2e12, vcpus: 4, memoryKiB: 5.1 * 1024 ** 2, memoryMaxKiB: 8 * 1024 ** 2, diskReadBytes: 4.1e10, diskWriteBytes: 2.2e10, netRxBytes: 9.3e9, netTxBytes: 1.2e9 }] },
};

// ---------- server ----------
if (!existsSync(dist)) { console.error("dist/ is missing: run `npm run build` first"); process.exit(1); }
const app = express();
// The same headers and Content-Security-Policy the real server sends, so the demo shows the app
// exactly as it behaves - including a policy that would refuse an inline script it did not expect.
// Registered here so it runs before the routes, assigned once the shell and the world switcher
// exist below, since the hashes come from the HTML that is actually served.
let headers = (_request, _response, next) => next();
app.use((request, response, next) => headers(request, response, next));
app.use(express.json());
const api = express.Router();
/**
 * Every route answers through here, which is the one place a whole world can be swapped.
 *
 * The operations were only half of it: the Overview, the catalog and the setup checklist read plain
 * REST routes, so the "fresh" world was still showing nine installed apps and four of five
 * essentials done — a fresh server that had clearly been running for weeks. These are the routes
 * that describe what has happened to a machine, rewritten for a machine to which nothing has.
 *
 * Written out rather than derived, unlike the operation fixtures: emptying `/auth/status` signs you
 * out and emptying `/network/topology` leaves a server with no network at all, neither of which is
 * a state worth reviewing. Each entry starts from the default body so the shape cannot drift.
 */
const freshRest = {
  "/jobs": () => ({ jobs: [] }),
  "/backups": () => ({ backups: [] }),
  "/schedules": () => ({ schedules: [] }),
  "/network/plans": (body) => body,
  // No tunnel and no public names yet (M42.2): the empty state, with nothing to point an alert at.
  "/hosted-domains": (body) => ({ ...body, domains: [], manual: [], tunnel: { installed: false, running: false, status: null, since: null, connections: null, lastProblem: null, cloudflare: { connected: false, tunnelName: null } }, alertsTarget: false }),
  "/flows": (body) => ({ ...body, flows: [] }),
  "/people": (body) => ({ people: body.people.slice(0, 1) }),
  "/settings/backup-destination": () => ({ destination: null, lastSync: null }),
  "/settings/cloud-destination": () => ({ destination: null, lastSync: null, servers: [] }),
  "/settings/notifications": (body) => ({ ...body, configured: false, kind: null, topic: null, hasToken: false }),
  "/notifications": () => ({ entries: [], seenAt: null, unseen: 0, targetConfigured: false }),
  "/controller-backup-protection": (body) => ({ destination: { ...body.destination, ready: false, encrypted: false, blockers: ["Encrypted copies are not set up yet"] }, protections: [] }),
  "/controller-backup-retention": (body) => ({ ...body, candidates: [] }),
  "/storage/samba": (body) => ({ ...body, installed: false, running: false, configured: false, config: { ...body.config, managed: false, shares: [] }, users: [] }),
  "/storage/nfs": (body) => ({ ...body, installed: false, running: false, configured: false, config: { ...body.config, exports: [] } }),
  "/storage/shares/discover": (body) => ({ ...body, devices: [] }),
  "/power/ups/detect": (body) => ({ ...body, devices: [], nutInstalled: false }),
  "/power/overview": (body) => ({ ...body, ups: { ...body.ups, installed: false, configured: false, available: false, state: "unavailable", reason: "nut-client-not-installed", batteryChargePercent: null, estimatedRuntimeSeconds: null, loadPercent: null, lowBatteryPercent: null, lowRuntimeSeconds: null }, events: [], eventsAvailable: "none", policy: null, guidance: powerOnGuidance({ boardVendor: body.guidance.board?.vendor ?? null }) }),
  "/virtualization/domains": (body) => ({ ...body, connected: false, error: "libvirt is not installed on this server yet", domains: [] }),
  "/virtualization/status": (body) => ({ ...body, ready: false, checks: body.checks.map((check) => ({ ...check, ok: false, detail: "Not installed on this server yet" })),
    tailscale: { installed: false, connected: false, dnsName: null, serveUrls: [] },
    setupPlan: { title: "Install KVM, QEMU and libvirt", destructive: false, requiresConsoleApproval: true, commands: ["sudo apt-get update", "sudo apt-get install --no-install-recommends qemu-kvm libvirt-daemon-system virtinst", "sudo usermod -aG libvirt,kvm \"$USER\""], notes: ["Or run the Hypervisor profile in Setup, which does the same as approved jobs."] } }),
  "/virtualization/resources": (body) => ({ ...body, connected: false, networks: [], pools: [], errors: ["libvirt is not installed on this server yet"] }),
  "/virtualization/foundation": (body) => ({ ...body, connectionReady: false, ready: false, planAvailable: false, conflicts: ["libvirt is not installed on this server yet"],
    network: { ...body.network, exists: false, active: false, autostart: false }, pool: { ...body.pool, exists: false, active: false, autostart: false } }),
  "/virtualization/exports": () => ({ exports: [] }),
  "/virtualization/protection": (body) => ({ destination: { ...body.destination, ready: false, resticVersion: null, mount: null, destinationFreeBytes: null, blockers: ["No backup drive is mounted for encrypted VM copies"] }, backups: [] }),
  "/virtualization/retention": (body) => ({ ...body, beforeCount: 0, candidates: [] }),
  "/virtualization/media": (body) => ({ ...body, library: { ...body.library, images: [] } }),
  "/virtualization/planning-options": (body) => ({ ...body, isoImages: [] }),
  "/firewall/overview": (body) => ({ ...body, report: { ...body.report, installed: true, enabled: false, rules: [] }, current: null, advice: [] }),
  // The disks are real on a new server; what BoxPilot has done to them is not. So the hardware
  // stays and the snapshots, mounted shares and cifs/nfs tooling — all of it BoxPilot's doing — go.
  "/storage/overview": (body) => ({ ...body, snapshots: [], shares: [], tools: { cifs: false, nfs: false, smbclient: false, showmount: false } }),
  // What the machine is, rather than what has been done to it. A new server has hardware and an
  // address; it is not on anybody's tailnet and its firewall has never been turned on. Leaving
  // these alone made the demo contradict itself — the checklist said Tailscale was not set up
  // while the Network page said "Connected as ...".
  "/network/topology": (body) => ({ ...body, tailscale: { ...body.tailscale, connected: false, dnsName: null, address: null, resolverPresent: false, overrideState: "none", exitNodeAdvertised: false, advertisedRoutes: [], approvedRoutes: [] }, dnsListeners: [], devices: [] }),
  "/inventory": (body) => ({ ...body, docker: { ...body.docker, available: false, containers: [], images: [], networks: [], volumes: [], projects: [] } }),
};

const json = (response, body) => {
  const scenario = scenarioOf(response.req?.get?.("referer"));
  const table = scenario === "fresh" ? freshRest : scenario === "trouble" ? troubleRest : null;
  const rewrite = table ? table[response.req?.path] : null;
  return response.json(rewrite ? rewrite(body) : body);
};

/** What the machine has installed, per world: nothing at all on a server nobody has set up yet. */
const installedFor = (scenario) => (scenario === "fresh" ? {} : installed);

api.get("/capabilities", (_request, response) => json(response, { version: productVersion, network: { bind: "127.0.0.1", port: 8787, lan: false, canSet: true }, tls: { provisioned: true, port: 8443, names: ["homebox.lan", "homebox", "boxpilot.lan"], ipAddresses: [host.lan], fingerprint: "A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89", notAfter: "Sep 29 12:00:00 2027 GMT", caFingerprint: "0F:1E:2D:3C:4B:5A:69:78:87:96:A5:B4:C3:D2:E1:F0:0F:1E:2D:3C:4B:5A:69:78:87:96:A5:B4:C3:D2:E1:F0", canProvision: true }, identity: { password: true, tailscale: true, github: true, passkeys: true, roles: ["owner", "operator", "viewer"] } }));
api.get("/health", (_request, response) => json(response, { status: "ok", product: "BoxPilot", version: productVersion, mode: "demo", safeMode: true, hostMutationsEnabled: false, mutationPolicy: "demo", ownerBootstrapRequired: false, timestamp: now().toISOString() }));
/**
 * The sign-in page (M33.13) is reviewed like any other page: a page opened with ?signin in its
 * address is told nobody is signed in, and offered every way in the product has (a passkey, GitHub,
 * Tailscale not yet linked). Signing in there goes nowhere; the demo has no accounts.
 */
const signinAsked = (request) => { try { return new URL(String(request.get("referer") ?? "")).searchParams.has("signin"); } catch { return false; } };
api.get("/auth/status", (request, response) => json(response, signinAsked(request)
  ? { bootstrapRequired: false, authenticated: false, owner: null, csrfToken: null, expiresAt: null, elevatedUntil: null }
  : { bootstrapRequired: false, authenticated: true, owner: { id: "owner-demo", username: host.owner, role: "owner" }, csrfToken: "demo", expiresAt: ago(-12), elevatedUntil: null }));
api.get("/auth/identity", (_request, response) => json(response, { tailscale: { available: true, login: `${host.owner}@example.com`, displayName: "Alex", node: "workbook", linked: false }, github: { configured: true }, passkey: { registered: true } }));
api.get("/auth/identity/links", (_request, response) => json(response, { tailscaleLogins: [`${host.owner}@example.com`], githubLogins: [`${host.owner}-gh`], githubRelinkNeeded: [], githubConfigured: true, githubClientId: "Ov23liDEMOexample0000", currentTailscale: { login: `${host.owner}@example.com`, displayName: "Alex", node: "workbook", linked: true } }));
api.post("/auth/logout", (_request, response) => json(response, { ok: true }));
api.get("/auth/passkey", (_request, response) => json(response, { passkeys: [
  { id: "pk-demo-phone", rpId: host.tailnet, label: "iPhone (Face ID)", transports: ["internal", "hybrid"], createdAt: ago(24 * 34), lastUsedAt: ago(7) },
  { id: "pk-demo-key", rpId: "boxpilot.lan", label: "YubiKey 5C", transports: ["usb"], createdAt: ago(24 * 11), lastUsedAt: ago(24 * 3) },
], recoveryCodesRemaining: 8, authenticator: { enabled: false, addedAt: null }, signedInWith: "passkey" }));
api.get("/oidc/clients", (_request, response) => json(response, {
  issuer: `https://${host.tailnet}`,
  discovery: `https://${host.tailnet}/.well-known/openid-configuration`,
  clients: [
    { id: "grafana-a1b2c3d4e5f6", name: "Grafana", redirectUris: [`https://grafana.${host.tailnet}/login/generic_oauth`], createdAt: ago(24 * 20) },
    { id: "immich-9f8e7d6c5b4a", name: "Immich", redirectUris: [`https://photos.${host.tailnet}/auth/login`], createdAt: ago(24 * 5) },
  ],
}));
api.get("/network/reachability", (_request, response) => json(response, {
  ways: [
    { id: "loopback", label: "On this server", url: "http://127.0.0.1:8787", scope: "Only from the server itself", encrypted: false, trusted: true },
    { id: "tailnet", label: "Over Tailscale, from anywhere", url: `https://${host.tailnet}`, scope: "Any device on your tailnet", encrypted: true, trusted: true },
  ], onLan: false, tlsProvisioned: true, servePublished: true,
}));
api.get("/auth/sessions", (_request, response) => json(response, { currentId: "sess-demo-here", sessions: [
  { id: "sess-demo-here", createdAt: ago(6), expiresAt: ago(-6), lastSeenAt: ago(0.02), address: host.tailscaleIp, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36", method: "passkey", elevated: true },
  { id: "sess-demo-phone", createdAt: ago(31), expiresAt: ago(-2), lastSeenAt: ago(3), address: host.tailscaleIp, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1", method: "tailscale", elevated: false },
] }));
api.get("/inventory", (_request, response) => json(response, inventory()));
api.get("/network/topology", (_request, response) => json(response, topology()));
api.get("/network/tailnet", (_request, response) => json(response, { available: true, connected: true,
  key: { known: true, expiresAt: ago(-24 * 96), signInNeeded: false }, loginUrl: null,
  self: { name: "homebox", dnsName: host.tailnet, address: host.tailscaleIp, os: "linux", online: true, lastSeen: null, exitNode: false, subnetRoutes: ["192.168.50.0/24"], direct: null, relay: null, isSelf: true },
  peers: [
    { name: "workbook", dnsName: "workbook.tail0a1b.ts.net", address: "100.64.0.7", os: "macOS", online: true, lastSeen: null, exitNode: false, subnetRoutes: [], direct: true, relay: null, isSelf: false },
    { name: "gamebox", dnsName: "gamebox.tail0a1b.ts.net", address: "100.64.0.8", os: "windows", online: true, lastSeen: null, exitNode: false, subnetRoutes: [], direct: true, relay: null, isSelf: false },
    { name: "pixel", dnsName: "pixel.tail0a1b.ts.net", address: "100.64.0.9", os: "android", online: false, lastSeen: ago(30), exitNode: false, subnetRoutes: [], direct: false, relay: "sfo", isSelf: false },
  ] }));
api.get("/network/plans", (_request, response) => json(response, { plans: [] }));
/**
 * Hosted domains (M42.2): the public names this server answers for, each with its checks. Pingvin
 * Share published through BoxPilot's tunnel and up; a space-news site routed by a hand-made
 * cloudflared config and added by hand, up; BookStack found through its own address setting, with
 * a certificate in its last fortnight. The trouble world stops the tunnel app, which takes the
 * first two down; the fresh world has no tunnel and no names.
 */
const hostedDomain = (hostname, overrides = {}) => ({
  hostname, url: `https://${hostname}`, sources: ["tunnel"], appId: "pingvin-share", appName: "Pingvin Share", service: "http://127.0.0.1:3022", label: null, manual: false, wildcard: false, expect: "cloudflare", expectedAddress: null,
  state: "up", headline: "Up", advice: null, problems: [],
  dns: { resolved: true, addresses: ["104.16.132.229", "104.16.133.229"], viaCloudflare: true, private: false, error: null },
  certificate: { validTo: ago(-24 * 71), daysLeft: 71, issuer: "Google Trust Services", authorized: true, authorizationError: null },
  outside: { outcome: "answered", status: 200, ms: 184, server: "cloudflare", error: null, skipped: null },
  inside: { outcome: "answered", status: 200, ms: 6, error: null },
  app: { installed: true, running: true },
  backup: { state: "ok", newestAt: ago(27), scheduled: true, backups: 6 },
  uptime: { day: 100, week: 99.9, checks: 672 },
  checkedAt: ago(0.05),
  ...overrides,
});
const hostedDomains = () => ({
  domains: [
    hostedDomain("share.example.com"),
    hostedDomain("news.example.com", { sources: ["cloudflared-config", "manual"], appId: null, appName: null, service: "http://127.0.0.1:4321", label: "Space news site", manual: true, app: null, backup: null, outside: { outcome: "answered", status: 200, ms: 141, server: "cloudflare", error: null, skipped: null }, inside: { outcome: "answered", status: 200, ms: 3, error: null }, uptime: { day: 100, week: 100, checks: 190 } }),
    hostedDomain("wiki.example.com", { sources: ["catalog"], appId: "bookstack", appName: "BookStack", service: "http://127.0.0.1:8120", state: "degraded", headline: "Certificate expires in 9 days", problems: ["certificate expires in 9 days"],
      advice: `The certificate wiki.example.com shows ends on ${new Date(Date.now() + 9.5 * 86_400_000).toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" })}. Cloudflare renews the one it serves on its own, usually inside the last two weeks; if the days keep falling, check the name is still proxied (orange cloud) in Cloudflare's DNS.`,
      certificate: { validTo: ago(-24 * 9.5), daysLeft: 9, issuer: "Let's Encrypt", authorized: true, authorizationError: null }, backup: { state: "stale", newestAt: ago(24 * 20), scheduled: false, backups: 2 }, uptime: { day: 100, week: 99.4, checks: 672 } }),
  ],
  tunnel: { installed: true, running: true, status: "running", since: ago(31), connections: 4, lastProblem: null, cloudflare: { connected: true, tunnelName: `boxpilot-${host.hostname}` } },
  checkedAt: ago(0.05), checking: false, nextCheckAt: ago(-0.2), intervalMinutes: 15, intervals: [5, 15, 30, 60],
  manual: [{ hostname: "news.example.com", service: "http://127.0.0.1:4321", appId: null, label: "Space news site", expectedAddress: null, addedAt: ago(48) }],
  alertsTarget: true, problem: null,
});
api.get("/hosted-domains", (_request, response) => json(response, hostedDomains()));
api.get("/jobs", (_request, response) => json(response, { jobs }));
api.post("/flows/:id/webhook", (request, response) => json(response, { token: "demo-token-shown-once", path: `/api/v1/hooks/flows/${request.params.id}/demo-token-shown-once` }));
api.delete("/flows/:id/webhook", (_request, response) => response.status(204).end());
api.get("/jobs/:id", (request, response) => {
  // 404 like the product: falling back to the first job meant an unknown id quietly opened
  // somebody else's terminal, and the pruned-job message never showed anywhere.
  // The unwell world's own jobs too, so Activity and the approval dialog can open one (M36).
  const pool = scenarioOf(request.get("referer")) === "trouble" ? [...troubleJobs, ...jobs] : jobs;
  const job = pool.find((entry) => entry.id === request.params.id);
  return job ? json(response, { job }) : response.status(404).json({ error: "Job not found" });
});
api.get("/jobs/:id/output", (request, response) => json(response, { output: jobOutputs[request.params.id] ?? "" }));
api.get("/backups", (_request, response) => json(response, { backups }));
api.get("/controller-backup-protection", (_request, response) => json(response, { destination: { ready: true, encrypted: true, repositoryId: "restic-controller", blockers: [] }, protections: [{ id: "p1", backupId: backups[0].id, createdAt: ago(2) }] }));
api.get("/controller-backup-retention", (_request, response) => json(response, { policy: { minimumCopies: 3, minimumAgeDays: 30 }, candidates: [] }));
api.get("/settings/backup-destination", (_request, response) => json(response, { destination: { host: "nas.local", port: 22, user: "backup", path: "/volume1/boxpilot" }, lastSync: { completedAt: ago(26), filesTransferred: 3, bytesTransferred: 58 * 1024 ** 2, destination: "backup@nas.local:/volume1/boxpilot" } }));
api.get("/settings/cloud-destination", (_request, response) => json(response, { destination: { provider: "b2", account: "001a2b3c4d5e", bucket: "homebox-backups", path: "homebox" }, lastSync: { completedAt: ago(26), filesTransferred: 3, bytesTransferred: "58.1 MiB", destination: "boxpilot:homebox-backups/homebox", errors: 0 }, servers: [{ ...demoServer, self: true, lastMirroredAt: ago(26), snapshots: 2 }] }));
api.get("/settings/notifications", (_request, response) => json(response, { configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "homebox", hasToken: false, second: { configured: false, kind: null, url: null, topic: null, hasToken: false } }));
api.get("/settings/watch", (_request, response) => json(response, { targetConfigured: true, activeCount: 0, conditions: [
  ["storage.root.full", "Root disk nearly full"], ["storage.mount.full", "A mounted filesystem is nearly full"], ["storage.forecast", "A filesystem is on track to fill soon"],
  ["storage.smart", "A disk reports SMART problems"], ["smart.errors", "A disk's error count is climbing"], ["smart.wear", "An SSD is nearing its write-endurance limit"],
  ["tailscale.key", "The server's Tailscale key is about to expire, or has"], ["power.ups", "UPS on battery or low"], ["system.services", "System services have failed"], ["system.reboot", "A restart is required"],
  ["docker.unhealthy", "A container is unhealthy"], ["docker.restarting", "A container keeps restarting (crash-looping)"], ["schedule.overdue", "A scheduled task (such as a backup) has stopped running"],
  ["schedule.failed", "A scheduled task failed or did not run"], ["flow.failed", "An automation stopped or did not run"], ["record.failed", "A job ran but its result was not saved"],
  ["power.lost", "The server lost power or stopped without shutting down"],
].map(([key, label]) => ({ key, label, active: false, details: [] })), notices: [], unannouncedCount: 0 }));
// The notification centre (M36): what the server said lately and whether the phone got it.
api.get("/notifications", (_request, response) => json(response, { seenAt: ago(30), unseen: 2, targetConfigured: true, entries: [
  { id: "n1", kind: "notice", key: "release.available", family: "release.available", title: `BoxPilot v${productVersion} is out`, message: "Update from the System page: it copies the database first, and puts the old version back by itself if the new one does not start.", at: ago(20), delivered: true, reason: null, deliveredAt: ago(20), resolvedAt: null, live: false },
  { id: "n2", kind: "alert", key: "storage.mount.full:/mnt/media", family: "storage.mount.full", title: "/mnt/media is 91% full", message: "The filesystem mounted at /mnt/media is nearly full. Storage, Mounts shows what fills it.", at: ago(26), delivered: true, reason: null, deliveredAt: ago(26), resolvedAt: ago(22), live: false },
  { id: "n3", kind: "job", key: "job.failed:d3", family: "job.failed", title: "Mirror local backups to the cloud destination failed", message: "rclone: the bucket answered 503; the next scheduled run tries again.", at: ago(50), delivered: true, reason: null, deliveredAt: ago(50), resolvedAt: null, live: false },
  { id: "n4", kind: "notice", key: "drive.reconnected:media", family: "drive.reconnected", title: "The media drive was reconnected automatically", message: "It dropped off USB at 03:12 and was checked and mounted again at 03:14.", at: ago(96), delivered: true, reason: null, deliveredAt: ago(96), resolvedAt: null, live: false },
  { id: "n5", kind: "approval", key: "approval.waiting:0f8b3c1e-1111-4222-8333-444455556666", family: "approval.waiting", title: "Update an app (Immich): approve?", message: "Medium risk. Tap to review it in BoxPilot; nothing runs until you approve it there.", at: ago(120), delivered: true, reason: null, deliveredAt: ago(120), resolvedAt: null, live: false },
] }));
api.post("/notifications/seen", (_request, response) => json(response, { seenAt: now().toISOString() }));
// M60: the audit trail in words, for the Changes page and Today's "since you last looked".
const demoChange = (id, hoursAgo, type, words, extra = {}) => ({ id, at: ago(hoursAgo), cursor: `${ago(hoursAgo)}~${id}`, type, words, who: "alex", failed: type === "job.failed", routine: false, jobId: null, view: null, ...extra });
const demoChanges = [
  demoChange("c1", 0.5, "job.completed", "Done: Back up Immich", { jobId: "j1", view: "catalog" }),
  demoChange("c2", 3, "job.failed", "Failed: Update Immich", { jobId: "j4", view: "catalog" }),
  demoChange("c3", 6, "job.completed", "Done: Update Homepage", { jobId: "j2", view: "catalog" }),
  demoChange("c4", 9, "schedule.created", "Schedule created: Restart the server if an update needs it", { view: "automations" }),
  demoChange("c5", 20, "people.added", "People added: sam", { view: "settings" }),
  demoChange("c6", 26, "job.completed", "Done: Install all package updates", { jobId: "j3", view: "updates", who: "sam" }),
  demoChange("c7", 30, "settings.backup-destination.changed", "Settings backup destination changed", { view: "settings" }),
  demoChange("c8", 50, "job.completed", "Done: Mirror backups to the cloud destination", { view: "backups" }),
];
api.get("/changes", (request, response) => json(response, request.query.before ? { entries: [], next: null, everyone: true } : { entries: demoChanges, next: demoChanges.at(-1).cursor, everyone: true }));
api.post("/changes/look", (_request, response) => json(response, { since: ago(13), first: false, more: false, everyone: true, entries: demoChanges.slice(0, 4) }));
// Check again runs a health round (M88); the demo has no host to look at, so it says it just did.
api.post("/settings/watch/check", (_request, response) => json(response, { checkedAt: now().toISOString(), fresh: true }));
/**
 * Push approvals (M25.2): the panel at the top of the notifications, with the owner's iPhone on and
 * the choices set. The demo never registers a service worker, so nothing can be turned on or pushed.
 */
api.get("/push", (_request, response) => json(response, {
  canSubscribe: true, publicKey: null, problem: null,
  devices: [{ id: "demo-iphone", label: "iPhone", service: "Apple", createdAt: ago(72), lastSentAt: ago(2), lastError: null }],
  settings: { tiers: { low: false, medium: true, high: true }, quietHours: { enabled: true, start: "22:00", end: "07:00" }, ntfy: "fallback", openAt: `https://${host.tailnet}`, timeZone: "Europe/London" },
}));
// The recovery kit's "saved" mark and the sheet printed with it (M61), kept for the demo's life.
let demoRecoveryKit = null;
let demoAwaySheet = { contact: "Sam (my brother), 555-0100", notes: "The server is the black box under the TV. The backup drive is the grey one beside it. Passwords are in the family password manager.", updatedAt: ago(24 * 6) };
api.put("/settings/recovery-kit", (request, response) => { demoRecoveryKit = { savedAt: now().toISOString(), how: request.body?.how === "print" ? "print" : "download" }; json(response, demoRecoveryKit); });
api.get("/settings/away-sheet", (_request, response) => json(response, demoAwaySheet));
api.put("/settings/away-sheet", (request, response) => {
  demoAwaySheet = { contact: String(request.body?.contact ?? "").slice(0, 300), notes: String(request.body?.notes ?? "").slice(0, 4000), updatedAt: now().toISOString() };
  json(response, demoAwaySheet);
});
api.get("/settings/quiet-hours", (_request, response) => json(response, { enabled: true, start: "22:30", end: "07:00", holdHigh: false, held: 0, quietNow: false }));
api.get("/settings/weekly-report", (_request, response) => json(response, { enabled: true, cadence: "Sundays at 09:00", nextDueAt: new Date(Date.now() + 4 * 24 * 3600_000).toISOString(), lastSentAt: ago(72), lastResult: "sent", targetConfigured: true }));
api.get("/settings/weekly-report/preview", (_request, response) => json(response, { title: "Weekly report, nothing failed", message: "Sep 20 to Sep 27: 41 jobs ran, none failed.\nBackups: 7 app backups this week; database backed up today." }));
api.get("/settings/approval-mode", (_request, response) => json(response, { approvalMode: "tiered", modes: ["tiered", "always-password"], elevationTtlMs: 10 * 60_000 }));
// The weekly read of a sleeping drive (M36): off until the owner turns it on, as on a real server.
let demoStorageWake = false;
api.get("/settings/storage-wake", (_request, response) => json(response, { enabled: demoStorageWake }));
api.put("/settings/storage-wake", (request, response) => { demoStorageWake = request.body?.enabled === true; json(response, { enabled: demoStorageWake }); });
// The family status page (M63): a fixed week of looks, and the one link the demo hands out and opens.
const demoFamilyKey = "demoFamilyStatusLinkKey00000000000000000000";
let demoFamily = { link: { createdAt: ago(26) }, title: "Home server", apps: null };
const demoFamilyApps = [
  { id: "jellyfin", name: "Jellyfin", state: "up", uptime: { day: 100, week: 99.6 } },
  { id: "pi-hole", name: "Pi-hole", state: "up", uptime: { day: 100, week: 100 } },
  { id: "immich", name: "Immich", state: "trouble", uptime: { day: 92.4, week: 98.1 } },
  { id: "homeassistant", name: "Home Assistant", state: "up", uptime: { day: 100, week: 99.9 } },
  { id: "open-webui", name: "Open WebUI", state: "off", uptime: { day: null, week: 71.4 } },
];
const demoFamilyPage = () => ({ title: demoFamily.title, checkedAt: ago(0), read: true, apps: demoFamilyApps.filter((entry) => !demoFamily.apps || demoFamily.apps.includes(entry.id)).map(({ name, state, uptime }) => ({ name, state, uptime })) });
const demoFamilyOwner = () => ({ ...demoFamily, installed: demoFamilyApps.map(({ id, name }) => ({ id, name })), preview: demoFamilyPage() });
api.get("/family-status", (request, response) => (demoFamily.link && request.get("x-boxpilot-status-key") === demoFamilyKey ? json(response, demoFamilyPage()) : response.status(404).json({ error: "Not found" })));
// Read-only API tokens (M64): made and revoked for as long as the demo runs.
let demoApiTokens = [{ id: "token-grafana", name: "grafana", createdAt: ago(24 * 9), lastUsedAt: ago(0.1) }];
api.get("/settings/api-tokens", (_request, response) => json(response, { tokens: demoApiTokens }));
api.post("/settings/api-tokens", (request, response) => {
  const name = String(request.body?.name ?? "").trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(name)) return response.status(400).json({ error: "Name the token with up to 40 letters, digits, spaces, dots, dashes and underscores, so you can tell later what uses it" });
  if (demoApiTokens.some((token) => token.name === name)) return response.status(400).json({ error: `A token called ${name} already exists` });
  const token = { id: `token-${demoApiTokens.length + 1}-${Date.now()}`, name, createdAt: now().toISOString(), lastUsedAt: null };
  demoApiTokens = [...demoApiTokens, token];
  return response.status(201).json({ token, secret: `bp_${"demoTokenShownOnce".padEnd(43, "0")}`, tokens: demoApiTokens });
});
api.delete("/settings/api-tokens/:id", (request, response) => {
  if (!demoApiTokens.some((token) => token.id === request.params.id)) return response.status(404).json({ error: "Token not found" });
  demoApiTokens = demoApiTokens.filter((token) => token.id !== request.params.id);
  return json(response, { tokens: demoApiTokens });
});
api.get("/settings/family-status", (_request, response) => json(response, demoFamilyOwner()));
api.put("/settings/family-status", (request, response) => { demoFamily = { ...demoFamily, title: String(request.body?.title ?? "").trim() || "Home server", apps: Array.isArray(request.body?.apps) ? request.body.apps : null }; json(response, demoFamilyOwner()); });
api.post("/settings/family-status/link", (_request, response) => { demoFamily = { ...demoFamily, link: { createdAt: now().toISOString() } }; response.status(201).json({ key: demoFamilyKey, ...demoFamilyOwner() }); });
api.delete("/settings/family-status/link", (_request, response) => { demoFamily = { ...demoFamily, link: null }; json(response, demoFamilyOwner()); });
// Who uses which app (M63): Immich is the owner's and sam's, and signs in through its client;
// Vaultwarden is the owner's alone.
let demoAccess = { immich: { people: ["p2"], clients: ["immich-9f8e7d6c5b4a"] }, vaultwarden: { people: [], clients: [] } };
api.get("/settings/app-access", (_request, response) => json(response, {
  rules: demoAccess,
  people: [{ id: "owner-demo", username: host.owner, role: "owner" }, { id: "p2", username: "sam", role: "viewer" }],
  clients: [{ id: "grafana-a1b2c3d4e5f6", name: "Grafana" }, { id: "immich-9f8e7d6c5b4a", name: "Immich" }],
}));
api.put("/settings/app-access", (request, response) => {
  const { appId, people = null, clients = [] } = request.body ?? {};
  if (typeof appId !== "string") return response.status(400).json({ error: "Say which app, by its id." });
  const next = Object.fromEntries(Object.entries(demoAccess).map(([id, rule]) => [id, { ...rule, clients: rule.clients.filter((client) => !clients.includes(client)) }]));
  next[appId] = { people: Array.isArray(people) ? people : null, clients: Array.isArray(clients) ? clients : [] };
  demoAccess = Object.fromEntries(Object.entries(next).filter(([, rule]) => rule.people !== null || rule.clients.length));
  return json(response, { rules: demoAccess });
});
api.get("/settings/vpn-profile", (_request, response) => json(response, {
  profile: { configured: true, provider: "mullvad", type: "wireguard", wireguardAddresses: "10.64.222.21/32", countries: "Sweden, Netherlands", portForwarding: "off", dot: "on", blockMalicious: "on", blockAds: "on", blockSurveillance: "off", dnsAddress: "", outboundSubnets: "192.168.0.0/16, 10.0.0.0/8", healthTargetAddress: "", hasWireguardKey: true, hasOpenvpnPassword: false, updatedAt: ago(48) },
  providers: ["mullvad", "protonvpn", "nordvpn", "surfshark", "private internet access", "airvpn", "windscribe", "ivpn", "custom"],
  protocols: ["wireguard", "openvpn"],
}));
// Real profiles from the product, resolved against the demo's installed set, so the first page a
// new owner sees is actually exercisable here.
api.get("/setup", async (request, response) => {
  const present = installedFor(scenarioOf(request.get("referer")));
  const status = (id) => (present[id] ? "done" : "ready");
  // The job a ready step would stage, as server/setup-profiles.mjs gives it, so its tier shows (M33.12).
  const jobOf = (step) => (step.kind === "app" ? { operationId: "app.install", parameters: { id: step.appId, values: {} } }
    : step.kind === "prerequisite" ? { operationId: `prerequisite.${step.name}.install`, parameters: {} }
      : step.kind === "unattended" ? { operationId: "apt.unattended.set", parameters: { enabled: true } }
        : step.kind === "foundation" ? { operationId: "vm.foundation.initialize", parameters: {} } : null);
  const profiles = setupProfiles.map((profile) => {
    const steps = profile.steps.map((step) => {
      const state = step.kind === "app" ? status(step.appId) : step.id === "automatic-updates" && Object.keys(present).length ? "done" : "ready";
      return { ...step, status: state, detail: step.kind === "app" && present[step.appId] ? "Already installed" : null, job: state === "ready" ? jobOf(step) : null };
    });
    return { id: profile.id, name: profile.name, icon: profile.icon, description: profile.description, steps, remaining: steps.filter((step) => step.status === "ready").length, blocked: 0 };
  });
  json(response, { firstRun: Object.keys(present).length === 0, installedApps: Object.keys(present).length, appsKnown: true, profiles });
});
api.get("/setup/checklist", (request, response) => json(response, checklistFor(scenarioOf(request.get("referer")))));
function checklistFor(world) {
  // A brand new server has done none of this; that list is the whole point of the page.
  const bare = world === "fresh";
  return buildChecklist(bare
    ? { tailscale: { connected: false }, firewall: { active: false }, firewallProfile: null, unattended: { enabled: false }, notifications: { configured: false }, cloudDestination: null, installedApps: [], samba: { configured: false }, nfs: { configured: false }, ups: { configured: false }, driveChecks: assessDriveChecks({ tools: { smartctl: false, fsckExfat: false }, storage: { devices, fstab, mounts } }),
      protection: { available: true, apps: [] }, verifications: {}, recoveryKit: null, account: { role: "owner", recoveryCodesRemaining: 0 } }
    : { tailscale: { connected: true, dnsName: host.tailnet }, firewall: firewallReport, firewallProfile, unattended: { enabled: true }, notifications: { configured: true, kind: "ntfy" }, cloudDestination: { provider: "b2" }, installedApps: Object.keys(installed), samba: { configured: true }, nfs: { configured: false }, ups: { configured: true }, driveChecks: assessDriveChecks({ tools: { smartctl: true, fsckExfat: true }, storage: { devices, fstab, mounts }, smart: inventory().storage.smart }),
      // Jellyfin's rehearsal is in the job list (v1); the kit was never saved, so it is the step left.
      protection: protectionFixture(), verifications: { jellyfin: { verified: true, at: ago(10.4) } }, recoveryKit: demoRecoveryKit, account: { role: "owner", recoveryCodesRemaining: 8 } });
}
// The whole Virtual Machines page used to answer "not part of the demo", so nobody could look at
// it before it reached a server. These mirror the real route shapes in server/routes/virtualization.mjs.
const demoDomain = (name, state, vcpus, memoryGiB, extra = {}) => ({
  name, uuid: `demo-${name}`, state, vcpus, memoryKiB: memoryGiB * 1024 * 1024, persistent: true, autostart: state === "running",
  managed: true, addresses: state === "running" ? [{ interface: "vnet0", protocol: "ipv4", address: "192.168.122.31" }] : [],
  disks: [{ type: "file", device: "disk", target: "vda", source: `/var/lib/libvirt/images/${name}.qcow2` }],
  interfaces: [{ interface: "vnet0", type: "network", source: "default", model: "virtio", mac: "52:54:00:6f:2a:1c" }],
  snapshotCount: state === "running" ? 2 : 0,
  snapshots: state === "running" ? [{ name: "before-upgrade", manageable: true, current: true, state: "running", location: "internal", parent: null, createdAt: ago(52) }] : [],
  ...extra,
});
api.get("/virtualization/domains", (_request, response) => json(response, demoDomains()));
const demoDomains = () => ({
  connected: true, error: null,
  // libvirt says "shut off"; libvirt.mjs reports it as "stopped", which is what the page acts on.
  domains: [demoDomain("dev-lab", "running", 4, 8), demoDomain("win11-test", "stopped", 2, 4, {
    snapshotCount: 1, snapshots: [{ name: "fresh-install", manageable: true, current: true, state: "stopped", location: "internal", parent: null, createdAt: ago(24 * 9) }],
    guestAgent: null,
  })],
});
api.get("/virtualization/status", (_request, response) => json(response, {
  platform: "linux", architecture: "x86_64", connectionUri: "qemu:///system", ready: true,
  checks: [
    { id: "kvm", label: "KVM acceleration", ok: true, detail: "/dev/kvm is present and readable" },
    { id: "libvirtd", label: "libvirt service", ok: true, detail: "libvirtd.service is active" },
    { id: "qemu", label: "QEMU", ok: true, detail: "qemu-system-x86_64 8.2.2" },
  ],
  tailscale: { installed: true, connected: true, dnsName: host.tailnet, serveUrls: [] },
  setupPlan: { title: "Everything needed is already installed", destructive: false, requiresConsoleApproval: false, commands: [], notes: [] },
  actions: { enabled: true },
}));
api.get("/virtualization/resources", (_request, response) => json(response, {
  connected: true, errors: [],
  networks: [{ name: "default", active: true, autostart: true, persistent: true, bridge: "virbr0" }],
  pools: [{ name: "default", active: true, autostart: true, persistent: true, type: "dir", targetPath: "/var/lib/libvirt/images", capacity: "800 GiB", allocation: "96 GiB", available: "704 GiB", availableBytes: 704 * GiB }],
}));
api.get("/virtualization/console-guidance", (_request, response) => json(response, {
  nativeProxyAvailable: false,
  cockpit: { installed: false, active: false, enabled: false, port: 9090 },
  tailscaleDnsName: host.tailnet, privateUrl: null,
  accessNote: "Install Cockpit to open a VM console in the browser over your tailnet.",
}));
api.get("/virtualization/foundation", (_request, response) => json(response, {
  connectionUri: "qemu:///system", connectionReady: true, ready: true, revision: "1",
  network: { name: "default", exists: true, active: true, autostart: true, persistent: true, compatible: true, bridge: "virbr0" },
  pool: { name: "default", exists: true, active: true, autostart: true, persistent: true, compatible: true, targetPath: "/var/lib/libvirt/images" },
  conflicts: [], planAvailable: false, changes: [],
  boundary: { mutationPerformed: false, browserResourceAccepted: false },
}));
// A VM's way back (M33.12): dev-lab was exported, kept encrypted off the server and restore-tested;
// win11-test's copy has not been test-restored yet. The media library has two installers.
const demoIsos = [
  { name: "ubuntu-24.04.1-live-server-amd64.iso", sizeBytes: 2.6 * GiB, modifiedAt: ago(24 * 40) },
  { name: "debian-12.7.0-amd64-netinst.iso", sizeBytes: 631 * 1024 ** 2, modifiedAt: ago(24 * 12) },
];
api.get("/virtualization/exports", (_request, response) => json(response, { exports: [
  { id: "3d1c9a0e-5b7f-4a61-9c2e-0f4b8d6a1e21", domainName: "dev-lab", domainUuid: "demo-dev-lab", destination: "local-managed", artifactPath: "/var/lib/boxpilot-managed/vm-exports/3d1c9a0e", manifestChecksumSha256: "c".repeat(64), sizeBytes: 11.4 * GiB, protected: true, encrypted: true, restoreDrill: { passed: true }, createdAt: ago(24 * 6) },
  { id: "8a2e4f10-7c3b-4d59-b1e6-2f9d0c7a5b33", domainName: "win11-test", domainUuid: "demo-win11-test", destination: "local-managed", artifactPath: "/var/lib/boxpilot-managed/vm-exports/8a2e4f10", manifestChecksumSha256: "d".repeat(64), sizeBytes: 23.8 * GiB, protected: false, encrypted: false, restoreDrill: { passed: false, reason: "not run" }, createdAt: ago(20) },
] }));
api.get("/virtualization/protection", (_request, response) => json(response, {
  destination: { adapter: "mounted-restic", ready: true, encrypted: true, independent: true, resticVersion: "0.17.3", mount: { target: "/mnt/backup-drive", sourceType: "ext4", independentFilesystem: true, writable: true },
    repositoryId: "e".repeat(64), destinationRevision: "f".repeat(64), destinationFreeBytes: 1.6 * 1024 * GiB, blockers: [], setupCommand: "sudo /opt/boxpilot/scripts/boxpilot-restic-setup.sh", recoveryKeyRequired: true },
  backups: [
    { id: "b7f0c2d4-1e3a-4c5b-8d6e-9f0a1b2c3d4e", exportId: "3d1c9a0e-5b7f-4a61-9c2e-0f4b8d6a1e21", domainName: "dev-lab", domainUuid: "demo-dev-lab", destination: "mounted-restic", repositoryId: "e".repeat(64), snapshotId: "1a".repeat(32), sizeBytes: 9.8 * GiB, encrypted: true, independent: true, repositoryVerified: true, protected: true, retained: true, retention: null, restoreDrill: { passed: true }, createdAt: ago(24 * 6 - 1) },
    { id: "c8a1d3e5-2f4b-4d6c-9e7f-0a1b2c3d4e5f", exportId: "8a2e4f10-7c3b-4d59-b1e6-2f9d0c7a5b33", domainName: "win11-test", domainUuid: "demo-win11-test", destination: "mounted-restic", repositoryId: "e".repeat(64), snapshotId: "2b".repeat(32), sizeBytes: 19.1 * GiB, encrypted: true, independent: true, repositoryVerified: true, protected: false, retained: true, retention: null, restoreDrill: { passed: false, reason: "not run" }, createdAt: ago(19) },
  ],
}));
api.get("/virtualization/retention", (_request, response) => json(response, {
  executable: true, policy: { minimumCopiesPerDomain: 3, minimumAgeDays: 30, requiresProtectedRestoreDrill: true, preserveRecoverySources: true },
  repositoryId: "e".repeat(64), beforeCount: 2, unrecordedSnapshotIds: [], candidates: [], kept: [], blockers: [], changes: [], warnings: [], verification: [],
  prunePerformed: false, spaceReclaimed: false, recovery: "Restore from another retained protected snapshot.", retentionRuns: [],
}));
api.get("/virtualization/recoveries", (_request, response) => json(response, { recoveries: [] }));
api.get("/virtualization/media", (_request, response) => json(response, {
  inbox: { path: "/var/lib/boxpilot-managed/vm-media-inbox", candidates: [] },
  library: { path: "/var/lib/libvirt/boot", images: demoIsos },
  limits: { maximumIsoBytes: 16 * GiB },
  boundary: { browserPathAccepted: false, arbitraryDestinationAccepted: false, checksumVerifiedDuringImport: true, existingMediaOverwritten: false, mutationPerformed: false },
}));
api.get("/virtualization/planning-options", (_request, response) => json(response, {
  mediaRoot: "/var/lib/libvirt/boot", mediaError: null, isoImages: demoIsos, hostCapacity: { cpuThreads: 16, memoryMiB: 32 * 1024 },
  limits: { vcpus: { minimum: 1, maximum: 16 }, memoryMiB: { minimum: 1024, maximum: 28 * 1024 }, diskGiB: { minimum: 8, maximum: 700 } },
  profiles: [{ id: "ubuntu-24.04", label: "Ubuntu 24.04 LTS", osVariant: "ubuntu24.04", minimumMemoryMiB: 2048, minimumDiskGiB: 20 }, { id: "debian-12", label: "Debian 12", osVariant: "debian12", minimumMemoryMiB: 1024, minimumDiskGiB: 10 }, { id: "windows-11", label: "Windows 11", osVariant: "win11", minimumMemoryMiB: 4096, minimumDiskGiB: 64 }],
  networks: [{ name: "default", kind: "NAT", recommended: true }], firmware: ["uefi", "bios"],
}));
// Which automation this server in particular should have, with the evidence for it (M24.1).
// Only what is not already on the list: suggestFlows filters out anything the owner has, so a
// suggestion sitting next to "on your list" would be a shape the real thing cannot produce.
// A dry run (M64): each step as the palette names it, with nothing that would stop it.
const demoDryRun = (name, steps) => ({ name, wouldRun: true, refusals: [], steps: (Array.isArray(steps) ? steps : []).map((step, index) => {
  const listed = operationRegistry.get(step?.operationId);
  return { step: index + 1, operationId: step?.operationId ?? null, title: listed?.title ?? String(step?.operationId ?? "Unknown step"), risk: listed?.risk ?? null, fillsIn: [], reads: [], condition: step?.when ?? null, onFailure: step?.onFailure === "continue" ? "continue" : "stop", retry: Number(step?.retry) || 0, problem: null };
}) });
api.get("/flows/:id/dry-run", (request, response) => {
  const flow = { "flow-1": { name: "Update night", steps: [{ operationId: "host.snapshot.create" }, { operationId: "apt.refresh" }, { operationId: "apt.upgrade" }] }, "flow-2": { name: "Belt and braces", steps: [{ operationId: "controller.backup.create" }, { operationId: "backup.sync", when: { value: "{{ steps.backup.changed }}" }, onFailure: "continue" }] }, "flow-3": { name: "Reconnect /mnt/media when it drops", steps: [{ operationId: "storage.remount" }] } }[request.params.id];
  return flow ? json(response, { dryRun: demoDryRun(flow.name, flow.steps) }) : response.status(404).json({ error: "Flow not found" });
});
api.post("/flows/dry-run", (request, response) => json(response, { dryRun: demoDryRun(String(request.body?.name ?? "Draft"), request.body?.steps) }));
api.get("/flows/suggestions", (_request, response) => json(response, { suggestions: [
  { slug: "tidy-docker", name: "Tidy Docker", description: "Reclaim orphaned image layers and build cache.", because: "9 GB of Docker layers and build cache nothing is using. It comes back on its own if it is ever needed." },
] }));
api.get("/flows", (_request, response) => json(response, {
  flows: [
    { id: "flow-1", name: "Update night", steps: [{ operationId: "host.snapshot.create", parameters: {} }, { operationId: "apt.refresh", parameters: {} }, { operationId: "apt.upgrade", parameters: {} }],
      createdBy: "owner-demo", risk: "medium", running: false, createdAt: ago(200), updatedAt: ago(200), lastRunAt: ago(30), lastResult: "completed", lastJobIds: ["j1", "j2", "j3"],
      frequency: "weekly", minute: 0, hour: 3, weekday: 0, enabled: true, nextDueAt: ago(-96), triggerFlowId: null, webhookEnabled: true },
    { id: "flow-2", name: "Belt and braces", steps: [{ operationId: "controller.backup.create", parameters: {}, name: "backup" }, { operationId: "backup.sync", parameters: {}, when: { value: "{{ steps.backup.changed }}" }, onFailure: "continue" }],
      createdBy: "owner-demo", risk: "medium", running: false, createdAt: ago(100), updatedAt: ago(100), lastRunAt: ago(5), lastResult: "completed (1 step skipped by condition)", lastJobIds: ["d3", null],
      frequency: null, minute: null, hour: null, weekday: null, enabled: true, nextDueAt: null, triggerFlowId: "flow-1", webhookEnabled: false },
    { id: "flow-3", name: "Reconnect /mnt/media when it drops", steps: [{ operationId: "storage.remount", parameters: { name: "media" } }],
      createdBy: "owner-demo", risk: "medium", running: false, createdAt: ago(300), updatedAt: ago(300), lastRunAt: null, lastResult: null, lastJobIds: [],
      frequency: null, minute: null, hour: null, weekday: null, enabled: true, nextDueAt: null, triggerFlowId: null, webhookEnabled: false, triggerDrive: "media" },
  ],
  shelf: [
    { slug: "update-night", name: "Update night", description: "Snapshot, refresh, then install every update.", steps: [{ operationId: "host.snapshot.create", parameters: {} }, { operationId: "apt.refresh", parameters: {} }, { operationId: "apt.upgrade", parameters: {}, retry: 1 }] },
    { slug: "belt-and-braces", name: "Belt and braces", description: "Back up the database, then copy it off this server.", steps: [{ operationId: "controller.backup.create", parameters: {} }, { operationId: "backup.sync", parameters: {} }] },
    { slug: "tidy-docker", name: "Tidy up Docker", description: "Reclaim disk from unused images and layers.", steps: [{ operationId: "docker.prune", parameters: {} }] },
    { slug: "free-space-when-full", name: "Free space when the disk fills", description: "Clean up Docker when the root disk is nearly full.", steps: [{ operationId: "docker.prune", parameters: {} }], reactsTo: "storage.root.full" },
  ],
  alertTriggers: Object.entries(alertTriggers).map(([id, words]) => ({ id, words })),
  palette: [
    { operationId: "host.snapshot.create", title: "Create a machine snapshot", risk: "medium", description: "", fields: [] },
    { operationId: "apt.refresh", title: "Refresh package lists", risk: "low", description: "", fields: [] },
    { operationId: "apt.upgrade", title: "Install package updates", risk: "medium", description: "", fields: [] },
    { operationId: "controller.backup.create", title: "Back up BoxPilot's database", risk: "low", description: "", fields: [] },
    { operationId: "backup.sync", title: "Copy backups to the backup drive", risk: "medium", description: "", fields: [] },
    { operationId: "docker.prune", title: "Clean up Docker disk space", risk: "medium", description: "", fields: [] },
    { operationId: "homepage.sync", title: "Sync Homepage with installed apps", risk: "low", description: "", fields: [{ name: "host", type: "string", optional: true, enum: null, default: null }] },
    { operationId: "http.request", title: "Send an HTTP request", risk: "medium", description: "Call a webhook or API from this server.", fields: [
      { name: "url", type: "string", optional: false, enum: null, default: null },
      { name: "method", type: "string", optional: true, enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], default: null },
      { name: "body", type: "string", optional: true, enum: null, default: null },
      { name: "credentialName", type: "string", optional: true, enum: null, default: null },
    ] },
  ],
}));
// Schedules added in the demo stay for as long as it runs, so a page that sets one up sees it.
const addedSchedules = [];
api.get("/schedules", (_request, response) => json(response, { schedules: [
  ...addedSchedules,
  { id: "s1", operationId: "app.backup", parameters: { subject: "immich" }, frequency: "daily", minute: 0, hour: 3, weekday: null, enabled: true, title: "Back up application data", cadence: "daily at 03:00", createdBy: "owner-demo", createdAt: ago(200), nextDueAt: ago(-8), lastRunAt: ago(16), lastResult: "completed", lastOutcome: "ran", lastReason: null },
  { id: "s2", operationId: "backup.cloud.sync", parameters: {}, frequency: "daily", minute: 30, hour: 4, weekday: null, enabled: true, title: "Mirror local backups to the cloud destination", cadence: "daily at 04:30", createdBy: "owner-demo", createdAt: ago(200), nextDueAt: ago(-7), lastRunAt: ago(26), lastJobId: "d3", lastResult: "completed", lastOutcome: "ran", lastReason: null },
  { id: "s3", operationId: "apt.refresh", parameters: {}, frequency: "weekly", minute: 0, hour: 5, weekday: 0, enabled: true, title: "Refresh package lists", cadence: "Sundays at 05:00", createdBy: "owner-demo", createdAt: ago(400), nextDueAt: ago(-60), lastRunAt: ago(108), lastJobId: "j2", lastResult: "completed", lastOutcome: "ran", lastReason: null },
  { id: "s4", operationId: "app.vpn.killswitch.drill", parameters: { subject: "qbittorrent" }, frequency: "weekly", minute: 0, hour: 4, weekday: 0, enabled: true, overdue: false, title: "Prove the kill switch", cadence: "Sundays at 04:00", createdBy: "owner-demo", createdAt: ago(400), nextDueAt: ago(-90), lastRunAt: ago(60), lastResult: "completed", lastOutcome: "ran", lastReason: null },
] }));
// Reconnecting a drive automatically (M26.5): /mnt/media is armed, which is also its automation.
const autoReconnectLimits = { cooldownMinutes: 30, maxAttempts: 3, windowHours: 24 };
api.get("/drives/auto-reconnect", (_request, response) => json(response, { limits: autoReconnectLimits, drives: {
  media: { flowId: "flow-3", flowName: "Reconnect /mnt/media when it drops", enabled: true, held: false, heldSince: null, heldBecause: null, attempts: 1, lastAttemptAt: ago(40), lastOutcome: "reconnected", lastCheckFoundErrors: false },
} }));
api.get("/system/update", (_request, response) => json(response, { current: { version: productVersion, tag: `v${productVersion}` }, latest: { tag: `v${productVersion}`, version: productVersion, publishedAt: ago(30), url: "https://github.com/AES256Afro/BoxPilot/releases" }, updateAvailable: false, checkedAt: now().toISOString(), error: null }));
// Node.js, PHP and Python (Updates, Runtimes): BoxPilot's own Node behind a security release, PHP
// with Ubuntu's fix waiting, Python current, and a second Node beside. The page's own code joins
// the fictional server to fictional releases, so its states are the ones a real server shows.
const demoReleases = () => {
  const read = (lines, more = {}) => ({ value: { lines }, readAt: ago(0.3), error: null, ...more });
  return {
    node: read([{ line: 26, newest: "26.15.1", date: "2026-12-17", npm: "11.21.3", lts: true, security: [] }, { line: 24, newest: "24.24.0", date: "2026-12-07", npm: "11.21.3", lts: true, security: ["24.24.0"] }, { line: 22, newest: "22.24.0", date: "2026-12-07", npm: "10.9.9", lts: true, security: ["22.24.0"] }]),
    nodeSupport: read([{ line: "26", supportedUntil: "2029-04-30" }, { line: "24", supportedUntil: "2028-04-30" }, { line: "22", supportedUntil: "2027-04-30" }]),
    php: read([{ line: "8.6", newest: "8.6.1", supportedUntil: "2030-12-31" }, { line: "8.3", newest: "8.3.30", supportedUntil: "2027-12-31" }]),
    python: read([{ line: "3.15", newest: "3.15.3", supportedUntil: "2031-10-31" }, { line: "3.12", newest: "3.12.12", supportedUntil: "2028-10-31" }], { readAt: ago(1.3), error: "it did not answer in time", failedAt: ago(0.3) }),
  };
};
const demoRuntimes = () => ({
  architecture: "x64",
  node: {
    boxpilot: { link: "/usr/local/bin/node", path: "/opt/node-v24.19.0/bin/node", version: "24.19.0", line: 24, folder: "/opt/node-v24.19.0", managed: true, problem: null, npm: "11.17.0", globals: [{ name: "pnpm", version: "11.2.0" }, { name: "typescript", version: "6.0.2" }] },
    beside: [{ line: 26, version: "26.15.1", folder: "/opt/node-v26.15.1", npm: "11.21.3", globals: [] }],
    kept: [], switch: null,
  },
  php: { lines: [{ line: "8.3", package: "php8.3-cli", version: "8.3.6-0ubuntu0.24.04.8", upstream: "8.3.6", candidate: "8.3.6-0ubuntu0.24.04.9", inUse: true, updates: ["php8.3-cli", "php8.3-common", "php8.3-opcache"], security: true }], offered: "8.3", offeredVersion: "2:8.3+93ubuntu2" },
  python: { lines: [{ line: "3.12", package: "python3.12", version: "3.12.3-1ubuntu0.8", upstream: "3.12.3", candidate: "3.12.3-1ubuntu0.8", inUse: true, updates: [], security: false }] },
  ubuntuNode: null, listsReadAt: ago(0.4), problems: [],
  docker: { package: "docker-ce", version: "5:29.1.3-1~ubuntu.24.04~noble", upstream: "29.1.3", candidate: "5:29.1.3-1~ubuntu.24.04~noble", updates: [], security: false },
  packages: inspections["apt.upgradable.inspect"].upgradable.map((item) => ({ name: item.name, security: /security/.test(item.suite) })),
});
// The command-line tools beside them: one behind, a new major version, one held for its Python, one
// of the owner's own. In "trouble" npmjs.com does not answer; "fresh" has none yet.
const demoTools = (scenario) => ({
  composer: { own: scenario === "fresh" ? null : { path: "/usr/local/bin/composer", version: "2.11.2", problem: null }, ubuntu: { version: null, upstream: null, candidate: "2.7.1-2" } },
  pipx: scenario === "fresh" ? { ubuntu: { version: null, upstream: null, candidate: "1.4.3-1" }, owners: [] } : { ubuntu: { version: "1.4.3-1", upstream: "1.4.3", candidate: "1.4.3-1" }, owners: [
    { owner: null, tools: [{ venv: "ansible-lint", name: "ansible-lint", version: "26.10.0", pinned: false, python: "3.12.3", fromPypi: true, apps: ["ansible-lint"] }] },
    { owner: "alex", tools: [{ venv: "yt-dlp", name: "yt-dlp", version: "2026.11.12", pinned: false, python: "3.12.3", fromPypi: true, apps: ["yt-dlp"] }, { venv: "house-notes", name: "house-notes", version: "0.3.0", pinned: false, python: "3.12.3", fromPypi: false, apps: ["house-notes"] }] },
  ] },
  problems: [],
});
const demoToolReleases = (scenario) => {
  const read = (value) => ({ value, readAt: ago(0.3), error: null });
  const npm = (latest, lines, node = null) => ({ ...read({ latest, node, lines: Object.fromEntries(lines.map((version) => [version.split(".")[0], { version, node }])) }), ...(scenario === "trouble" ? { readAt: ago(5), error: "it answered 503", failedAt: ago(0.3) } : {}) });
  return {
    composer: read({ latest: "2.11.4", php: "7.2.5" }), "npm:npm": npm("12.2.3", ["11.21.3", "12.2.3"]), "npm:pnpm": npm("11.2.0", ["11.2.0"]), "npm:typescript": npm("7.1.2", ["6.0.4", "7.1.2"]),
    "pypi:yt-dlp": read({ latest: "2026.12.12", python: ">=3.11" }), "pypi:ansible-lint": read({ latest: "26.12.0", python: ">=3.13" }),
  };
};
const demoUpdates = (scenario) => ({ report: demoRuntimes(), releases: demoReleases(), tools: demoTools(scenario), toolReleases: demoToolReleases(scenario) });
api.get("/runtimes", (request, response) => json(response, describeRuntimes({ ...demoUpdates(scenarioOf(request.get("referer"))), now: now() })));
// Where this BoxPilot came from (the GitHub page, M33.10): the public metadata the server reads,
// with a fictional commit and fictional digests.
const demoCommit = (sha, hours) => ({ sha, url: `https://github.com/AES256Afro/BoxPilot/commit/${sha}`, committedAt: ago(hours), verification: { reportedBy: "github-api", verified: true, reason: "valid", verifiedAt: ago(hours) } });
api.get("/integrations/github", (_request, response) => json(response, {
  fetchedAt: ago(0.1), cacheTtlSeconds: 900, source: "GitHub public REST API without authentication",
  repositories: [{
    id: "boxpilot", owner: "AES256Afro", repository: "BoxPilot", purpose: "BoxPilot control-plane source", fullName: "AES256Afro/BoxPilot", url: "https://github.com/AES256Afro/BoxPilot",
    status: "available", visibility: "public", archived: false, defaultBranch: "main", pushedAt: ago(3), head: demoCommit("5d0c1f2e3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d", 3),
    latestRelease: {
      tagName: `v${productVersion}`, name: `BoxPilot ${productVersion}`, url: `https://github.com/AES256Afro/BoxPilot/releases/tag/v${productVersion}`, publishedAt: ago(30), targetCommitish: "main",
      draft: false, prerelease: false, immutable: false, commit: demoCommit("9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b", 31),
      assets: [
        { name: `boxpilot-${productVersion}.tar.gz`, sizeBytes: 8_412_331, contentType: "application/gzip", digest: `sha256:${"4f".repeat(32)}` },
        { name: `boxpilot-${productVersion}.tar.gz.sha256`, sizeBytes: 96, contentType: "text/plain", digest: null },
      ],
      assetsWithGithubReportedDigest: 1,
    },
  }],
  boundary: { repositoryAllowlist: ["AES256Afro/BoxPilot"], tokenConfigured: false, credentialsAccepted: false, repositoryWrites: false, cloneOrDownload: false, webhookConfigured: false, workflowDispatch: false, installationSupported: false, localDigestVerification: false },
  limitations: [
    "These figures are what GitHub reports. Updates are checked on this server when you install them (System, BoxPilot update).",
  ],
}));
// Times the server went down without shutting down (2026-09-29). None in the lived-in world; the
// trouble world has the owner's power cut, placed on this fictional server. "Got it" is accepted
// and, like every mutation here, nothing is kept.
api.get("/power/outages", (_request, response) => json(response, { outages: [], unacknowledged: 0 }));
api.post("/power/outages/:id/acknowledge", (request, response) => response.json({ outage: { id: request.params.id, acknowledged: { at: now().toISOString(), by: "owner-demo" } } }));
api.get("/power/ups/detect", (_request, response) => json(response, { devices: [{ vendorId: "051d", productId: "0002", manufacturer: "American Power Conversion", product: "Back-UPS ES 700G", driver: "usbhid-ups", confidence: "vendor-id", sysfs: "1-3" }], nutInstalled: true }));
api.get("/power/overview", (_request, response) => json(response, { ups: upsReading, events: powerEvents(), eventsAvailable: "yes", policy: powerPolicy, guidance: powerOnGuidance({ boardVendor: "ASUSTeK COMPUTER INC.", upsConfigured: true }) }));
api.get("/firewall/overview", (_request, response) => json(response, {
  report: firewallReport, reportError: null, web: { port: 8787, lanExposed: false }, protected: protectedRules({ webPort: 8787, webHost: "127.0.0.1" }), profiles, services, riskyPorts, current: firewallProfile,
  advice: adviseFirewall({ report: firewallReport, listeners, apps: [{ id: "immich", name: "Immich", ports: [{ port: 2283, protocol: "tcp", label: "Web UI and mobile app" }] }], current: firewallProfile, fail2ban, webPort: 8787, webHost: "127.0.0.1" }),
}));
api.get("/firewall/plan", (request, response) => json(response, buildPlan({ profileId: request.query.profile ?? "home-server", serviceIds: typeof request.query.services === "string" && request.query.services ? request.query.services.split(",") : [], replace: request.query.replace === "true", sshRateLimit: request.query.sshRateLimit === "true", webPort: 8787, webHost: "127.0.0.1" })));
api.get("/storage/overview", (_request, response) => json(response, storageOverview));
// Thirty days of the SMART sampler (M31.2): the NVMe slowly wearing, the USB disk steady.
api.get("/storage/smart-history", (_request, response) => {
  const day = (offset) => new Date(now().getTime() - offset * 24 * 60 * 60 * 1000).toISOString();
  const samples = (make) => Array.from({ length: 30 }, (_value, index) => ({ at: day(29 - index), ...make(index) }));
  json(response, { disks: [
    { device: "/dev/nvme0n1", days: 29, wearChange: 1, errorChange: 0, samples: samples((index) => ({ temperatureCelsius: Math.round(41 + 3 * Math.sin(index / 3)), percentageUsed: index < 15 ? 2 : 3, mediaErrors: 0 })) },
    { device: "/dev/sda", days: 29, wearChange: null, errorChange: 0, samples: samples((index) => ({ temperatureCelsius: Math.round(35 + 1.5 * Math.sin(index / 4 + 1)), percentageUsed: null, mediaErrors: 0 })) },
  ] });
});
// The media drive's last test for bad sectors: a place that failed in the spring and reads now.
api.get("/storage/drive-tests", (_request, response) => json(response, { tests: [{
  tested: true, name: "media", mountpoint: "/mnt/media", disk: "/dev/sda", diskBytes: 4000 * GiB, verdict: "old", testedAt: ago(24 * 6),
  blocksRead: 2001, sampled: 2000, bytesRead: 2001 * 1024 ** 2, slowBlocks: 0, stopped: null, failingSectors: 0, newlyFound: 0, oldPlaces: 1, oldLastAt: ago(24 * 150),
  damagedFiles: [], damagedFilesystem: false, filesComplete: true, smartRead: true,
  before: { remapped: 0, unreadable: 0, mediaErrors: null }, after: { remapped: 0, unreadable: 0, mediaErrors: null }, link: { resets: 0, disconnects: 0, lastAt: null }, restarted: ["bp-jellyfin"], restartFailed: [],
}] }));
// Thirty daily sizes ending at `gib`, growing about `perDay` GiB a day (M31.4).
const dailySizes = (gib, perDay) => Array.from({ length: 30 }, (_value, index) => ({ at: new Date(now().getTime() - (29 - index) * 24 * 60 * 60 * 1000).toISOString(), bytes: Math.round((gib - perDay * (29 - index) + (index % 3) * perDay * 0.2) * 1024 ** 3) }));
api.get("/storage/forecast", (_request, response) => json(response, { tracking: 2, forecasts: [
  { target: "/mnt/media", daysToFull: 11, availableBytes: 214 * 1024 ** 3, totalBytes: 4000 * 1024 ** 3, samples: 14 },
  { target: "/", daysToFull: 63, availableBytes: 41 * 1024 ** 3, totalBytes: 234 * 1024 ** 3, samples: 14 },
// What each app's folders hold and how fast they are growing (M23.1). The download client is
// running away with the drive while the library it feeds has barely moved.
], usage: [
  { appId: "qbittorrent", path: "/srv/media/torrents", mount: "/", bytes: 1340 * 1024 ** 3, grewBytes: 246 * 1024 ** 3, days: 7, sharedWith: ["qbittorrent", "sonarr"], series: dailySizes(1340, 35) },
  { appId: "sonarr", path: "/srv/media/torrents", mount: "/", bytes: 1340 * 1024 ** 3, grewBytes: 246 * 1024 ** 3, days: 7, sharedWith: ["qbittorrent", "sonarr"], series: dailySizes(1340, 35) },
  { appId: "jellyfin", path: "/srv/media", mount: "/", bytes: 2180 * 1024 ** 3, grewBytes: 12 * 1024 ** 3, days: 7, series: dailySizes(2180, 1.7) },
  { appId: "nextcloud", path: "/srv/documents", mount: "/", bytes: 48 * 1024 ** 3, grewBytes: 0, days: 7 },
], lastMeasured: { at: ago(9), sampled: 4, unmeasured: 0, error: null } }));   // ago() is hours: last night's sweep
api.get("/storage/shares/discover", (_request, response) => json(response, { devices: [{ address: "192.168.50.30", name: "nas.local", smb: true, nfs: true, mac: "02:00:00:aa:00:30", interface: "eno1" }], scanned: 253, interfaces: ["eno1 192.168.50.20/24"] }));
api.get("/storage/samba", (_request, response) => json(response, { installed: true, running: true, configured: true, error: null, config: { managed: true, workgroup: "WORKGROUP", scope: "tailscale", interfaces: ["lo", "tailscale0"], shares: [{ name: "Media", path: "/mnt/media", comment: "Films and series", readOnly: true, guest: true, users: [], forceUser: host.owner, ownerUid: 1000 }, { name: "Documents", path: "/srv/documents", comment: null, readOnly: false, guest: false, users: [host.owner, "sam"], forceUser: host.owner, ownerUid: 1000, recycle: true, recycleBytes: 2415919104 }] }, users: [host.owner, "sam"], tailscaleDnsName: host.tailnet, tailscaleAddress: host.tailscaleIp, lanAddress: host.lan, discovery: { installed: false, running: false } }));
api.get("/storage/nfs", (_request, response) => json(response, { installed: true, running: false, configured: false, error: null, config: { managed: false, scope: "tailscale", exports: [] }, tailscaleDnsName: host.tailnet, tailscaleAddress: host.tailscaleIp, lanAddress: host.lan }));
api.get("/people", (_request, response) => json(response, { people: [{ id: "owner-demo", username: host.owner, role: "owner", createdAt: ago(900) }, { id: "p2", username: "sam", role: "viewer", createdAt: ago(300) }] }));
// The Repair page's problem sweep. The trouble world shows the failure that actually happened:
// a USB drive that came back under a new name, leaving the mount pointing at nothing.
api.get("/diagnostics/runtime", (_request, response) => {
  const snapshot = (rss, heap, fileCache) => ({ checkedAt: now().toISOString(), version: productVersion, uptimeSeconds: 3600, processMemory: { rss, heapUsed: heap, external: 2 * 1024 ** 2 }, cpu: { percentOfOneCore: 0.12, intervalMs: 5000 }, eventLoopBusyPercent: 0.5, cgroup: { available: true, fileCacheBytes: fileCache, anonymousBytes: heap * 2, oomKills: 0 } });
  json(response, { web: snapshot(120 * 1024 ** 2, 32 * 1024 ** 2, 2 * 1024 ** 2), helper: snapshot(156 * 1024 ** 2, 48 * 1024 ** 2, 4 * 1024 ** 3), helperAvailable: true, transport: { active: 0, completed: 42, failed: 0 } });
});

// Repair's scan (M35), from the real detectors and the real ledger, so the demo shows exactly what a
// server in each world would: the default world's apps that have never been backed up, and in the
// trouble world what happened on the owner's server, placed on this fictional one. /mnt/media went
// read-only with Jellyfin and qBittorrent bound to it and a PC holding the Media share, and the
// reconnect was refused as busy; ntfy runs here while nothing is sent to it; two apps lost their
// containers to a Docker cleanup; a share root owns; an exFAT drive mounted without an owner.
const protectionFixture = () => inspections["app.backup.protection"];
const demoContainers = [
  { name: "bp-jellyfin", appId: "jellyfin", appName: "Jellyfin", binds: ["/mnt/media"] },
  { name: "bp-qbittorrent", appId: "qbittorrent", appName: "qBittorrent", binds: ["/mnt/media/torrents", "/srv/media"] },
  { name: "bp-immich", appId: "immich", appName: "Immich", binds: ["/mnt/photos"], startedAt: ago(30) },
];
const missing = (id) => ({ record: `/var/lib/boxpilot-managed/catalog/${id}/boxpilot.json`, project: `/var/lib/boxpilot-managed/catalog/${id}/compose.yaml`, projectPresent: true, container: `bp-${id}` });
// The owner's power cut (2026-09-29), on this server: the power went five and a half hours ago and it
// stayed off until someone pressed the button, 3 h 36 min later. Pi-hole went down with it. It came
// back with Tailscale's resolver in /etc/resolv.conf and /boot/efi still marked.
const powerCut = { id: "7a0b2f1c3d4e5f60718293a4b5c6d7e8", stoppedAt: ago(5.5), backAt: ago(1.9), offForMs: (3 * 60 + 36) * 60_000, cause: "power",
  resetReason: { code: "0x00200800", text: "ACPI power state transition occurred" }, evidence: [], dnsApps: ["Pi-hole"], ups: false, detectedAt: ago(1.88), acknowledged: null };
const troubleLookups = () => ({
  available: true, checkedAt: now().toISOString(), nssWorks: false,
  names: [{ name: "github.com", ok: false, addresses: [], error: "no answer" }, { name: "registry-1.docker.io", ok: false, addresses: [], error: "no answer" }],
  resolvConf: { kind: "file", target: null, stub: false, nameservers: ["100.100.100.100"], generatedBy: "tailscale", tailscaleBackup: "../run/systemd/resolve/stub-resolv.conf" },
  resolved: { active: true, stubPresent: true, stubAnswers: { ok: true, addresses: ["140.82.121.4"], error: null }, resolves: true },
  tailscale: { running: true, acceptDns: true, dnsWarnings: ["Tailscale failed to fetch the DNS configuration of your device: exit status 1"] },
  internet: { reachable: true, probes: [{ host: "1.1.1.1", port: 443, ok: true }, { host: "9.9.9.9", port: 443, ok: true }] },
  dnsServer: { name: "Pi-hole", address: host.lan, running: true, answers: true },
});
const troubleFacts = () => ({
  now: Date.now(),
  hostname: host.hostname,
  nameLookups: troubleLookups(),
  mounts: [
    { target: "/", source: "/dev/mapper/ubuntu--vg-ubuntu--lv", fstype: "ext4", managedName: null },
    { target: "/boot/efi", source: "/dev/nvme0n1p1", fstype: "vfat", managedName: null },
    { target: "/mnt/media", source: "/dev/sda1", fstype: "ext4", readOnly: true, managedName: "media", options: "defaults,nofail", sizeBytes: 4000 * GiB },
    { target: "/mnt/backup-drive", source: "/dev/sdb1", fstype: "exfat", readOnly: false, managedName: "backup-drive", options: "defaults,nofail,x-systemd.before=docker.service,x-systemd.device-timeout=30s" },
  ],
  devices: [{ path: "/dev/sda", transport: "usb" }, { path: "/dev/sda1", transport: "usb" }, { path: "/dev/sdb", transport: "usb" }, { path: "/dev/sdb1", transport: "usb" }, { path: "/dev/nvme0n1", transport: "nvme" }],
  unclean: { available: true, events: [
    { device: "/dev/sda1", driver: "EXT4-fs", at: ago(9), message: "EXT4-fs (sda1): error count since last fsck: 4" },
    { device: "/dev/nvme0n1p1", driver: "FAT-fs", at: ago(1.9), message: "FAT-fs (nvme0n1p1): Volume was not properly unmounted. Some data may be corrupt. Please run fsck." },
  ] },
  tools: { fsckExfat: true, fsckFat: true },
  fstab: [{ device: "UUID=AB12-CD34", mountpoint: "/boot/efi", managedName: null, pass: 1 }],
  driveChecks: { media: { checkedAt: ago(24 * 20), clean: true } },
  containers: demoContainers,
  remountedTargets: ["/mnt/photos"],
  sambaShares: [{ name: "Media", path: "/mnt/media" }, { name: "Documents", path: "/srv/documents" }],
  shares: [{ name: "Documents", path: "/srv/documents", readOnly: false, forceUser: null, ownerUid: 0 }],
  samba: { configured: true, scope: "lan", shareCount: 2, discoveryRunning: false },
  apps: [
    { id: "qbittorrent", name: "qBittorrent", dataFolders: ["/srv/media"], folderProblems: [{ path: "/srv/media", volume: "Media folder", reason: "owned by user root, while the app runs as user 1000", ownerUid: 0, appUid: 1000 }] },
    { id: "jellyfin", name: "Jellyfin", dataFolders: ["/mnt/media"] },
    // Stopped on purpose last night and deleted by the 03:00 clean-up: it comes back stopped.
    { id: "homepage", name: "Homepage", installedAt: ago(24 * 40), stoppedAt: ago(13), missingContainer: missing("homepage") },
    { id: "scrutiny", name: "Scrutiny", installedAt: ago(24 * 52), missingContainer: missing("scrutiny") },
    // Dockge on the owner's server (2026-09-29): on the home network, every address, and served on the
    // tailnet at the same port. The clean-up removed its container, and Tailscale took the port.
    { id: "uptime-kuma", name: "Uptime Kuma", installedAt: ago(24 * 30), missingContainer: missing("uptime-kuma"), published: [{ id: "web", host: 3001, protocol: "tcp", bind: "0.0.0.0", fixed: false, web: true }] },
  ],
  listeners: [{ protocol: "tcp", address: host.tailscaleIp, port: 3001, scope: "address" }],
  serves: [{ dnsName: host.tailnet, port: 3001, target: "http://127.0.0.1:3001" }],
  lanAddress: host.lan,
  pruneRuns: [{ at: ago(24 * 7 + 9), scheduled: true, frequency: "daily" }, { at: ago(9), scheduled: true, frequency: "daily" }],
  protection: protectionFixture(),
  schedules: [{ operationId: "app.backup", parameters: { id: "immich" }, enabled: true }],
  notifications: { configured: false },
  ntfy: { installed: true, running: true },
});
// The reconnect the owner tried, as it failed then: the old remount stopped at "target is busy".
const refusedRemount = { id: "t4", type: "op:storage.remount", title: "Reconnect a drive", state: "failed", risk: "medium", result: null, createdAt: ago(1.2), updatedAt: ago(1.19), approvals: [],
  parameters: { name: "media" }, error: "/mnt/media is in use, so it was left alone: umount: /mnt/media: target is busy. Stop whatever is using it — an app with that folder mounted, or the file server — and try again.",
  steps: [{ name: "apply", state: "running", detail: "Running Reconnect a drive", createdAt: ago(1.2) }, { name: "apply", state: "failed", detail: "Reconnect a drive failed: /mnt/media is in use, so it was left alone", createdAt: ago(1.19) }] };
/**
 * Whether the house keeps its DNS with homebox off (M39.2), judged by the product's own rules from
 * facts per world: the lease names only homebox (the 2026-09-29 outage's shape); the unwell world's
 * router passes lookups to a Pi-hole that is stopped, with the check after a power cut failing; a
 * new server has nothing on it that the house leans on.
 */
function resilienceFor(world) {
  const healthy = { answering: true, resolving: true, blocking: true, error: null };
  const facts = world === "fresh"
    ? { handedOut: { source: "dhcp", via: "systemd-networkd", servers: [host.gateway], dhcpServer: host.gateway }, servesDns: false, answers: { [host.gateway]: { ...healthy, blocking: false } } }
    : world === "trouble"
      ? { handedOut: { source: "dhcp", via: "systemd-networkd", servers: [host.gateway], dhcpServer: host.gateway }, servesDns: true, answers: { [host.gateway]: healthy }, canary: { router: host.gateway, forwards: true } }
      // homebox's address is set by hand, so no lease: Pi-hole's own log says eight devices ask it directly.
      : { handedOut: { source: "pihole-log", via: "Pi-hole's query log", servers: [host.lan], dhcpServer: host.gateway }, servesDns: true, answers: { [host.lan]: healthy },
        askers: { available: true, window: "hour", queries: 1840, lanClients: 8, routerQueries: 0, routerAsks: false } };
  const verdict = judgeResilience({ selfAddresses: [host.lan, host.tailscaleIp], gateway: host.gateway, rehearsal: null, ...facts }, { now: now(), hostname: host.hostname });
  // After the power cut the unwell world had: Pi-hole came back, this server's own lookups did not
  // (the 2026-09-29 resolv.conf trap), which is also why its heartbeat is failing.
  const afterOutage = world === "trouble" ? { at: ago(0.3), ok: false, outage: { id: "demo-outage", stoppedAt: ago(4), backAt: ago(0.35) }, checks: [
    { id: "dns-app-lan", ok: true, label: "Pi-hole answers on the LAN", detail: `A lookup sent to ${host.lan}, as a device on your network sends it, came back.` },
    { id: "host-lookups", ok: false, label: "This server cannot look names up", detail: "github.com did not resolve through the system's resolver: no such name, or no DNS server answered." },
  ] } : null;
  return { ...verdict, checkedAt: ago(0.05), lanAddress: host.lan, gateway: host.gateway, canary: facts.canary ?? null, afterOutage };
}
api.get("/network/dns-resilience", (request, response) => json(response, resilienceFor(scenarioOf(request.get("referer")))));

function demoScan(world) {
  if (world === "fresh") return { findings: [], dismissed: [], counts: { critical: 0, warning: 0, info: 0 }, jobs: { attached: [], resolved: [], dismissed: [] }, checkedAt: now().toISOString(), sourceStatus: "ready", unavailableChecks: [] };
  const facts = world === "trouble" ? troubleFacts() : { now: Date.now(), protection: protectionFixture(), schedules: [{ operationId: "app.backup", parameters: { id: "immich" }, enabled: true }] };
  const pihole = [{ id: "pi-hole", name: "Pi-hole", container: { running: world !== "trouble" } }];
  const { findings } = world === "trouble" ? detectRemediations({ ...facts, dnsResilience: resilienceFor(world) }) : { findings: [...backupsDue(facts), ...dnsLeansOnThisServer({ dnsResilience: resilienceFor(world), apps: pihole })] };
  const split = findings.find((entry) => entry.id === "split-data-folders");
  const ledger = applyLedger(findings, world === "trouble" ? {
    // Set aside two days ago with a reason, as the owner would a split that is deliberate.
    dismissals: split ? { "split-data-folders": { kind: "finding", fingerprint: fingerprintOf(split), reason: "Downloads land on the system disk on purpose; Jellyfin only reads the drive", at: ago(48), by: "owner-demo" } } : {},
    attempts: { t4: { findingId: "read-only-remount:media", at: ago(1.2) } },
    jobs: [refusedRemount],
  } : {});
  const count = (severity) => ledger.findings.filter((entry) => entry.severity === severity).length;
  return { findings: ledger.findings, dismissed: ledger.dismissed, jobs: ledger.jobs, counts: { critical: count("critical"), warning: count("warning"), info: count("info") }, checkedAt: now().toISOString(), sourceStatus: "ready", unavailableChecks: [] };
}

api.get("/remediations", (request, response) => json(response, demoScan(scenarioOf(request.get("referer")))));
// Setting a finding aside and recording which job fixes it (M35): accepted, and, like every
// mutation here, nothing is kept.
api.post("/remediations/dismissals", (request, response) => response.status(201).json({ dismissed: request.body?.id ?? `job:${request.body?.jobId}` }));
api.delete("/remediations/dismissals/:id", (request, response) => response.json({ restored: request.params.id }));
api.post("/remediations/attempts", (request, response) => response.status(201).json({ recorded: request.body?.jobId ?? null }));
api.post("/schedules", (request, response) => {
  const { operationId, parameters = {}, frequency, minute = 0, hour = null, weekday = null } = request.body ?? {};
  const clock = `${String(hour ?? 0).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const schedule = { id: `demo-schedule-${addedSchedules.length + 1}`, operationId, parameters, frequency, minute, hour, weekday, enabled: true, title: operationId, cadence: frequency === "hourly" ? `hourly at :${String(minute).padStart(2, "0")}` : frequency === "daily" ? `daily at ${clock}` : `weekly at ${clock}`, createdBy: "owner-demo", createdAt: now().toISOString(), nextDueAt: ago(-6), lastRunAt: null, lastJobId: null, lastResult: null };
  addedSchedules.push(schedule);
  response.status(201).json({ schedule });
});
// M59: one app held at its version, one with a version skipped after it failed, one watched after its update,
// and one whose own version is current while a helper container of it has a newer image.
const olderParts = { nextcloud: { redis: "valkey/valkey:8.1.9-alpine" } };
const olderImages = { jellyfin: "jellyfin/jellyfin:10.11.10", "uptime-kuma": "louislam/uptime-kuma:2.4.1", vaultwarden: "vaultwarden/server:1.36.0-alpine", immich: "ghcr.io/immich-app/immich-server:v2.3.1" };
function updatePolicyOf(manifest) {
  const version = manifest.image.version ?? manifest.image.reference;
  return {
    newerInCatalog: manifest.id in olderImages || manifest.id in olderParts,
    ...(olderParts[manifest.id] ? { updateAvailable: true, partsOnly: true, imageMoves: manifest.sidecars.filter(({ id }) => olderParts[manifest.id][id]).map(({ id, image }) => ({ service: id, from: olderParts[manifest.id][id], to: image })) } : {}),
    ...(olderImages[manifest.id] ? { installedImage: olderImages[manifest.id], imageMoves: [{ service: manifest.id, from: olderImages[manifest.id], to: manifest.image.reference }] } : {}),
    updateHold: manifest.id === "vaultwarden" ? { at: ago(72) } : null,
    skippedVersion: manifest.id === "immich" ? { reference: manifest.image.reference, version, at: ago(20), why: "it did not become healthy" } : null,
    trial: manifest.id === "homepage" ? { since: ago(3), until: ago(-21), reference: manifest.image.reference, version, from: "ghcr.io/gethomepage/homepage:v1.12.0", restarts: 0 } : null,
  };
}
// The repositories and websites of that list, read once per world.
const sourceWorlds = new Map();
function demoSources(request) {
  const world = scenarioOf(request.get("referer"));
  if (!sourceWorlds.has(world)) sourceWorlds.set(world, demoSourceUpdates({ world, now: now(), writer: world === "default" }));
  return sourceWorlds.get(world);
}
// The update window: the product's own settings and words over this world's made-up nights.
const windowWorlds = new Map();
function demoWindow(request) {
  const world = scenarioOf(request.get("referer"));
  if (!windowWorlds.has(world)) windowWorlds.set(world, demoUpdateWindow({ world, now }));
  return windowWorlds.get(world);
}
api.get("/updates/window", (request, response) => response.json(demoWindow(request).status()));
api.put("/updates/window", (request, response) => {
  const problem = demoWindow(request).change(request.body ?? {});
  return problem ? response.status(400).json({ error: problem, code: "invalid_setting" }) : response.json(demoWindow(request).status());
});
// What "Update everything" did. Starting one is refused: there is nothing here to install.
api.get("/updates/run", (request, response) => json(response, demoUpdateRun({ world: scenarioOf(request.get("referer")), now: now() })));
api.post(["/updates/run", "/updates/run/stop"], (_request, response) => response.status(409).json({ error: demoRunRefusal, code: "run_refused" }));
// Updates, Everything: the server's own join of the fictional server, its apps and its releases, and the owner's repositories and websites.
/** The catalog as this fictional server has it: one app's new version waits for BoxPilot's own update (ADR-023). */
async function demoCatalog() {
  const { manifests, problems } = await loadCatalog();
  return { problems, manifests: manifests.map((manifest) => (manifest.id === "homepage" ? { ...manifest, waiting: { version: "v2.0.0" } } : manifest)) };
}
api.get("/updates/overview", async (request, response) => {
  const { manifests } = await demoCatalog();
  const scenario = scenarioOf(request.get("referer"));
  const present = installedFor(scenario);
  // The same packages and automatic updates as this world's Packages tab.
  const world = fixturesFor(scenario);
  const server = demoUpdates(scenario);
  const report = { ...server.report, packages: (world["apt.upgradable.inspect"].upgradable ?? []).map((item) => ({ name: item.name, version: item.candidate, security: /security/.test(item.suite) })) };
  json(response, describeOverview({
    server: { ...server, report: scenario === "trouble" ? { ...report, listsReadAt: ago(31), problems: [{ source: "lists", message: "Ubuntu's package lists could not be read: Temporary failure resolving 'archive.ubuntu.com'" }] } : report },
    release: { current: { version: productVersion }, latest: { version: productVersion, url: "https://github.com/AES256Afro/BoxPilot/releases" }, checkedAt: ago(0.2), error: null },
    apps: { manifests, live: manifests.filter(({ id }) => id in present || (scenario !== "fresh" && installedWithoutPorts.has(id))).map((manifest) => ({ id: manifest.id, installed: true, installedImage: manifest.image.reference, container: { running: true }, updateAvailable: manifest.id === "jellyfin" || manifest.id === "uptime-kuma", ...updatePolicyOf(manifest) })) },
    window: readWindow(demoWindow(request).store),
    pins: scenario === "trouble" ? { readAt: ago(5), failedAt: ago(0.4), error: "GitHub answered 503", publishedAt: ago(20) } : { readAt: ago(0.4), failedAt: null, error: null, publishedAt: ago(20) },
    automatic: Boolean(world["apt.unattended.inspect"].enabled), schedules: [], sources: await (await demoSources(request)).look(), now: now(),
  }));
});
api.get("/catalog/:id/release-notes", async (request, response) => {
  const { manifests } = await loadCatalog();
  const manifest = manifests.find((entry) => entry.id === request.params.id);
  if (!manifest) return response.status(404).json({ error: "Not in the catalog" });
  const url = manifest.image.releaseNotes ?? null;
  json(response, { url, version: manifest.image.version ?? null, notes: url?.startsWith("https://github.com/") ? `## What's changed\n\n- Faster library scans on large folders\n- Fixes subtitles that were out of step after seeking\n- The web player remembers the audio track per item\n\n**Full changelog**: ${url}` : null, publishedAt: url ? ago(5 * 24) : null });
});
api.get("/catalog", async (request, response) => {
  const { manifests, problems } = await demoCatalog();
  const scenario = scenarioOf(request.get("referer"));
  const present = installedFor(scenario);
  json(response, {
    applications: manifests.map((manifest) => {
      const port = present[manifest.id] ?? (scenario !== "fresh" && installedWithoutPorts.has(manifest.id) ? "no ports" : undefined);
      // As describe() says it (the Dockge port trap, 2026-09-29): each published port and the address it binds.
      const published = port && manifest.network !== "host" ? manifest.ports.map((entry) => ({ id: entry.id, host: entry.host, protocol: entry.protocol, bind: entry.exposure === "loopback" || (tailnetOnly.has(manifest.id) && entry.protocol === "tcp" && (entry.tailnet ?? "serve") === "serve") ? "127.0.0.1" : "0.0.0.0", fixed: Boolean(entry.fixed), web: entry.protocol === "tcp" && (entry.tailnet ?? "serve") === "serve" })) : [];
      const live = { id: manifest.id, name: manifest.name, published, installed: Boolean(port), dataPresent: Boolean(port), state: port ? { installedAt: ago(19 * 24), updatedAt: ago(50), manifestSha256: manifest.sha256, image: { reference: manifest.image.reference, id: "sha256:demo" }, values: { ports: {}, env: {}, volumes: {}, setup: [], ...(tailnetOnly.has(manifest.id) ? { exposure: "tailnet" } : {}) }, pinnedRollback: false, uninstalledAt: null, secretsSaved: manifest.env.filter((entry) => entry.secret && !entry.generate && !entry.fixed).map((entry) => entry.name) } : null, container: port ? { exists: true, running: true, status: manifest.id === "open-webui" ? "paused" : "running", health: manifest.health.kind === "healthcheck" ? "healthy" : "none", restarts: 0, image: "sha256:demo" } : { exists: false, running: false, status: "absent", health: "none", restarts: 0, image: null }, sidecars: port ? (manifest.sidecars ?? []).map((entry) => ({ id: entry.id, running: true, status: "running", restarts: 0 })) : [], urls: port ? manifest.ports.filter((entry) => entry.protocol === "tcp").map((entry) => ({ id: entry.id, label: entry.label, host: entry.host, exposure: entry.exposure })) : [], updateAvailable: manifest.id === "jellyfin" || manifest.id === "uptime-kuma", installedImage: port ? manifest.image.reference : null, ...(port ? updatePolicyOf(manifest) : {}), updateHistory: port && manifest.id === "pi-hole" ? [{ at: ago(30), from: { "pi-hole": "pihole/pihole:2025.07.1" }, to: { "pi-hole": manifest.image.reference } }, { at: ago(30 * 24), from: { "pi-hole": "pihole/pihole:2025.05.0" }, to: { "pi-hole": "pihole/pihole:2025.07.1" } }] : [], backupVerification: port && manifest.id === "jellyfin" ? { verified: true, backup: "20260825T031400Z.tar.gz", reason: null, checkedAt: ago(11), history: [{ verified: true, backup: "20260825T031400Z.tar.gz", reason: null, checkedAt: ago(11) }, { verified: true, backup: "20260818T031400Z.tar.gz", reason: null, checkedAt: ago(11 + 168) }, { verified: false, backup: "20260811T031400Z.tar.gz", reason: "The archive could not be unpacked: unexpected end of file", checkedAt: ago(11 + 336) }] } : null };
      // As the product's summary says it (M36): whether an app backup archives anything of it.
      return { manifest: { ...manifest, keepsBackup: keepsBackupData(manifest) }, live };
    }),
    problems, liveError: null, host: { lanAddress: host.lan, tailscaleDnsName: host.tailnet },
  });
});
/**
 * The demo has always served one world: everything installed, every list populated, every
 * connection healthy. That is the world least likely to break, and it is the only one anybody ever
 * looked at — so the states that actually shipped broken were the empty ones and the failed ones.
 * A form nobody could submit, a Logs page with no groups, a dialog whose list was absent: each
 * rendered fine here because here it was never empty.
 *
 * So there are three worlds now, chosen by `?scenario=` on the page URL and read back off the
 * Referer header, which means no interface change and one scenario per tab:
 *
 *   default  — a lived-in server, as before
 *   fresh    — the first ten minutes: nothing installed, nothing connected, every list empty
 *   trouble  — installed but unwell: unreachable, refused, failed, absent
 *
 * Each scenario is a shallow patch over the default table, so a fixture only appears here when the
 * state is genuinely different. `npm run demo:sweep` walks every page in every scenario.
 */
export const scenarioNames = ["default", "fresh", "trouble"];

/**
 * The empty world is derived from the lived-in one rather than written out by hand. Hand-written
 * fixtures are guesses about the server's shape, and a guess that is wrong teaches every test that
 * reads it the wrong thing — which is the fault this whole exercise exists to close. Emptying keeps
 * every key exactly where it was and takes the contents out: lists become empty, numbers zero,
 * flags false. Strings are left alone because they are labels, ids and enums, and a page that
 * switches on one should still get something it recognises.
 */
export function emptied(value) {
  if (Array.isArray(value)) return [];
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, emptied(inner)]));
  if (typeof value === "number") return 0;
  if (typeof value === "boolean") return false;
  return value;
}

/** The words that only appear when there is nothing to show, which emptying cannot invent. */
const freshWords = {
  // A fresh box is the same hardware: its watchdog and network port are there before anything is set up.
  "power.hardware.inspect": inspections["power.hardware.inspect"],
  // A fresh box has had no update, so no database copies; the rule keeps its numbers.
  "housekeeping.database-copies.inspect": { rule: databaseCopyRule(), defaults: databaseCopyRule(), limits: { keep: [1, 50], keepDays: [0, 3650] }, secretScrubVersion: "1.127.0" },
  // The rebuild persona: a fresh box with the old server's backup drive already mounted. This is
  // what makes the Overview's "Rebuilding this server?" card reviewable.
  "host.snapshot.discover": { locations: [
    { root: "/mnt/backup-drive/boxpilot-local-mirror/machine-snapshots", mount: { target: "/mnt/backup-drive", source: "//nas.local/backups", filesystem: "cifs" },
      snapshots: [{ artifact: "machine-snapshot-20260820T020000Z-9f3c1a77.tar.gz", sizeBytes: 184320, createdAt: ago(30), checksumSha256: "b".repeat(64), apps: 11 }] },
  ] },
  "app.models.inspect": { available: false, reason: "No model runner is installed.", models: [] },
  "dns.names.inspect": { available: false, reason: "No DNS server BoxPilot can write to is installed. Install Pi-hole from Apps.", platform: null, records: [], apps: [] },
  "router.inspect": { configured: false, reachable: false, host: null, username: null, model: null, firmware: null, reason: "No router is connected yet." },
  "router.leases": { host: null, leases: [] },
  // Off until the owner turns it on (M39.3).
  "heartbeat.inspect": { configured: false, host: null, installed: true, enabled: false, intervalMinutes: null, last: null, intervals: [1, 2, 5, 10, 15, 30, 60] },
  // Not connected to Cloudflare yet (M42).
  "cloudflare.tunnel.inspect": { connected: false, account: null, tunnel: null, plannedTunnelName: `boxpilot-${host.hostname}`, zones: [], routes: [], connectedAt: null, problem: null },
  "cloudflare.tunnel.check": { status: "inactive", connectors: 0, routesAtCloudflare: [], checkedAt: now().toISOString() },
  // A new server can read its backup folder; it just has no apps in it yet.
  "app.backup.protection": { available: true, apps: [] },
  "app.backups.usage": { ...demoBackupUsage(), apps: [], places: { server: demoBackupUsage().places.server, drive: { answered: false, reason: "No backup drive is mounted", freeBytes: null, totalBytes: null, addedPerDayBytes: null, fullInDays: null } } },
  // The machine itself is there on a new server (M33.12): its name, clock, memory and swap. Only
  // what BoxPilot would have done to it is not, so there is nothing yet to clean up.
  "system.settings.inspect": inspections["system.settings.inspect"],
  "housekeeping.inspect": { generatedAt: now().toISOString(), categories: [], totalBytes: 0, totalHumanBytes: "0 B" },
};

/**
 * Installed but unwell. Not an emptier server, a working one where the things that reach outside it
 * have stopped reaching: a share that will not mount, a credential the far end refuses, a unit that
 * failed, a disk about to fill. This is where the copy has to say what to do about it, and it is
 * the state nobody could look at before, because the demo only ever had a healthy server in it.
 */
const troubleWords = {
  // The last BoxPilot update stopped before it changed anything: no room for the database copy (M36).
  "system.update.status": { units: [], outcome: "failed", log: [
    `${ago(26).slice(0, 19)}+0000 ${host.hostname} boxpilot-upgrade[4242]: [boxpilot-upgrade] downloading v${productVersion}`,
    `${ago(26).slice(0, 19)}+0000 ${host.hostname} boxpilot-upgrade[4242]: [boxpilot-upgrade] copying the database ${productVersion} wrote to /var/lib/boxpilot/boxpilot-rollback-${productVersion}.sqlite3`,
    `${ago(26).slice(0, 19)}+0000 ${host.hostname} boxpilot-upgrade[4242]: [boxpilot-upgrade] ERROR: could not copy the database to /var/lib/boxpilot: database or disk is full. Nothing was changed: BoxPilot ${productVersion} is still running from /opt/boxpilot.`,
  ] },
  // Neither drive checker is installed, and Ubuntu's lists offer both: Repair's drive row offers the install.
  "prerequisite.drive-tools.inspect": { tools: { smartctl: false, fsckExfat: false },
    packages: { exfatprogs: { installedVersion: null, candidateVersion: "1.2.2-1build1" }, smartmontools: { installedVersion: null, candidateVersion: "7.4-2build1" } },
    installed: false, missing: ["exfatprogs", "smartmontools"], broken: [], repairAvailable: true, source: "configured-apt-candidates" },
  "router.inspect": { configured: true, reachable: false, host: "192.168.1.1", username: "root", model: null, firmware: null,
    reason: 'The router did not accept that password for "root". This is the password for the router\'s own admin page, which is often not the same as any other password on this network.' },
  // Pi-hole is installed but its container is stopped, so the names it serves have gone with it.
  "dns.names.inspect": { available: true, reason: null, platform: { id: "pi-hole", label: "Pi-hole", running: false }, records: [] },
  // The heartbeat is on, and the last ping did not get through: DNS was down on this server too.
  "heartbeat.inspect": { configured: true, host: "hc-ping.com", installed: true, enabled: true, intervalMinutes: 5, watchBoxPilot: true, last: { at: ago(0.07), ok: false, status: null, ms: 38, error: "its name did not resolve (DNS is not answering)" }, intervals: [1, 2, 5, 10, 15, 30, 60] },
  // The Cloudflare Tunnel app is not holding the tunnel up: what is published shows an error page (M42).
  "cloudflare.tunnel.check": { status: "down", connectors: 0, routesAtCloudflare: ["share.example.com"], checkedAt: now().toISOString() },
  "dns.blocker.clients": { available: true, reason: null, platform: { id: "pi-hole", label: "Pi-hole", running: true }, clients: [], self: 9 },
  "app.serve.inspect": { available: false, serves: [] },
  "dns.blocker.verify": { address: "192.168.1.10", answering: true, resolving: false, blocking: true, intercepted: true, interceptorBlocking: false,
    control: { domain: "example.com", addresses: [], error: "ESERVFAIL" },
    probe: { domain: "doubleclick.net", addresses: ["0.0.0.0"], error: null },
    reason: "Something between this server and the internet is answering every DNS query itself, including ones sent to addresses that cannot run a resolver. A recursive resolver cannot work through that, which is why lookups fail, and it also means devices on your network reach that thing rather than this blocker no matter what your router hands out. The setting is usually on the router, named something like \"Override DNS Settings of All Clients\", \"Force DNS\" or \"DNS Redirect\", and routers that run a blocker of their own (AdGuard Home, for instance) often switch it on. Turn it off to use this blocker, or keep the one on the router and leave this one to the apps on this server." },
  // The key exists but the far end has never been vouched for, so a mirror would refuse to run.
  "backup.remote.inspect": { keyReady: true, hostKeysPinned: 0, rsyncInstalled: false },
  "backup.cloud.inspect": { configured: true, provider: "b2" },
  "host.snapshot.inspect": { sync: { destination: "/mnt/boxpilot/backup/boxpilot-local-mirror", mount: { mounted: false, freeBytes: 0 }, lastSync: null } },
  "host.snapshot.sources": { mount: { mounted: false, blocker: "The backup drive is not mounted. Mount it from the Storage page." } },
  "host.snapshot.discover": { locations: [], unanswered: [{ target: "/mnt/backup-drive", source: "//nas.local/backups", error: "EIO" }] },
  "service.list": { counts: { total: 134, active: 88, failed: 3 }, units: [
    { unit: "docker.service", description: "Docker Application Container Engine", load: "loaded", active: "active", sub: "running", enabled: "enabled", guarded: null, critical: true },
    { unit: "smbd.service", description: "Samba SMB Daemon", load: "loaded", active: "failed", sub: "failed", enabled: "enabled", guarded: null, critical: false },
    { unit: "nut-monitor.service", description: "Network UPS Tools monitor", load: "loaded", active: "failed", sub: "failed", enabled: "enabled", guarded: null, critical: false },
  ] },
  // Password sign-in left on with a root login allowed is the shape of a server that gets found.
  "users.inspect": { sshd: { passwordAuthentication: true, keyboardInteractive: false, pubkeyAuthentication: true, permitRootLogin: "yes", port: 22 } },
  "logs.sources": { dockerAvailable: false, containers: [] },
  "canary.verify": { ok: false },
  "app.models.inspect": { id: "open-webui", available: false, reason: "Open WebUI + Ollama is paused. Resume it to see its models", models: [] },
  "housekeeping.inspect": { totalBytes: 41 * GiB },
  // The disk the journal, APT and Docker share is nearly full: what Logs and caches is for.
  "space.inspect": { filesystems: demoSpaceInspect().filesystems.map((filesystem) => (filesystem.key === "2049" ? { ...filesystem, freeBytes: 2.1 * GiB } : filesystem)) },
};

/** The same server, described by the routes that report what it can currently reach. */
const backupNotice = (job) => ({ ...job, type: "op:controller.backup.create", title: "Back up BoxPilot's database", result: { warnings: ["The new database backup passed verification, but old local copies could not all be checked or removed. They may still use disk space. Check backup-directory access and free space before retrying a backup."] } });
// M30.2/M30.3: a pull that ran out of time, and a sync a restart cut off that BoxPilot ran again.
const troubleJobs = [
  { id: "t1", type: "op:app.update", title: "Update Immich", state: "failed", risk: "medium", result: null, createdAt: ago(0.5), approvals: [],
    error: "Update Immich did not finish within 25 minutes. It may still be running on the server; Activity shows how far it got.",
    steps: [{ name: "pull", state: "failed", detail: "Pulling ghcr.io/immich-app/immich-server:v1.140.0", createdAt: ago(0.9) }],
    timeout: { scope: "operation", budgetMs: 25 * 60_000, elapsedMs: 25 * 60_000, phase: "running", step: null, lastOutput: "ghcr.io/immich-app/immich-server: downloading 1.1 GB of 1.9 GB", moreTimeMs: 50 * 60_000 } },
  { id: "r2", type: "op:homepage.sync", title: "Sync Homepage with installed apps", state: "completed", risk: "low", error: null, result: null, createdAt: ago(2), approvals: [],
    recovery: { rerunOf: "r1" }, steps: [{ name: "verify", state: "completed", detail: "Homepage lists 11 apps", createdAt: ago(2) }] },
  { id: "r1", type: "op:homepage.sync", title: "Sync Homepage with installed apps", state: "failed", risk: "low", result: null, createdAt: ago(2.1), approvals: [],
    error: "BoxPilot restarted while this job was running. The operation itself may still have finished on its own; check what it changed before retrying.",
    steps: [{ name: "recovery", state: "required", detail: "The operation was interrupted by a BoxPilot restart", createdAt: ago(2) }, { name: "rerun", state: "started", detail: "Running again as job r2", createdAt: ago(2) }] },
  // Last night's Immich backup, the one the failing schedule ran (M33.2: a failed backup on Home).
  { id: "t2", type: "op:app.backup", title: "Back up application data", state: "failed", risk: "medium", result: null, createdAt: ago(16), updatedAt: ago(15.9), approvals: [],
    parameters: { id: "immich", keep: 5 }, error: "The backup could not be written: tar: Cannot write: No space left on device. No backup was kept.", steps: [{ name: "archive", state: "failed", detail: "The backup could not be written: tar: Cannot write: No space left on device. No backup was kept.", createdAt: ago(15.9) }] },
  // Staged by the operator account and waiting for the owner, which Repair's approval desk holds.
  { id: "t3", type: "op:storage.remount", title: "Reconnect a drive", state: "awaiting_approval", risk: "medium", error: null, result: null, createdAt: ago(0.3), approvals: [],
    parameters: { name: "media" }, steps: [{ name: "preflight", state: "completed", detail: "Checked what was asked for.", createdAt: ago(0.3) }] },
  // The reconnect refused as busy (M35): Repair shows it on its finding, not as a failure of its own.
  refusedRemount,
];
const troubleRest = {
  // The Cloudflare Tunnel app is stopped (M42.2): Cloudflare answers 530 for the two names behind it,
  // and the page says what to start; BookStack's certificate trouble is the same as in the default world.
  "/hosted-domains": (body) => ({
    ...body,
    tunnel: { ...body.tunnel, running: false, status: "exited", since: null, connections: null, lastProblem: null },
    domains: body.domains.map((domain) => (domain.state !== "up" ? domain : {
      ...domain, state: "down", headline: "Cloudflare cannot reach this server (HTTP 530)", problems: ["Cloudflare cannot reach this server (HTTP 530)", "the tunnel app is not running"],
      advice: `Cloudflare answered for ${domain.hostname} with HTTP 530, which means it could not get an answer from this server. The Cloudflare Tunnel app is not running on this server, so Cloudflare has nowhere to send visitors. Start it from its Overview tab in Apps.`,
      outside: { outcome: "answered", status: 530, ms: 88, server: "cloudflare", error: null, skipped: null }, uptime: { day: 91.7, week: 98.8, checks: domain.uptime.checks },
    })),
  }),
  "/jobs": (body) => ({ jobs: [...troubleJobs, ...body.jobs.map((job, index) => (index === 0
    ? { ...job, state: "failed", error: "rsync: connection unexpectedly closed by nas.local" }
    : index === 1 ? backupNotice(job) : job))] }),
  "/schedules": (body) => ({ schedules: body.schedules.map((schedule) => (schedule.id === "s1"
    ? { ...schedule, lastResult: "failed: The backup could not be written: tar: Cannot write: No space left on device. No backup was kept.", lastOutcome: "failed", lastReason: "The backup could not be written: tar: Cannot write: No space left on device. No backup was kept." }
    : schedule.id === "s3" ? { ...schedule, lastResult: "blocked-by-approval-mode", lastOutcome: "did-not-run", lastReason: "Approvals are set to always ask" } : schedule)) }),
  "/drives/auto-reconnect": (body) => ({ ...body, drives: Object.fromEntries(Object.entries(body.drives).map(([name, drive]) => [name,
    { ...drive, held: true, heldSince: ago(3), heldBecause: "the last automatic reconnect did not work", attempts: 2, lastAttemptAt: ago(3), lastOutcome: "failed" }])) }),
  "/operations/prerequisites": (body) => ({ ...body, checks: body.checks.map((check) => (check.id === "storage.drive-tools"
    ? { ...check, status: "repairable", summary: "smartmontools and exfatprogs are not installed; Ubuntu's package lists offer smartmontools 7.4-2build1 and exfatprogs 1.2.2-1build1", repair: { kind: "approved", description: "Review the exact versions, then install only what is missing; the job confirms each tool answers and reads every disk's SMART health again" } }
    : check)) }),
  "/jobs/d2": (body) => ({ ...body, job: backupNotice(body.job) }),
  "/jobs/d2/output": () => ({ output: "" }),
  // A mirror that keeps failing does not record an error anywhere; it just stops being recent,
  // which is the thing the interface has to notice on the owner's behalf.
  "/settings/backup-destination": (body) => ({ ...body, lastSync: { ...body.lastSync, completedAt: ago(24 * 34) } }),
  "/storage/overview": (body) => ({ ...body, shares: body.shares.map((share) => ({ ...share, mounted: false })) }),
  "/virtualization/status": (body) => ({ ...body, ready: false, checks: body.checks.map((check, index) => (index === 0
    ? { ...check, ok: false, detail: "/dev/kvm is not present; this machine has no hardware virtualization, or it is switched off in the BIOS" }
    : check)) }),
  "/firewall/overview": (body) => ({ ...body, report: { ...body.report, enabled: false } }),
  "/flows": (body) => ({ ...body, flows: body.flows.map((flow, index) => (index === 0
    ? { ...flow, lastResult: "stopped at step 3 (Install package updates): apt-get upgrade failed: E: Could not get lock /var/lib/dpkg/lock-frontend" }
    : flow)) }),
  // The same failed flow, and the notification target that did not take it: the Overview's
  // "could not tell you" line has something to count in the unwell world.
  // The same failed flow in the notification centre: said, and not delivered, and still going.
  "/notifications": (body) => ({ ...body, unseen: 4, entries: [
    { id: "t0", kind: "alert", key: `power.lost:${powerCut.id.slice(0, 12)}`, family: "power.lost", title: `${host.hostname} lost power (or froze) at ${new Date(powerCut.stoppedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} and was off for 3 h 36 min.`, message: `Pi-hole was down with it, so devices using it had no DNS. In ${host.hostname}'s BIOS, set "Restore on AC power loss" to Power On, so it starts again by itself when the power comes back.`, at: powerCut.detectedAt, delivered: false, reason: "failed", deliveredAt: null, resolvedAt: null, live: true },
    { id: "t1", kind: "alert", key: "flow.failed:f1", family: "flow.failed", title: "Automation stopped: Update night", message: "Step 3 (Install package updates) failed: apt-get upgrade failed: E: Could not get lock /var/lib/dpkg/lock-frontend", at: ago(30), delivered: false, reason: "failed", deliveredAt: null, resolvedAt: null, live: true },
    { id: "t2", kind: "job", key: "job.failed:t2", family: "job.failed", title: "Back up application data failed", message: "The backup could not be written: tar: Cannot write: No space left on device. No backup was kept.", at: ago(15.9), delivered: false, reason: "failed", deliveredAt: null, resolvedAt: null, live: false },
    ...body.entries,
  ].sort((left, right) => right.at.localeCompare(left.at)) }),
  "/settings/watch": (body) => {
    const failed = { title: "Automation stopped: Update night", since: ago(30), announced: false };
    // The power cut, as the health ledger keeps it until someone says "Got it" on Home.
    const cut = { title: `${host.hostname} lost power (or froze) at ${new Date(powerCut.stoppedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} and was off for 3 h 36 min.`, since: powerCut.detectedAt, announced: false };
    const conditions = body.conditions.map((condition) => (condition.key === "flow.failed" ? { ...condition, active: true, details: [failed] } : condition.key === "power.lost" ? { ...condition, active: true, details: [cut] } : condition));
    return { ...body, targetConfigured: false, activeCount: 2, unannouncedCount: 2, conditions };
  },
  "/power/outages": (body) => ({ ...body, outages: [powerCut], unacknowledged: 1 }),
  // In the unwell world the doctor finds what the owner would: the LAN side dropped by a firewall.
  "/operations/app.reachability.inspect/run": (body) => ({ ...body, result: { ...body.result, addresses: (body.result.addresses ?? []).map((address) => (address.kind === "lan"
    ? { ...address, outcome: "timeout", status: undefined, ms: 4000, verdict: "The connection was silently dropped, which is what a firewall in the path looks like. The probe ran from the server itself, so the block is on this machine or inside the app's own network." }
    : address)) } }),
  // The failed flow's third step, opened from "What the last run did", must agree with the story.
  // Installed but unwell includes an app whose helper container is looping: the card must say
  // so instead of a green Running. Immich's database sidecar plays the patient.
  "/catalog": (body) => ({ ...body, applications: body.applications.map((entry) => (entry.manifest.id === "immich" && entry.live?.installed && (entry.live.sidecars ?? []).length
    ? { ...entry, live: { ...entry.live, sidecars: entry.live.sidecars.map((sidecar, index) => (index === 0 ? { ...sidecar, running: true, status: "restarting", restarts: 4 } : sidecar)) } }
    : entry.manifest.id === "qbittorrent" && entry.live?.installed
      ? { ...entry, live: { ...entry.live, folderProblems: [{ path: "/srv/media", volume: "Media folder", reason: "owned by user root, while the app runs as user 1000", ownerUid: 0, appUid: 1000 }] } }
      // Listed as installed, with no container: a Docker cleanup took them while they were stopped (M35).
      : ["homepage", "scrutiny"].includes(entry.manifest.id) && entry.live?.installed
        ? { ...entry, live: { ...entry.live, container: { exists: false, running: false, status: "absent", health: "none", restarts: 0, image: null }, missingContainer: missing(entry.manifest.id) } }
        : entry)) }),
  // Nothing is set to receive alerts, while ntfy runs right here (M35).
  "/settings/notifications": (body) => ({ ...body, configured: false, kind: null, url: null, topic: null, hasToken: false }),
  "/jobs/j3": (body) => ({ ...body, job: { ...body.job, state: "failed", error: "apt-get upgrade failed: E: Could not get lock /var/lib/dpkg/lock-frontend" } }),
  "/jobs/j3/output": (body) => ({ ...body, output: "Reading package lists...\nE: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 41283 (unattended-upgr)\nE: Unable to acquire the dpkg frontend lock\n" }),
  "/storage/samba": (body) => ({ ...body, running: false }),
};

const patch = (base, words) => Object.fromEntries(Object.entries(base).map(([id, value]) => [id, words[id] ? { ...value, ...words[id] } : value]));

export { app, freshRest, troubleRest };
export const scenarios = {
  default: {},
  fresh: patch(Object.fromEntries(Object.entries(inspections).map(([id, value]) => [id, emptied(value)])), freshWords),
  // Trouble keeps the lived-in data and spoils the connections, which is what actually goes wrong.
  trouble: patch(inspections, troubleWords),
};

/** Which world a request belongs to, taken from the page that made it. */
export function scenarioOf(referer) {
  const name = (() => { try { return new URL(String(referer ?? "")).searchParams.get("scenario"); } catch { return null; } })();
  return scenarioNames.includes(name) ? name : "default";
}
export const fixturesFor = (name) => ({ ...inspections, ...(scenarios[name] ?? {}) });

api.get("/operations", (_request, response) => json(response, { operations: [], riskTiers: ["low", "medium", "high"] }));
const demoPrerequisites = [
  { id: "helper.boundary", group: "BoxPilot", name: "Root helper", status: "ready", summary: "Answering on its socket, running the pinned release.", repair: null },
  { id: "docker", group: "Applications", name: "Docker Engine", status: "ready", summary: "28.0.0 installed, service active.", repair: null },
  { id: "storage.drive-tools", group: "Storage", name: "Drive check tools", status: "ready", summary: "smartctl reads each disk's SMART health and fsck.exfat can check an exFAT drive.", repair: null },
  { id: "restic", group: "Backups", name: "restic", status: "ready", summary: "0.17.3 installed.", repair: null },
  { id: "rsync", group: "Backups", name: "rsync", status: "missing", summary: "Not installed. Mirroring backups to another machine needs it.", repair: { kind: "approved", description: "Installs rsync from Ubuntu's repositories." } },
  { id: "virtualization", group: "Virtual machines", name: "QEMU/KVM and libvirt", status: "ready", summary: "Hardware virtualization available; libvirtd active.", repair: null },
  { id: "apt-metadata", group: "Updates", name: "Package lists", status: "ready", summary: "Refreshed 4 hours ago.", repair: null },
];
api.get("/operations/prerequisites", (_request, response) => json(response, { generatedAt: now().toISOString(), checks: demoPrerequisites, counts: { ready: 6, repairable: 1, missing: 1, conflict: 0 }, ready: false }));

// The Repair page's other two panels. Without these the demo showed two "unavailable" notices,
// which reads as a broken page rather than as the feature it is meant to be showing.
api.get("/operations/recovery-kit", (_request, response) => json(response, {
  schemaVersion: 2, generatedAt: ago(2), product: { name: "BoxPilot", version: productVersion }, mode: "secret-free-readiness-and-runbook",
  summary: { status: "operator-checks-required", verified: 4, actionRequired: 0, operatorChecks: 2, notApplicable: 0, total: 6 },
  checks: [
    { id: "controller.database", state: "verified", title: "Restore BoxPilot's own database", evidence: "3 backups, newest 6 hours old, each checked by restoring the copy.", action: "Keep a copy somewhere that is not this machine." },
    { id: "controller.source", state: "operator-check", title: "Get the server back", evidence: "No copy of this BoxPilot release is recorded outside this server.", action: "Keep the release and your Ubuntu setup notes somewhere else." },
    { id: "host.snapshot", state: "verified", title: "Restore the machine snapshot", evidence: "Machine snapshot from 2 days ago, 1.2 GiB, verified.", action: "Refresh it after any big change." },
    { id: "applications.backup", state: "operator-check", title: "Restore each app's data", evidence: "5 of 7 installed apps have a backup; 2 have never been backed up.", action: "Back up the two without one, then rehearse weekly." },
    { id: "virtualization.backup", state: "verified", title: "Restore virtual machines", evidence: "2 VMs with encrypted copies and passing restore drills.", action: "Repeat the drills now and then." },
    { id: "host.prerequisites", state: "verified", title: "Check it, then make a new kit", evidence: "7 checks reported; 1 optional tool missing.", action: "Re-run before any recovery work." },
  ],
  evidence: { jobs: [], controllerBackups: [{ id: "b1" }, { id: "b2" }, { id: "b3" }], controllerProtections: [{ id: "p1" }], controllerRetentionRuns: [{ id: "r1" }], applications: [{ id: "jellyfin" }, { id: "plex" }], virtualMachines: [{ name: "buildbox" }], vmBackups: [{ id: "v1" }, { id: "v2" }], prerequisites: demoPrerequisites },
  // The real kit's order, what to keep elsewhere and the cloud guide, so the printed demo kit reads as one does.
  recoveryOrder, externalItems,
  cloudCopy: cloudCopyGuide({ provider: "b2", account: "001a2b3c4d5e", bucket: "homebox-backups", path: "homebox" }),
  runbookMarkdown: "# BoxPilot recovery runbook\n\n1. Get the server back\n2. Get back in privately\n3. Bring the backups back\n4. Restore the machine snapshot\n5. Put BoxPilot's database back\n6. Set up again what the backups do not hold\n7. Check each app's data\n8. Restore virtual machines\n9. Check it, then make a new kit\n",
}));

api.get("/operations/action-center", (_request, response) => json(response, {
  generatedAt: ago(2), sourceStatus: "ready", summary: { critical: 0, warning: 2, info: 0, total: 2 },
  notices: [
    { id: "recovery.controller.source", severity: "warning", category: "If this server died", title: "Get the server back",
      summary: "Keep the release and your Ubuntu setup notes somewhere else.",
      evidence: ["No copy of this BoxPilot release is recorded outside this server."],
      recommendation: { view: "github", title: "Open GitHub", steps: ["Keep a copy of the BoxPilot version you are running somewhere other than this server.", "Keep the notes for setting Ubuntu up again beside it, so a rebuild does not start from memory.", "The GitHub page shows which release this is, so you can check the copy you kept matches."] },
      boundary: { mutationPerformed: false, automaticFixAvailable: false, commandsIncluded: false, secretsIncluded: false, logsIncluded: false } },
    { id: "recovery.applications.backup", severity: "warning", category: "Apps with no backup", title: "Restore each app's data",
      summary: "Back up the two without one, then rehearse weekly.",
      evidence: ["5 of 7 installed apps have a backup; 2 have never been backed up."],
      recommendation: { view: "catalog", title: "Open Apps", steps: ["Open Apps. Each app says whether it has ever been backed up.", "Back it up from there, then use Rehearse weekly so a broken backup does not stay unnoticed.", "Mirror the backups off this server from the Backups page."] },
      boundary: { mutationPerformed: false, automaticFixAvailable: false, commandsIncluded: false, secretsIncluded: false, logsIncluded: false } },
  ],
  boundary: { mutationPerformed: false, automaticRepair: false, persistence: false, browserNotifications: false, externalDelivery: false, credentialsIncluded: false, arbitraryLogsIncluded: false },
}));
// "Document this server" on Repair (M34.4): a copy downloaded yesterday, out of date since an install.
const demoRunbook = [
  "# Runbook: homebox", "",
  `Generated by BoxPilot ${productVersion}. Fictional demo data.`, "",
  "## 1. This server", "", "- Hostname: `homebox`", "- BoxPilot's database: `/var/lib/boxpilot/boxpilot.sqlite3`", "",
  "## 2. Apps", "", "### Jellyfin (`jellyfin`)", "",
  "- Reach: home network.", "  - Web interface: 8096/tcp, LAN", "- Data:", "  - Configuration: `/var/lib/boxpilot-managed/catalog/jellyfin/config`, managed by BoxPilot, in its backups",
  "- Backups: 4 backups. Scheduled daily at 03:00, keeping 5. Last restore drill passed.", "",
  "## 7. How to restore", "", "### Jellyfin", "", "1. **Restore application data from a backup** (`app.backup.restore`; high risk, the owner's password).", "",
].join("\n");
api.get("/runbook/status", (_request, response) => json(response, { audience: "owner", canDownload: true, version: productVersion, checkedAt: now().toISOString(), lastDownload: { at: ago(26), version: productVersion, fingerprint: "3f2a9c1d0b7e4a55" }, outOfDate: { since: ago(5), change: "Install Immich", more: 1 }, changes: 2 }));
api.get("/runbook", (_request, response) => json(response, { audience: "owner", version: productVersion, generatedAt: now().toISOString(), fingerprint: "9b1c2d3e4f5a6b7c", markdown: demoRunbook, comparison: { downloadedAt: ago(26), matches: false, changedSections: ["Apps", "Automation"] } }));
api.get("/runbook/download", (_request, response) => {
  response.setHeader("Content-Type", "text/markdown; charset=utf-8");
  response.setHeader("Content-Disposition", 'attachment; filename="boxpilot-runbook-homebox-demo.md"');
  response.send(demoRunbook);
});
/**
 * A live machine's figures move between reads; the fixture's would not, and Ops draws each read it
 * makes into a sparkline (M33.7). So each read of the performance fixture moves the processor, the
 * memory and the sensors a little around their fixed values, as a real box does. Only here: every
 * other read, and every figure a test holds, comes from the fixture unchanged.
 */
let performanceReads = 0;
function breathing(result) {
  if (!result?.cpu || !result.memory || !Array.isArray(result.temps)) return result;
  performanceReads += 1;
  const wave = (scale, phase) => scale * (Math.sin(performanceReads * 0.9 + phase) * 0.6 + Math.sin(performanceReads * 2.3 + phase * 2) * 0.4);
  const round = (value, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
  return {
    ...result,
    cpu: { ...result.cpu, usagePercent: round(Math.max(1, result.cpu.usagePercent + wave(6, 0))) },
    memory: { ...result.memory, usedPercent: Math.round(result.memory.usedPercent + wave(1.5, 1)) },
    temps: result.temps.map((temp, index) => ({ ...temp, celsius: round(temp.celsius + wave(1.8, 2 + index)) })),
  };
}
/**
 * A running VM's counters only ever grow; the page turns two reads into rates (M7.8). Each read
 * moves them on by the time since the demo started, at a steady few percent of CPU and a trickle
 * of disk and network, so the Virtual Machines page has a rate to show.
 */
const vmStatsSince = Date.now();
function vmStatsRead(result) {
  if (!Array.isArray(result?.domains)) return result;
  const seconds = (Date.now() - vmStatsSince) / 1000;
  return {
    ...result,
    sampledAt: new Date().toISOString(),
    domains: result.domains.map((domain) => (domain.state !== "running" ? domain : {
      ...domain,
      cpuTimeNs: domain.cpuTimeNs + seconds * (domain.vcpus ?? 1) * 0.14e9,
      diskReadBytes: domain.diskReadBytes + seconds * 900 * 1024,
      diskWriteBytes: domain.diskWriteBytes + seconds * 400 * 1024,
      netRxBytes: domain.netRxBytes + seconds * 180 * 1024,
      netTxBytes: domain.netTxBytes + seconds * 40 * 1024,
    })),
  };
}
api.get("/operations/:id/inspect", (request, response) => {
  const result = fixturesFor(scenarioOf(request.get("referer")))[request.params.id];
  if (!result) return response.status(404).json({ error: "Not in the demo", code: "demo_missing" });
  const live = request.params.id === "system.performance.inspect" ? breathing(result) : request.params.id === "vm.stats.inspect" ? vmStatsRead(result) : result;
  return json(response, { operation: request.params.id, result: live });
});
// Read-only operations answer from the same fixtures the inspect route uses, so anything the UI
// reads through /run (which is how it passes parameters) behaves here too.
api.post("/operations/:id/run", (request, response) => {
  const fixture = fixturesFor(scenarioOf(request.get("referer")))[request.params.id];
  // The reads whose answer depends on what they are asked: an account's keys (M63), the
  // database-copy rule (M36) and the disk-space cleanup's bounds (M30.8).
  const result = request.params.id === "users.keys.inspect" ? demoAccountKeys(String(request.body?.parameters?.username ?? ""))
    : request.params.id === "housekeeping.database-copies.inspect" && fixture?.copies?.length ? demoDatabaseCopies(request.body?.parameters ?? {})
    : request.params.id === "app.backups.oldest" ? demoOldBackups(request.body?.parameters ?? {})
    : request.params.id === "app.backups.limits.preview" ? demoLimitsPreview(request.body?.parameters ?? {})
    : request.params.id === "storage.files.list" ? demoFiles(request.body?.parameters ?? {})
    : request.params.id === "storage.files.measure" ? demoFileSizes(request.body?.parameters ?? {})
    : request.params.id === "storage.files.trash.list" ? demoFileTrash(request.body?.parameters ?? {})
    : request.params.id === "space.cleanup.preview" && fixture?.categories?.length ? demoSpacePlan(request.body?.parameters ?? {}) : fixture ?? {};
  return json(response, { operation: request.params.id, result });
});
/**
 * Staging answers at the operation's own tier, from the product's registry, with its typed
 * confirmation, so the approval dialog is reviewed as the owner meets it: one click for low, a
 * preview for medium, the password (and the confirmation where asked) for high (M33.13). Nothing
 * is ever approved here.
 */
api.post("/operations/:id/jobs", (request, response) => {
  const operation = operationRegistry.get(request.params.id);
  const parameters = request.body?.parameters ?? {};
  const tier = operation?.risk ?? "high";
  let confirmText = null;
  try { confirmText = typeof operation?.confirm === "function" ? operation.confirm(parameters) || null : null; } catch { confirmText = null; }
  return response.status(201).json({
    job: { id: "demo-job", type: `op:${request.params.id}`, title: operation?.title ?? request.params.id, state: "awaiting_approval", risk: tier, error: null, result: null, parameters, steps: [], approvals: [], createdAt: now().toISOString(), recovery: { reason: operation?.description ?? "" } },
    approval: { tier, passwordRequired: tier === "high", elevated: false, mode: "tiered", reason: "demo: jobs never run here", confirmText, expiresAt: null, expired: false },
  });
});
/**
 * The same for the hosted demo (demo-site/worker.js), which cannot load the registry: each
 * operation's title, tier and description, and its typed confirmation with every parameter in it
 * left as {name}.
 */
const asWritten = new Proxy({}, { get: (_target, name) => `{${String(name)}}` });
export const stagedOperations = () => Object.fromEntries(operationRegistry.list().filter((operation) => !operation.readOnly)
  .map(({ id, title, risk, description, confirm }) => [id, { title, risk, description, confirm: confirm ? confirm(asWritten) : null }]));
// "Try again with more time" (M30.3) stages the timed-out job again, like the product, and never runs it.
api.post("/jobs/:id/more-time", (request, response) => {
  const timedOut = troubleJobs.find((job) => job.id === request.params.id && job.timeout);
  if (!timedOut) return response.status(409).json({ error: "Only a job that ran out of time can be tried again with more time" });
  return response.status(201).json({ job: { id: "demo-job", type: timedOut.type, title: timedOut.title, state: "awaiting_approval", risk: timedOut.risk, error: null, result: null, approvals: [], createdAt: now().toISOString(),
    recovery: { budgetMs: timedOut.timeout.moreTimeMs, retryOf: timedOut.id }, steps: [{ name: "retry", state: "completed", detail: `Trying again with more time. The last run, job ${timedOut.id}, ran out of time.`, createdAt: now().toISOString() }] },
  approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "demo: jobs never run here" } });
});
// What approving a staged job takes, for Repair's approval desk: the tier the job was staged at.
api.get("/jobs/:id/approval", (request, response) => {
  const staged = troubleJobs.find((job) => job.id === request.params.id && job.state === "awaiting_approval");
  if (!staged) return response.status(404).json({ error: "Job not found" });
  return json(response, { jobId: staged.id, tier: staged.risk, passwordRequired: false, elevated: false, mode: "tiered", reason: "demo: jobs never run here", confirmText: null, minimumRole: null });
});

/**
 * The local assistant (M34.2), which the command bar asks (M33.2). The demo runs no model, so every
 * question gets the same short answer with its sources and one step to approve, which is what the
 * command bar needs to be reviewed. The fresh world has no model at all, so its bar stays a search box.
 */
const assistantLimits = { questionChars: 2000, timeoutMs: 120_000, perAccount: 1 };
api.get("/assistant/status", (request, response) => {
  if (scenarioOf(request.get("referer")) === "fresh") {
    return json(response, { ready: false, reachable: false, problem: { reason: "no-model", message: "No local model is set up. Install Ollama from the catalog and pull a model, or give the address of one on your network in Settings." },
      source: null, chatModel: null, embeddings: false, index: { chunks: 412, documents: 38, embedded: 0 }, limits: assistantLimits });
  }
  return json(response, { ready: true, reachable: true, problem: null, source: "catalog", chatModel: "hermes3:8b", embeddings: true, index: { chunks: 412, documents: 38, embedded: 412 }, limits: assistantLimits });
});
api.post("/assistant/ask", (_request, response) => json(response, {
  answer: "Three apps have never been backed up: Vaultwarden, Nextcloud and Homepage [S1]. Vaultwarden holds your passwords, so start with it [S2]. Approve the step below to back it up now, then give it a daily schedule on the Backups page so it stays covered [S3].\n\n(The demo gives this answer to every question.)",
  sources: [
    { id: "S1", kind: "fact", title: "Which apps have backups", ref: "app.backup.protection", excerpt: "vaultwarden: 0 backups; nextcloud: 0 backups; homepage: 0 backups", cited: true },
    { id: "S2", kind: "catalog", title: "Vaultwarden", ref: "catalog/vaultwarden.yaml", excerpt: "Password manager compatible with the Bitwarden apps.", cited: true },
    { id: "S3", kind: "document", title: "Backups: schedules", ref: "docs/ROADMAP-V2.md", excerpt: "Scheduled app backups run as ordinary jobs.", cited: true },
  ],
  plan: { steps: [{ operationId: "app.backup", title: "Back up application data", risk: "medium", readOnly: false, approval: "Preview, then confirm", typedConfirmation: false, parameters: { id: "vaultwarden" },
    why: "Vaultwarden has never been backed up.", request: { method: "POST", path: "/api/v1/operations/app.backup/jobs", body: { parameters: { id: "vaultwarden" } } } }], dropped: [] },
  model: "hermes3:8b", degraded: null, citations: { unknown: [], uncited: [] }, notes: [],
}));

/**
 * Audit (M117): the real audit service and checks over packages/audit's made-up Cloudflare account
 * and repositories (scripts/demo-audit.mjs), built once per world the first time it is asked for.
 * Running it again or changing it is refused: the demo has nothing real to read.
 */
const auditWorlds = new Map();
api.get("/account-audit", async (request, response, next) => {
  const scenario = scenarioOf(request.get("referer"));
  if (!auditWorlds.has(scenario)) auditWorlds.set(scenario, demoAuditWorld({ world: scenario }));
  try { response.json(await (await auditWorlds.get(scenario)).status()); } catch (error) { next(error); }
});
api.get("/account-audit/report", async (request, response, next) => {
  const scenario = scenarioOf(request.get("referer"));
  const format = request.query.format === "html" ? "html" : "markdown";
  if (!auditWorlds.has(scenario)) auditWorlds.set(scenario, demoAuditWorld({ world: scenario }));
  try { response.json({ report: (await auditWorlds.get(scenario)).report(format) }); } catch (error) { next(error); }
});
api.post("/account-audit/run", (_request, response) => response.status(409).json({ started: false, running: false, reason: demoAuditRefusal }));
api.get("/account-audit/updates/setup", async (request, response) => {
  const setup = (await demoSources(request)).setup(String(request.query.repository ?? ""));
  if (!setup) return response.status(404).json({ error: "BoxPilot has not read that repository", code: "repository_unknown" });
  response.json({ setup });
});
api.get("/account-audit/updates/script", async (request, response) => response.json({ script: (await demoSources(request)).script() }));
// Accepted, and like every change here not kept.
api.put("/account-audit/updates/sites", (_request, response) => response.json({ saved: true }));
api.put("/account-audit/settings", (_request, response) => response.status(409).json({ error: demoAuditRefusal, code: "demo_audit" }));

/**
 * Site traffic: the real service and root task over a made-up Cloudflare with a year of traffic for
 * four placeholder domains (scripts/demo-traffic.mjs), read once the first time it is asked for.
 */
let demoTraffic = null;
api.get("/site-traffic", async (_request, response, next) => {
  demoTraffic ??= demoTrafficStatus();
  try { response.json(await demoTraffic); } catch (error) { next(error); }
});
api.post("/site-traffic/run", (_request, response) => response.status(409).json({ started: false, running: false, reason: demoTrafficRefusal }));
api.put("/site-traffic/settings", (_request, response) => response.status(409).json({ error: demoTrafficRefusal, code: "demo_traffic" }));

/**
 * Agents (M37): the real agent service and runner on a temporary database per world, with a
 * stand-in model instead of Unsloth (scripts/demo-agents.mjs). The list routes are named here so the
 * static bundle carries them; everything else under /agents reaches the same world.
 */
// The agents see every installed app, the Cloudflare Tunnel app with no port of its own among them.
export const agentsDemo = createAgentsDemo({
  inventory, apps: { ...installed, ...Object.fromEntries([...installedWithoutPorts].map((id) => [id, null])) }, services: Object.fromEntries(scenarioNames.map((name) => [name, fixturesFor(name)["service.list"]])), scenarioOf,
  // The agents' readers (M69) answer from the same fixtures the pages show.
  reads: (name) => ({ ...fixturesFor(name), "virtualization.inventory.inspect": demoDomains() }), checklistFor, resilienceFor,
});
api.get("/agents", agentsDemo.handle);
api.get("/agents/catalog", agentsDemo.handle);
api.get("/agents/usage", agentsDemo.handle);
api.get("/agents/runtime", agentsDemo.handle);
api.get("/agents/glance", agentsDemo.handle);
api.get("/agents/proposals", agentsDemo.handle);
api.get("/agents/knowledge", agentsDemo.handle);
api.get("/agents/zulip", agentsDemo.handle);
// Today's app cards (M51): no world here installs an app with a reader, which the server answers
// with an empty list. Left unanswered, Today said the apps' figures could not be read.
api.get("/apps/glances", (_request, response) => json(response, { glances: [], liveKnown: true }));
// A card's step named as the job it was staged as: the demo stages nothing (its job is "demo-job"),
// so the card is answered as it stands, the way reading it again would.
api.post("/agents/proposals/:proposalId/steps/:step/job", (request, response, next) => {
  request.method = "GET";
  request.url = `/agents/proposals/${encodeURIComponent(request.params.proposalId)}`;
  agentsDemo.handle(request, response, next);
});
api.use(agentsDemo.handle);

api.all("/{*rest}", (_request, response) => response.status(404).json({ error: "Not part of the demo", code: "demo_missing" }));
app.use("/api/v1", api);
app.use(express.static(dist, { index: false }));
/**
 * The looks the bar offers, read from the interface's own list as scripts/readme-every-look.mjs
 * reads it, so a new look is offered here without anyone adding it. No list, no menu: this module
 * is also imported where only its fixtures are wanted.
 */
const looksSource = await readFile(path.join(root, "src", "looks", "looks.ts"), "utf8").catch(() => "");
export const demoLooks = [...looksSource.matchAll(/\{ id: "([a-z]+)", name: "([^"]+)", caption: "[^"]*", modes: "(?:both|light|dark)"/g)].map(([, id, name]) => ({ id, name }));
const defaultLook = looksSource.match(/export const DEFAULT_LOOK: LookId = "([a-z]+)"/)?.[1] ?? "blend";

/**
 * The page is served with a small bar naming the world it is in, so the empty and broken states are
 * something you can click to rather than a query parameter you have to know about. It is appended
 * to the demo's own copy of the page and never reaches a real build.
 */
export const switcher = (current) => `<script>
  // The hosted demo opens in light mode the first time a browser visits, in the look a new install
  // starts in, Home + Ops, so a newcomer sees what they would get (owner, 2026-12-25). That look is
  // the app's own default, so no look is stored. This runs before the app's module script, so the
  // app reads the mode as if the visitor had chosen it. The marker makes it a one-time default: a
  // visitor who then picks System in Settings → Appearance keeps that choice, since picking System
  // removes the key this would otherwise put back.
  (() => {
    try {
      // ?look=<id> opens the demo in that look, for a link that shows one. Stored like a choice in
      // Settings, then taken out of the address: left there, every reload would undo a later choice.
      const address = new URL(window.location.href);
      const asked = address.searchParams.get("look");
      if (asked !== null) {
        if (${JSON.stringify(demoLooks.map((look) => look.id))}.includes(asked)) localStorage.setItem("boxpilot-look", asked);
        address.searchParams.delete("look");
        window.location.replace(address);
        return;
      }
      if (localStorage.getItem("boxpilot-demo-defaults") === "1") return;
      localStorage.setItem("boxpilot-demo-defaults", "1");
      if (!localStorage.getItem("boxpilot-theme")) { localStorage.setItem("boxpilot-theme", "light"); document.documentElement.setAttribute("data-theme", "light"); }
    } catch { /* no storage: the app's own defaults */ }
  })();
</script>
<style>
  :root { --shell-bottom-inset: 40px; }
  #demo-worlds { position: fixed; bottom: 0; left: 0; right: 0; z-index: 2147483647; display: flex; gap: .5rem; align-items: center;
    padding: .4rem .75rem; font: 500 12px/1.5 ui-sans-serif, system-ui, sans-serif; color: #cbd5e1;
    background: #0b1220ee; border-top: 1px solid #1e293b; backdrop-filter: blur(6px); }
  /* The bar is not a page of BoxPilot, so a look that sets one size for all text leaves it alone. */
  #demo-worlds :is(a, b, span, select, option) { font: inherit; }
  #demo-worlds b { color: #94a3b8; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; font-size: 11px; }
  #demo-worlds a { color: #cbd5e1; text-decoration: none; padding: .2rem .55rem; border-radius: 999px; border: 1px solid #1e293b; }
  #demo-worlds a[data-current="true"] { background: #34d399; border-color: #34d399; color: #04231a; }
  #demo-worlds b.look { margin-left: .6rem; }
  #demo-worlds select { max-width: 11rem; padding: .15rem .4rem; border: 1px solid #1e293b; border-radius: 999px; font: inherit; color: #cbd5e1; background: #0b1220; }
  #demo-worlds span { color: #64748b; margin-left: auto; }
  #demo-worlds a.all-demos { border-color: transparent; text-decoration: underline; }
  @media (max-width: 1040px) { #demo-worlds { flex-wrap: wrap; row-gap: .15rem; } #demo-worlds :is(a, b) { white-space: nowrap; } }
  @media (max-width: 620px) { #demo-worlds span, #demo-worlds b.look { display: none; } #demo-worlds select { max-width: 7.25rem; } #demo-worlds a.all-demos { padding-inline: .3rem; } #demo-worlds a.guide-link { margin-left: auto; } }
</style>
<div id="demo-worlds"><b>Demo world</b>${scenarioNames.map((name) => {
  const description = { default: "a lived-in server", fresh: "nothing set up yet", trouble: "installed but unwell" }[name];
  return `<a href="#" data-world="${name}" data-current="${name === current}" title="${description}">${name}</a>`;
}).join("")}${demoLooks.length ? `<b class="look">Look</b><select id="demo-look" aria-label="Look" title="Every page in another of the ${demoLooks.length} looks">${demoLooks.map((look) => `<option value="${look.id}">${look.name}</option>`).join("")}</select>` : ""}<span>Fictional data. Nothing here touches a real machine.</span><a class="all-demos guide-link" href="https://getnerp.com/guides/boxpilot/" title="What BoxPilot is and how it works, step by step">Presentation demo</a><a class="all-demos" href="https://getnerp.com/" title="The index this demo is listed on">All demos</a></div>
<script>
  // The links take a second row on a phone, so the bar says how tall it is; the 40px above holds until then.
  new ResizeObserver(([entry]) => {
    document.documentElement.style.setProperty("--shell-bottom-inset", entry.target.offsetHeight + "px");
  }).observe(document.getElementById("demo-worlds"));
  document.getElementById("demo-worlds").addEventListener("click", (event) => {
    const chosen = event.target.closest("[data-world]");
    if (!chosen) return;
    event.preventDefault();
    const url = new URL(window.location.href);
    chosen.dataset.world === "default" ? url.searchParams.delete("scenario") : url.searchParams.set("scenario", chosen.dataset.world);
    window.location.assign(url);
  });
  // The look menu: the look this browser is in, and a choice stored as Settings → Appearance
  // stores it. The page is loaded again, since the look is read before the page draws.
  const looks = document.getElementById("demo-look");
  if (looks) {
    try { looks.value = localStorage.getItem("boxpilot-look") || ${JSON.stringify(defaultLook)}; } catch { /* no storage: the first in the list */ }
    looks.addEventListener("change", () => {
      try { localStorage.setItem("boxpilot-look", looks.value); } catch { return; }
      window.location.reload();
    });
  }
</script>`;

const indexHtml = await readFile(path.join(dist, "index.html"), "utf8");
// The switcher's script and style bodies do not vary with the world (only its links do), so the
// default world's shell carries every inline piece any world will serve.
headers = securityHeaders({ html: indexHtml.replace("</body>", `${switcher("default")}</body>`) });
app.get("/{*rest}", (request, response) => {
  const current = scenarioNames.includes(request.query.scenario) ? request.query.scenario : "default";
  // Fictional per-tab scenarios use the same-origin document URL. Production keeps no-referrer.
  response.setHeader("Referrer-Policy", "same-origin");
  response.type("html").send(indexHtml.replace("</body>", `${switcher(current)}</body>`));
});
// Only when run directly: importing this module for its fixtures must not start a server.
if (import.meta.main) app.listen(port, "127.0.0.1", () => console.log(`BoxPilot demo (${productVersion}) with fictional data at http://127.0.0.1:${port}`));
