import { describe, expect, it } from "vitest";
import type { Job } from "../operations";
import type { AppFact, ChecklistItem, FactValues } from "./facts";
import { appFactsFrom, inventoryFactsFrom, outagesFrom, watchFactsFrom } from "./facts";
import { elapsed, greeting, relativeTime, shortAge, size } from "./format";
import { appHealth, buildNeeds, groupByTier, needsLabel, reachOf, sortNeeds, verdictFor, type Need } from "./needs";
import { outageDetail, outageTitle, type OutageFact } from "./outage";

const now = Date.parse("2026-09-28T12:00:00Z");
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

const none: FactValues = {
  catalog: null, inventory: null, updates: null, behind: null, unattended: null, services: null, watch: null, repairs: null, jobs: null,
  schedules: null, protection: null, offBox: null, database: null, setup: null, checklist: null, vms: null, databaseCopies: null, rebuild: null, outages: null,
};
const facts = (overrides: Partial<FactValues>): FactValues => ({ ...none, ...overrides });

function app(overrides: Partial<AppFact> = {}): AppFact {
  return {
    id: "jellyfin", name: "Jellyfin", icon: "🎬", category: "Media", running: true, paused: false, status: "running", health: "healthy",
    troubledSidecar: null, updateAvailable: false, folderProblems: 0, vpnLeaked: false, stoppedOnPurpose: false, url: "http://192.0.2.10:8096", port: 8096,
    exposure: "lan", served: false, drill: null, ...overrides,
  };
}

function job(overrides: Partial<Job>): Job {
  return { id: "j", type: "op:apt.upgrade", title: "Install package updates", state: "completed", risk: "medium", error: null, result: null, steps: [], approvals: [], createdAt: hoursAgo(1), ...overrides };
}

const ids = (needs: Need[]) => needs.map((need) => need.id);

describe("what needs you", () => {
  it("says nothing when every source answered and nothing is wrong", () => {
    const needs = buildNeeds(facts({
      catalog: { apps: [app()], total: 160, liveKnown: true }, updates: { count: 0, security: 0, rebootRequired: false }, unattended: { enabled: true },
      services: { failed: 0 }, watch: { targetConfigured: true, alerts: [], notices: [] }, repairs: { findings: [], unavailableChecks: [] }, jobs: [],
      database: { lastBackupAt: hoursAgo(3) },
    }), { now, role: "owner" });
    expect(needs).toEqual([]);
  });

  it("puts problems before things to look at, and suggestions last", () => {
    const needs = buildNeeds(facts({
      catalog: { apps: [app({ id: "vaultwarden", name: "Vaultwarden", running: false, status: "exited" }), app({ id: "open-webui", name: "Open WebUI", running: false, paused: true, status: "paused" }), app({ updateAvailable: true })], total: 160, liveKnown: true },
      updates: { count: 4, security: 1, rebootRequired: false },
      watch: { targetConfigured: true, alerts: [{ family: "flow.failed", title: "Automation stopped: Update night", since: hoursAgo(30), announced: true }], notices: [] },
      repairs: { findings: [{ id: "stale-mount:media", severity: "critical", title: "/mnt/media is mounted from a drive that is gone", detail: "", evidence: ["mounted from /dev/sda2"], fix: { operationId: "storage.remount", parameters: { name: "media" }, label: "Reconnect the drive", preview: "Mounts it again." }, manual: null }], unavailableChecks: [] },
      jobs: [job({ id: "s1", type: "op:storage.remount", title: "Reconnect a drive", state: "awaiting_approval", risk: "medium" })],
    }), { now, role: "owner" });
    expect(ids(needs)).toEqual([
      "app-down:vaultwarden", "repair:stale-mount:media", // danger: health first, then Repair
      "alert:flow.failed:0", "approval:s1", "updates", // warning: alerts, approvals, updates
      "app-paused:open-webui", "app-update:jellyfin", // neutral
    ]);
    const repair = needs.find((need) => need.id === "repair:stale-mount:media")!;
    expect(repair.action).toMatchObject({ operationId: "storage.remount", label: "Reconnect the drive", risk: "medium", parameters: { name: "media" } });
    expect(repair.view).toBe("repairs");
    expect(needs.find((need) => need.id === "approval:s1")).toMatchObject({ risk: "medium", view: "repairs", action: { operationId: "storage.remount", label: "Review", risk: "medium", existingJobId: "s1", parameters: {} } });
    expect(needs.find((need) => need.id === "alert:flow.failed:0")).toMatchObject({ view: "automations", detail: "For 30 hours" });
    // BoxPilot's own restart that gave up or failed is made from Services (sweep 5).
    const [restart] = buildNeeds(facts({ watch: { targetConfigured: true, alerts: [{ family: "boxpilot.restart", title: "BoxPilot needs a restart", since: hoursAgo(2), announced: true }], notices: [] } }), { now, role: "owner" });
    expect(restart).toMatchObject({ id: "alert:boxpilot.restart:0", view: "services" });
    expect(needs.find((need) => need.id === "updates")).toMatchObject({ title: "4 updates available", detail: "1 security fix among them", action: { operationId: "apt.upgrade", risk: "medium" } });
  });

  it("offers only the fixes the role may start, and none to a viewer", () => {
    const input = facts({
      catalog: { apps: [app({ running: false, status: "exited" })], total: 1, liveKnown: true },
      updates: { count: 2, security: 0, rebootRequired: true },
    });
    const owner = buildNeeds(input, { now, role: "owner" });
    expect(owner.find((need) => need.id === "reboot")?.action?.risk).toBe("high");
    const operator = buildNeeds(input, { now, role: "operator" });
    expect(operator.find((need) => need.id === "reboot")?.action).toBeNull();
    expect(operator.find((need) => need.id === "app-down:jellyfin")?.action?.risk).toBe("low");
    const viewer = buildNeeds(input, { now, role: "viewer" });
    expect(viewer.every((need) => need.action === null)).toBe(true);
    // The facts stay: a viewer still sees what is wrong, and where it is.
    expect(ids(viewer)).toEqual(ids(owner));
  });

  it("counts what reached nobody, and says why", () => {
    const needs = buildNeeds(facts({ watch: watchFactsFrom({ targetConfigured: false, conditions: [{ key: "storage.smart", active: true, details: [{ title: "sda reports SMART problems", announced: false }] }], notices: [{ key: "release.available", title: "BoxPilot 2.0 is out" }] }) }), { now, role: "owner" });
    expect(needs[0]).toMatchObject({ id: "alert:storage.smart:0", severity: "danger" });
    expect(needs.find((need) => need.id === "unannounced")).toMatchObject({ title: "BoxPilot could not tell you about 2 things", detail: "No notification target is set", view: "settings" });
  });

  it("sends a full system disk to Housekeeping and a full drive to Storage's Mounts, not to Repair, which has no finding for either", () => {
    const needs = buildNeeds(facts({ watch: watchFactsFrom({ targetConfigured: true, conditions: [
      { key: "storage.root.full", active: true, details: [{ title: "Root disk is 93% full", announced: true }] },
      { key: "storage.mount.full", active: true, details: [{ title: "/mnt/media is 96% full", announced: true }] },
    ], notices: [] }) }), { now, role: "viewer" });
    expect(needs.find((need) => need.id === "alert:storage.root.full:0")).toMatchObject({ view: "system", severity: "danger", action: { kind: "open", label: "Free up space", open: { view: "system", tab: "housekeeping" } } });
    expect(needs.find((need) => need.id === "alert:storage.mount.full:1")).toMatchObject({ view: "storage", action: { kind: "open", label: "Open Mounts", open: { view: "storage", tab: "mounts" } } });
  });

  it("opens the Tailnet tab for the server's Tailscale key", () => {
    const needs = buildNeeds(facts({ watch: { targetConfigured: true, notices: [], alerts: [{ family: "tailscale.key", title: "The server's Tailscale key expires on 2027-01-10", since: hoursAgo(1), announced: true }] } }), { now, role: "viewer" });
    expect(needs.find((need) => need.id === "alert:tailscale.key:0")).toMatchObject({ view: "network", action: { kind: "open", label: "Open Tailnet", open: { view: "network", tab: "tailnet" } } });
  });

  it("says a failed app backup once, with a way to run it again, and leaves one that ran again alone", () => {
    const needs = buildNeeds(facts({
      catalog: { apps: [app({ id: "immich", name: "Immich" })], total: 1, liveKnown: true },
      jobs: [
        job({ id: "b2", type: "op:app.backup", state: "failed", parameters: { id: "immich" }, error: "tar failed: No space left on device", createdAt: hoursAgo(16) }),
        job({ id: "b1", type: "op:app.backup", state: "completed", parameters: { id: "immich" }, createdAt: hoursAgo(40) }),
        job({ id: "x", type: "op:homepage.sync", state: "failed", error: "restarted", createdAt: hoursAgo(2), steps: [{ name: "rerun", state: "started", detail: "", createdAt: hoursAgo(2) }] }),
      ],
      schedules: [{ id: "s1", operationId: "app.backup", title: "Back up application data", parameters: { subject: "immich" }, enabled: true, overdue: false, cadence: "daily at 03:00", lastRunAt: hoursAgo(16), lastOutcome: "failed", lastReason: "tar failed" }],
    }), { now, role: "owner" });
    expect(ids(needs)).toEqual(["backup-failed:immich"]);
    // No space left fails the same way every time: the button frees space rather than backing up again.
    expect(needs[0]).toMatchObject({ title: "The last backup of Immich failed", detail: "tar failed: No space left on device", appId: "immich", action: { kind: "open", label: "Free up space", open: { view: "system", tab: "housekeeping" } } });
    const flaky = buildNeeds(facts({ catalog: { apps: [app({ id: "immich", name: "Immich" })], total: 1, liveKnown: true }, jobs: [job({ id: "b2", type: "op:app.backup", state: "failed", parameters: { id: "immich" }, error: "tar failed: file changed as we read it" })] }), { now, role: "owner" });
    expect(flaky[0].action).toMatchObject({ operationId: "app.backup", parameters: { id: "immich" }, label: "Back up again" });
  });

  it("keeps a failed backup on Home while a retry is only staged, or was opened and cancelled", () => {
    const failed = job({ id: "b2", type: "op:app.backup", state: "failed", parameters: { id: "immich" }, error: "tar failed: No space left on device", createdAt: hoursAgo(16) });
    const listed = (jobs: Job[]) => ids(buildNeeds(facts({ catalog: { apps: [app({ id: "immich", name: "Immich" })], total: 1, liveKnown: true }, jobs }), { now, role: "owner" }));
    expect(listed([failed])).toContain("backup-failed:immich");
    // "Back up again" opened and then closed leaves a cancelled job newer than the failure.
    expect(listed([job({ id: "b3", type: "op:app.backup", state: "cancelled", parameters: { id: "immich" }, createdAt: hoursAgo(1) }), failed])).toContain("backup-failed:immich");
    expect(listed([job({ id: "b4", type: "op:app.backup", state: "awaiting_approval", parameters: { id: "immich" }, createdAt: hoursAgo(1) }), failed])).toContain("backup-failed:immich");
    // One that ran and finished is the newest word.
    expect(listed([job({ id: "b5", type: "op:app.backup", state: "completed", parameters: { id: "immich" }, createdAt: hoursAgo(1) }), failed])).not.toContain("backup-failed:immich");
  });

  it("writes a size in the next unit where the smaller one would round up into it", () => {
    expect(size(1024 ** 3 - 1)).toBe("1.0 GB");
    expect(size(999.96 * 1024 ** 3)).toBe("1.0 TB");
    expect(size(412 * 1024 ** 2)).toBe("412 MB");
    expect(size(11 * 1024 ** 3)).toBe("11.0 GB");
  });

  it("lets a failed backup go once the app has been backed up since, however that happened", () => {
    const failed = job({ id: "b2", type: "op:app.backup", state: "failed", parameters: { id: "immich" }, error: "tar failed: No space left on device", createdAt: hoursAgo(16) });
    const schedule = { id: "s1", operationId: "app.backup", title: "Back up application data", parameters: { subject: "immich" }, enabled: true, overdue: false, cadence: "daily at 03:00", lastRunAt: hoursAgo(16), lastOutcome: "failed", lastReason: "tar failed" };
    const listed = (overrides: Partial<FactValues>) => ids(buildNeeds(facts({ catalog: { apps: [app({ id: "immich", name: "Immich" })], total: 1, liveKnown: true }, jobs: [failed], schedules: [schedule], ...overrides }), { now, role: "owner" }));
    expect(listed({})).toEqual(["backup-failed:immich"]);
    // Repair's "Back up now" for several apps is one app.backup.many; the backups list knows the newest copy.
    expect(listed({ jobs: [job({ id: "m", type: "op:app.backup.many", state: "completed", parameters: { ids: ["immich", "jellyfin"] }, createdAt: hoursAgo(2) }), failed] })).toEqual([]);
    expect(listed({ protection: [{ id: "immich", name: "Immich", protectable: true, backups: 3, newestAt: hoursAgo(1) }] })).toEqual([]);
    // A copy older than the failure, or another app's, settles nothing.
    expect(listed({ protection: [{ id: "immich", name: "Immich", protectable: true, backups: 3, newestAt: hoursAgo(20) }] })).toEqual(["backup-failed:immich"]);
    expect(listed({ jobs: [job({ id: "m", type: "op:app.backup.many", state: "completed", parameters: { ids: ["jellyfin"] }, createdAt: hoursAgo(2) }), failed] })).toEqual(["backup-failed:immich"]);
    // "The backup succeeded, but it did not start again": the copy is made; the app being down is its own line.
    expect(listed({ jobs: [{ ...failed, error: "The backup succeeded (immich-20260928.tar.zst), but Immich did not start again: port busy" }], schedules: [] })).toEqual([]);
  });

  it("lets a failed scheduled backup go once the same backup has worked since, rather than waiting for the next night", () => {
    const schedule = { id: "s1", operationId: "backup.remote.sync", title: "Copy backups to another machine", parameters: null, enabled: true, overdue: false, cadence: "daily at 04:00", lastRunAt: hoursAgo(8), lastOutcome: "failed" as const, lastReason: "Mount an independent filesystem at /mnt/boxpilot/backup" };
    const listed = (jobs: Job[]) => ids(buildNeeds(facts({ schedules: [schedule], jobs }), { now, role: "owner" })).filter((id) => id.startsWith("schedule:"));
    expect(listed([])).toEqual(["schedule:s1"]);
    expect(listed([job({ id: "c", type: "op:backup.remote.sync", state: "completed", createdAt: hoursAgo(1) })])).toEqual([]);
    expect(listed([job({ id: "c", type: "op:backup.remote.sync", state: "failed", createdAt: hoursAgo(1) })])).toEqual(["schedule:s1"]);
    expect(listed([job({ id: "c", type: "op:backup.remote.sync", state: "completed", createdAt: hoursAgo(9) })])).toEqual(["schedule:s1"]);
  });

  it("carries over what the Classic overview warned about: backups, the database, a failed job, setup", () => {
    const needs = buildNeeds(facts({
      protection: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 0, newestAt: null }],
      schedules: [],
      offBox: { verdict: { configured: false, lastSyncAt: null, ageDays: null, where: [], state: "none", behindHours: null }, inputs: {} },
      database: { lastBackupAt: hoursAgo(24 * 9) },
      jobs: [job({ id: "f", type: "op:app.update", title: "Update Immich", state: "failed", error: "pull failed" })],
      setup: { firstRun: true },
      checklist: { done: 1, total: 4, items: [
        { id: "firewall", title: "Turn on the firewall with a profile", detail: "Block everything you did not ask for.", done: false, optional: false, view: "firewall" },
        { id: "backups", title: "Keep a copy of your backups off this box", detail: "", done: false, optional: false, view: "backups" },
        { id: "ups", title: "Protect against power cuts", detail: "", done: false, optional: true, view: "system" },
        { id: "tailscale", title: "Reach BoxPilot from anywhere", detail: "", done: true, optional: false, view: "network" },
      ] },
    }), { now, role: "owner" });
    expect(ids(needs)).toEqual(["unprotected", "off-box", "database", "job:f", "setup", "checklist:firewall"]);
    expect(needs.find((need) => need.id === "database")?.title).toBe("BoxPilot's database was last backed up 9 days ago");
    expect(needs.find((need) => need.id === "database")?.action).toMatchObject({ operationId: "controller.backup.create", risk: "low" });
    expect(needs.find((need) => need.id === "off-box")?.action).toBeNull(); // nowhere to copy to yet
    expect(needs.find((need) => need.id === "job:f")?.title).toBe("Failed: Update Immich");
  });

  it("says the steps of protecting the server as one row that opens Setup, and the owner's missing recovery codes as their own (M61)", () => {
    const item = (id: string, title: string, done: boolean, extra: Partial<ChecklistItem> = {}): ChecklistItem => ({ id, title, detail: "", done, optional: false, view: "backups", ...extra });
    const checklist = (items: ChecklistItem[], done: number) => ({ done: 0, total: items.length, items, protect: { steps: ["backups", "first-backup", "restore-drill", "notifications", "recovery-kit"], done } });
    const steps = [
      item("backups", "Keep a copy of your backups off this box", true, { group: "protect" }),
      item("first-backup", "Back up your apps", false, { group: "protect" }),
      item("restore-drill", "Rehearse a restore", false, { group: "protect" }),
      item("notifications", "Get alerts on your phone", true, { group: "protect", view: "settings" }),
      item("recovery-kit", "Save the recovery kit", false, { group: "protect", view: "repairs" }),
      item("recovery-codes", "Save recovery codes for your account", false, { view: "settings" }),
    ];
    const needs = buildNeeds(facts({ checklist: checklist(steps, 2) }), { now, role: "owner" });
    expect(ids(needs)).toEqual(["checklist:recovery-codes", "checklist:protect"]);
    expect(needs.find((need) => need.id === "checklist:protect")).toMatchObject({ title: "Protect this server in ten minutes", detail: "2 of 5 done. Next: back up your apps", view: "setup", action: null });
    // Every step done, or only those another row already says: no row.
    expect(ids(buildNeeds(facts({ checklist: checklist(steps.map((entry) => ({ ...entry, done: true })), 5) }), { now, role: "owner" }))).toEqual([]);
    // A step not read is not called undone.
    expect(ids(buildNeeds(facts({ checklist: checklist(steps.map((entry) => (entry.group ? { ...entry, known: entry.done } : { ...entry, done: true })), 2) }), { now, role: "owner" }))).toEqual([]);
  });

  // M36: a failure fixed or tried again since used to stay on Home as something that needs you.
  it("lets a failure go once it has been dealt with, and points at its job", () => {
    const failed = job({ id: "f", type: "op:app.update", title: "Update Immich", state: "failed", error: "pull failed", parameters: { id: "immich" }, createdAt: hoursAgo(3) });
    const shown = (jobs: Job[]) => buildNeeds(facts({ jobs }), { now, role: "owner" }).filter((need) => need.kind === "job");
    expect(shown([failed])).toMatchObject([{ id: "job:f", jobId: "f", detail: "pull failed" }]);
    // Tried again on the same app, and it worked, or is still going, or waits for approval.
    for (const state of ["completed", "applying", "awaiting_approval"]) {
      expect(shown([job({ id: "g", type: "op:app.update", state, parameters: { id: "immich" }, createdAt: hoursAgo(1) }), failed]), state).toEqual([]);
    }
    // The same operation on another app, or a cancelled retry, settles nothing.
    expect(shown([job({ id: "g", type: "op:app.update", state: "completed", parameters: { id: "jellyfin" }, createdAt: hoursAgo(1) }), failed])).toHaveLength(1);
    expect(shown([job({ id: "g", type: "op:app.update", state: "cancelled", parameters: { id: "immich" }, createdAt: hoursAgo(1) }), failed])).toHaveLength(1);
    // Tried again with more time: the retry names it.
    expect(shown([job({ id: "g", type: "op:app.update", state: "completed", parameters: { id: "immich" }, recovery: { retryOf: "f" }, createdAt: hoursAgo(1) }), failed])).toEqual([]);
    // Dismissed by the owner, or a week old: Activity keeps it, Home lets it go.
    expect(shown([{ ...failed, steps: [{ name: "dismissed", state: "completed", detail: "Dismissed by alex", createdAt: hoursAgo(2) }] }])).toEqual([]);
    expect(shown([{ ...failed, createdAt: hoursAgo(24 * 8) }])).toEqual([]);
  });

  it("shows the newest failure still open, and counts the rest", () => {
    const needs = buildNeeds(facts({ jobs: [
      job({ id: "a", type: "op:apt.upgrade", state: "failed", title: "Install package updates", error: "dpkg lock", createdAt: hoursAgo(1) }),
      job({ id: "b", type: "op:app.update", state: "failed", title: "Update Immich", error: "pull failed", parameters: { id: "immich" }, createdAt: hoursAgo(2) }),
      job({ id: "c", type: "op:homepage.sync", state: "failed", title: "Sync Homepage", createdAt: hoursAgo(3), steps: [{ name: "dismissed", state: "completed", detail: "", createdAt: hoursAgo(2) }] }),
    ] }), { now, role: "owner" });
    expect(needs.filter((need) => need.kind === "job")).toMatchObject([{ id: "job:a", title: "Failed: Install package updates", detail: "dpkg lock · 1 more failed job in Activity" }]);
  });

  it("opens a job waiting for approval at that job", () => {
    const needs = buildNeeds(facts({ jobs: [job({ id: "s", type: "op:storage.remount", title: "Reconnect a drive", state: "awaiting_approval" })] }), { now, role: "owner" });
    expect(needs.find((need) => need.kind === "approval")).toMatchObject({ jobId: "s", risk: "medium", action: { label: "Review", existingJobId: "s", risk: "medium" } });
    // A viewer only looks; an operator may not approve what only the owner can.
    expect(buildNeeds(facts({ jobs: [job({ id: "s", type: "op:storage.remount", state: "awaiting_approval" })] }), { now, role: "viewer" })[0].action).toBeNull();
    expect(buildNeeds(facts({ jobs: [job({ id: "r", type: "op:system.reboot", risk: "high", state: "awaiting_approval" })] }), { now, role: "operator" })[0].action).toBeNull();
  });

  it("offers to copy the backups off the box when a destination is set up but behind", () => {
    const needs = buildNeeds(facts({ offBox: { verdict: { configured: true, lastSyncAt: hoursAgo(24 * 10), ageDays: 10, where: ["another machine"], state: "stale", behindHours: null }, inputs: { ssh: { configured: true, lastSyncAt: hoursAgo(240) } } } }), { now, role: "owner" });
    expect(needs[0]).toMatchObject({ id: "off-box", title: "The copy of your backups off this server is 10 days old", action: { operationId: "backup.remote.sync", label: "Copy now", risk: "medium" } });
  });

  // R5B4-7: a recent copy that left files out said nothing on Home.
  it("says when the last copy off the box left files out", () => {
    const needs = buildNeeds(facts({ offBox: { verdict: { configured: true, lastSyncAt: hoursAgo(2), ageDays: 0, where: ["a backup drive"], state: "ok", behindHours: null, skipped: 2 }, inputs: { drive: { configured: true, lastSyncAt: hoursAgo(2), skipped: 2 } } } }), { now, role: "owner" });
    expect(needs[0]).toMatchObject({ id: "off-box", title: "The last copy off this server left 2 files out", action: { operationId: "backup.sync", label: "Copy now" } });
  });

  it("leaves an app's folder problem to Repair's finding when the scan answered", () => {
    const folder = app({ id: "qbittorrent", name: "qBittorrent", folderProblems: 1 });
    expect(ids(buildNeeds(facts({ catalog: { apps: [folder], total: 1, liveKnown: true } }), { now, role: "owner" }))).toEqual(["app-folder:qbittorrent"]);
    const withScan = buildNeeds(facts({ catalog: { apps: [folder], total: 1, liveKnown: true }, repairs: { findings: [{ id: "app-folder:qbittorrent", severity: "warning", title: "qBittorrent cannot write to its data folder", detail: "", evidence: [], fix: null, manual: "Fix it." }], unavailableChecks: [] } }), { now, role: "owner" });
    expect(ids(withScan)).toEqual(["repair:app-folder:qbittorrent"]);
  });

  it("groups by the tier of the fix for Ops, and keeps what has none to look at", () => {
    const needs = buildNeeds(facts({
      catalog: { apps: [app({ running: false, status: "exited" })], total: 1, liveKnown: true },
      updates: { count: 3, security: 0, rebootRequired: true },
      services: { failed: 2 },
    }), { now, role: "owner" });
    const tiers = groupByTier(needs);
    expect(ids(tiers.high)).toEqual(["reboot"]);
    expect(ids(tiers.medium)).toEqual(["updates"]);
    expect(ids(tiers.low)).toEqual(["app-down:jellyfin"]);
    expect(ids(tiers.look)).toEqual(["services"]);
  });

  it("sorts stably by severity, then kind", () => {
    const need = (id: string, kind: Need["kind"], severity: Need["severity"]): Need => ({ id, kind, severity, title: id, detail: null, view: "home", action: null });
    expect(ids(sortNeeds([need("a", "setup", "neutral"), need("b", "backup", "danger"), need("c", "alert", "warning"), need("d", "alert", "danger"), need("e", "alert", "danger")]))).toEqual(["d", "e", "b", "c", "a"]);
  });
});

describe("apps that are not running, on the owner's real server", () => {
  // Home on the owner's server the evening it shipped: three apps the owner had stopped from BoxPilot, and six
  // listed as installed with no container, each called a problem of its own.
  const catalog = (apps: AppFact[]) => facts({ catalog: { apps, total: 160, liveKnown: true } });

  it("says an app stopped from BoxPilot is stopped, quietly, with Start", () => {
    const plex = app({ id: "plex", name: "Plex Media Server", running: false, status: "exited", stoppedOnPurpose: true });
    const [need] = buildNeeds(catalog([plex]), { now, role: "owner" });
    expect(need).toMatchObject({ id: "app-stopped:plex", severity: "neutral", title: "Plex Media Server is stopped", appId: "plex", action: { operationId: "app.action", label: "Start", parameters: { id: "plex", action: "start" } } });
    expect(appHealth(plex, undefined, now)).toMatchObject({ status: "neutral", label: "Stopped" });
  });

  it("still calls an app that stopped by itself, or keeps restarting, a problem", () => {
    const crashed = app({ id: "plex", name: "Plex Media Server", running: false, status: "exited" });
    const looping = app({ id: "immich", name: "Immich", running: false, status: "restarting", stoppedOnPurpose: true });
    expect(buildNeeds(catalog([crashed, looping]), { now, role: "owner" }).map((need) => [need.id, need.severity])).toEqual([["app-down:plex", "danger"], ["app-down:immich", "danger"]]);
  });

  it("says once which apps have no container, rather than a problem each", () => {
    const absent = ["AnythingLLM", "AuDHDMAP", "Dockge", "Homepage", "IT-Tools", "Open WebUI"].map((name) => app({ id: name.toLowerCase(), name, running: false, status: "absent" }));
    const needs = buildNeeds(catalog(absent), { now, role: "owner" });
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({ id: "apps-missing", severity: "warning", view: "catalog", title: "AnythingLLM, AuDHDMAP and 4 more have lost their containers", action: null });
    expect(needs[0].detail).toContain("Start each from Apps");
    expect(needs[0].appId).toBeUndefined();
    expect(appHealth(absent[0], undefined, now)).toMatchObject({ status: "warning", label: "No container" });
    const [one] = buildNeeds(catalog([absent[2]]), { now, role: "owner" });
    expect(one).toMatchObject({ title: "Dockge has lost its container", appId: "dockge" });
  });

  it("says what removed them and points at Repair, which puts each back in one click, once its scan has them (M35)", () => {
    const absent = ["Plex", "Protec"].map((name) => app({ id: name.toLowerCase(), name, running: false, status: "absent" }));
    const recreate = { operationId: "app.reinstall", parameters: { id: "plex", start: false }, label: "Recreate (stays stopped)", preview: "", risk: "medium" as const };
    const findings = absent.map((entry) => ({ id: `app-missing:${entry.id}`, severity: "warning" as const, title: `${entry.name} was removed by the nightly clean-up; your data is intact`, detail: "", evidence: [], fix: recreate, fixes: [recreate], manual: null }));
    const needs = buildNeeds(facts({ catalog: { apps: absent, total: 160, liveKnown: true }, repairs: { findings, unavailableChecks: [] } }), { now, role: "owner" });
    // Still one line on Home, now opening Repair; not two more of its own.
    expect(ids(needs)).toEqual(["apps-missing"]);
    expect(needs[0]).toMatchObject({ view: "repairs", title: "Plex and Protec were removed by the nightly clean-up", detail: expect.stringContaining("Your data is intact. Repair puts each back in one click") });
  });
});

describe("Repair's fixes on Home and Ops (M35)", () => {
  const now2 = { operationId: "app.backup.many", parameters: { ids: ["audhdmap", "protec"] }, label: "Back up now", preview: "Backs up both.", risk: "medium" as const };
  const nightly = { kind: "schedule" as const, operationId: "app.backup", label: "Back up nightly", preview: "Nightly.", risk: "medium" as const, schedules: [{ parameters: { id: "protec" }, frequency: "daily" as const, hour: 2, minute: 0 }] };
  const due = { id: "backups-due", severity: "warning" as const, title: "AuDHDMAP and Protec have not been backed up recently", detail: "", evidence: ["AuDHDMAP: newest backup 23 days old, scheduled"], fix: now2, fixes: [now2, nightly], manual: null };

  it("offers every fix a finding has, the finding's own, with its tier, and says it instead of Home's own backup line", () => {
    const needs = buildNeeds(facts({
      repairs: { findings: [due], unavailableChecks: [] },
      protection: [{ id: "protec", name: "Protec", protectable: true, backups: 0, newestAt: null }],
    }), { now, role: "owner" });
    expect(ids(needs)).toEqual(["repair:backups-due"]);
    const [need] = needs;
    expect(need.finding).toBe(due);
    expect(need.action).toMatchObject({ kind: "operation", operationId: "app.backup.many", label: "Back up now", risk: "medium", fix: now2 });
    expect(need.actions?.map((action) => [action.kind, action.label, action.risk])).toEqual([["operation", "Back up now", "medium"], ["schedule", "Back up nightly", "medium"]]);
    expect(groupByTier(needs).medium).toHaveLength(1);
  });

  it("says a fix's last failure on its finding, with Try again, rather than as a failure of its own", () => {
    const remount = { operationId: "storage.remount", parameters: { name: "media" }, label: "Reconnect the drive", preview: "", risk: "medium" as const };
    const finding = { id: "read-only-remount:media", severity: "critical" as const, title: "/mnt/media has gone read-only", detail: "", evidence: ["mounted from /dev/sda1 with ro"], fix: remount, fixes: [remount], manual: null,
      lastAttempt: { jobId: "r4", state: "failed", error: "target is busy", at: hoursAgo(1), title: "Reconnect a drive", operationId: "storage.remount", label: "Reconnect the drive" } };
    const refused = job({ id: "r4", type: "op:storage.remount", title: "Reconnect a drive", state: "failed", error: "target is busy", parameters: { name: "media" } });
    const needs = buildNeeds(facts({ repairs: { findings: [finding], unavailableChecks: [], jobs: { attached: ["r4"], resolved: [], dismissed: [] } }, jobs: [refused] }), { now, role: "owner" });
    expect(ids(needs)).toEqual(["repair:read-only-remount:media"]);
    expect(needs[0]).toMatchObject({ detail: "Last try failed: target is busy", action: { label: "Try again", operationId: "storage.remount" } });
    // A last try that may still be running is offered nothing that would start beside it (sweep 4).
    const running = { ...finding, lastAttempt: { ...finding.lastAttempt, timeout: { scope: "step" as const, budgetMs: 1, elapsedMs: 1, phase: "running" as const, step: "Root task storage.remount", lastOutput: null, moreTimeMs: null, stillRunning: true } } };
    const [left] = buildNeeds(facts({ repairs: { findings: [running], unavailableChecks: [], jobs: { attached: ["r4"], resolved: [], dismissed: [] } }, jobs: [refused] }), { now, role: "owner" });
    expect(left.action).toBeNull();
    // Only letting that try go, which opens the fix again (sweep 5); its title opens the job.
    expect(left).toMatchObject({ jobId: "r4", actions: [{ kind: "dismiss", label: "Dismiss this try" }] });
    expect(buildNeeds(facts({ repairs: { findings: [running], unavailableChecks: [] } }), { now, role: "viewer" })[0].actions).toBeUndefined();
  });

  it("offers a finding's fix again once its try can no longer be running: 12 hours on, or let go (sweep 5)", () => {
    // One timeout hid the drive's Reconnect for weeks.
    const remount = { operationId: "storage.remount", parameters: { name: "media" }, label: "Reconnect the drive", preview: "", risk: "medium" as const };
    const timeout = { scope: "step" as const, budgetMs: 540_000, elapsedMs: 600_000, phase: "running" as const, step: "Root task storage.remount", lastOutput: null, moreTimeMs: null, stillRunning: true };
    const tried = (at: string, extra: Record<string, unknown> = {}) => ({ id: "stale-mount:media", severity: "critical" as const, title: "/mnt/media is mounted from a drive that is gone", detail: "", evidence: [], fix: remount, fixes: [remount], manual: null,
      lastAttempt: { jobId: "r4", state: "failed", error: "Reconnect a drive stopped waiting: Root task storage.remount did not finish within 9 minutes.", at, title: "Reconnect a drive", operationId: "storage.remount", label: "Reconnect the drive", timeout: { ...timeout, ...extra } } });
    const actionOf = (finding: ReturnType<typeof tried>) => buildNeeds(facts({ repairs: { findings: [finding], unavailableChecks: [] } }), { now, role: "owner" })[0].action;
    expect(actionOf(tried(hoursAgo(30 * 24)))).toMatchObject({ label: "Try again", operationId: "storage.remount" });
    expect(actionOf(tried(hoursAgo(13)))).toMatchObject({ label: "Try again", operationId: "storage.remount" });
    expect(actionOf(tried(hoursAgo(11)))).toBeNull();
    expect(actionOf(tried(hoursAgo(1), { settled: true }))).toMatchObject({ label: "Try again" });
    // A failed job of its own the same: run again once it can no longer be running.
    const failed = job({ id: "x1", type: "op:storage.check", title: "Check a drive", state: "failed", error: "Check a drive stopped waiting.", parameters: { name: "media" }, createdAt: hoursAgo(40), updatedAt: hoursAgo(39), timeout: { ...timeout, step: "Root task storage.check" } });
    expect(buildNeeds(facts({ jobs: [failed] }), { now, role: "owner" })[0].action).toMatchObject({ label: "Try again", operationId: "storage.check" });
  });

  it("offers the fix's own place, not Try again, when its last failure names one, and keeps what the error says to do", () => {
    const check = { operationId: "storage.check", parameters: { name: "media" }, label: "Check the drive", preview: "", risk: "medium" as const };
    const finding = { id: "unclean:media", severity: "warning" as const, title: "/mnt/media was not unmounted cleanly", detail: "", evidence: [], fix: check, fixes: [check], manual: null,
      lastAttempt: { jobId: "c1", state: "failed", error: "fsck.exfat is not installed, so nothing was stopped or unmounted. Install the drive check tools from Repair first.", at: hoursAgo(1), title: "Check a drive", operationId: "storage.check", label: "Check the drive" } };
    const [need] = buildNeeds(facts({ repairs: { findings: [finding], unavailableChecks: [] } }), { now, role: "owner" });
    expect(need.actions?.map((action) => [action.kind, action.label])).toEqual([["open", "Open Repair"], ["operation", "Check the drive"]]);
    // It still runs something, so Ops puts it in by the fix's tier, not with what is only looked at.
    expect(groupByTier([need]).medium).toHaveLength(1);
    // A drive that was unplugged: Try again is right once it is back, and the row says to plug it in.
    const remount = { operationId: "storage.remount", parameters: { name: "media" }, label: "Reconnect the drive", preview: "", risk: "medium" as const };
    const unplugged = { ...finding, id: "stale-mount:media", fix: remount, fixes: [remount], lastAttempt: { ...finding.lastAttempt, error: "The drive for /mnt/media (UUID=77aa-media-0000-0000-0000-000000000000) is not connected to this server right now, so nothing was stopped or unmounted. Check that it is plugged in and powered on, then try again." } };
    const [back] = buildNeeds(facts({ repairs: { findings: [unplugged], unavailableChecks: [] } }), { now, role: "owner" });
    expect(back.action).toMatchObject({ label: "Try again", operationId: "storage.remount" });
    expect(back.detail).toMatch(/Check that it is plugged in and powered on, then try again\.$/);
  });

  it("does not offer Try again on a failed job whose error names another fix, only the way there and Dismiss", () => {
    const refused = job({ id: "x1", type: "op:app.start", title: "Start Uptime Kuma", state: "failed", error: "Port 3001 is already in use by tailscaled. Move Uptime Kuma to a free port in its Settings, or stop what holds it.", parameters: { id: "uptime-kuma" } });
    const [need] = buildNeeds(facts({ jobs: [refused] }), { now, role: "owner" });
    expect(need.actions?.map((action) => [action.kind, action.label])).toEqual([["open", "Open Repair"], ["dismiss", "Dismiss"]]);
    expect(groupByTier([need]).look).toHaveLength(1);
    expect(buildNeeds(facts({ jobs: [refused] }), { now, role: "viewer" })[0].actions).toBeUndefined();
  });

  it.each([
    ["op:app.backup.restore", "Restore application data from a backup", { id: "immich", backup: "20260901T030000Z.tar.gz" },
      "Immich was not restored; nothing was changed. In this backup .env.tmp is a link, or not a plain file, where BoxPilot writes Immich's own files as root, which a backup BoxPilot made never holds: restored, the next change to Immich would have written through it to somewhere else on this server."],
    ["op:host.snapshot.restore", "Restore from a machine snapshot", { name: "boxpilot-machine-20260901-030000.tar.zst" },
      "The snapshot holds srv/data/link, links or special files, which a snapshot BoxPilot made never does. Nothing was changed."],
    ["op:housekeeping.unreadable-snapshot.remove", "Remove an unreadable machine snapshot", { name: "boxpilot-machine-20260901-030000.tar.zst" },
      "boxpilot-machine-20260901-030000.tar.zst can be read now, so it was not removed."],
    ["op:housekeeping.unreadable-snapshot.remove", "Remove an unreadable machine snapshot", { name: "boxpilot-machine-20260901-030000.tar.zst" },
      "boxpilot-machine-20260901-030000.tar.zst is no longer there"],
    ["op:app.backup.restore", "Restore application data from a backup", { id: "immich", backup: "20260901T030000Z.tar.gz" },
      "Backup 20260901T030000Z.tar.gz failed its checksum; it may be damaged. Nothing was changed."],
  ])("offers only Dismiss on %s refused for what its file holds or whether it is there (sweep 5)", (type, title, parameters, error) => {
    // Try again on the high-risk restore asked for the password, then refused the same way.
    const refused = job({ id: "x1", type, title, state: "failed", error, parameters });
    const [need] = buildNeeds(facts({ jobs: [refused] }), { now, role: "owner" });
    expect(need).toMatchObject({ id: "job:x1", action: null });
    expect(need.actions?.map((action) => [action.kind, action.label])).toEqual([["dismiss", "Dismiss"]]);
  });

  it("lets a failed job go once its finding is gone, it was dismissed, or the same thing later worked", () => {
    const failed = job({ id: "x1", type: "op:storage.remount", title: "Reconnect a drive", state: "failed", error: "target is busy", parameters: { name: "media" }, createdAt: hoursAgo(3), updatedAt: hoursAgo(3) });
    const withJobs = (jobs: Job[], settled: { resolved?: string[] } = {}) => ids(buildNeeds(facts({ jobs, repairs: { findings: [], unavailableChecks: [], jobs: { attached: [], resolved: settled.resolved ?? [], dismissed: [] } } }), { now, role: "owner" }));
    expect(withJobs([failed])).toEqual(["job:x1"]);
    expect(withJobs([failed], { resolved: ["x1"] })).toEqual([]);
    // Dismissed with M36's mark on the job, the one Home's Dismiss sets too.
    expect(withJobs([{ ...failed, steps: [{ name: "dismissed", state: "completed", detail: "Dismissed by owner.", createdAt: hoursAgo(2) }] }])).toEqual([]);
    const later = job({ id: "x2", type: "op:storage.remount", title: "Reconnect a drive", state: "completed", parameters: { name: "media" }, createdAt: hoursAgo(1) });
    expect(withJobs([later, failed])).toEqual([]);
    // Another drive's reconnect working says nothing about this one.
    expect(withJobs([{ ...later, parameters: { name: "backup" } }, failed])).toEqual(["job:x1"]);
    // Reconnect a drive given a share reconnects it as the share: either one working settles the other.
    const share = { ...failed, parameters: { name: "share-boxpilot-backup" } };
    expect(withJobs([job({ id: "x3", type: "op:share.reconnect", state: "completed", parameters: { name: "boxpilot-backup" }, createdAt: hoursAgo(1) }), share])).toEqual([]);
    expect(withJobs([job({ id: "x3", type: "op:share.reconnect", state: "completed", parameters: { name: "nas-public" }, createdAt: hoursAgo(1) }), share])).toEqual(["job:x1"]);
  });

  it("offers Try again and Dismiss on a failed job, more time for one that ran out of it, and neither to a viewer", () => {
    const failed = job({ id: "x1", type: "op:app.update", title: "Update Immich", state: "failed", error: "pull failed", parameters: { id: "immich" } });
    const [need] = buildNeeds(facts({ jobs: [failed] }), { now, role: "owner" });
    expect(need).toMatchObject({ id: "job:x1", jobId: "x1", action: { operationId: "app.update", label: "Try again", parameters: { id: "immich" } } });
    expect(need.actions?.map((action) => action.kind ?? "operation")).toEqual(["operation", "dismiss"]);
    const timedOut = { ...failed, timeout: { scope: "operation" as const, budgetMs: 1, elapsedMs: 1, phase: "running" as const, step: null, lastOutput: null, moreTimeMs: 2 } };
    const [slow] = buildNeeds(facts({ jobs: [timedOut] }), { now, role: "owner" });
    expect(slow.action).toMatchObject({ label: "Try again with more time", moreTimeFor: "x1" });
    // A job staged with a password cannot be run again from here: the password is gone.
    const secret = { ...failed, type: "op:samba.user.set", parameters: { username: "sam", password: "[secret]" } };
    expect(buildNeeds(facts({ jobs: [secret] }), { now, role: "owner" })[0].action).toBeNull();
    const [viewed] = buildNeeds(facts({ jobs: [failed] }), { now, role: "viewer" });
    expect(viewed.action).toBeNull();
    expect(viewed.actions).toBeUndefined();
  });

  it("offers no run again of a job that may still be running on the server, only Dismiss (sweep 4)", () => {
    // The server refused it more time; "Try again" then staged it afresh, and a second check of the
    // drive started beside the first, still running. The row itself opens the job in Activity.
    const check = job({ id: "x1", type: "op:storage.check", title: "Check a drive", state: "failed", error: "Check a drive stopped waiting: Root task storage.check did not finish within 33 minutes. It may still be running on the server; Activity shows how far it got.", parameters: { name: "media" } });
    const stepLeft = { ...check, timeout: { scope: "step" as const, budgetMs: 1, elapsedMs: 1, phase: "running" as const, step: "Root task storage.check", lastOutput: null, moreTimeMs: null, stillRunning: true } };
    const wholeLeft = { ...check, timeout: { scope: "operation" as const, budgetMs: 1, elapsedMs: 1, phase: "running" as const, step: null, lastOutput: null, moreTimeMs: null } };
    for (const failed of [stepLeft, wholeLeft]) {
      const [need] = buildNeeds(facts({ jobs: [failed] }), { now, role: "owner" });
      expect(need).toMatchObject({ id: "job:x1", jobId: "x1", action: null });
      expect(need.actions?.map((action) => [action.kind ?? "operation", action.operationId])).toEqual([["dismiss", ""]]);
    }
    // One that only waited in the queue never started: running it again is safe.
    const queued = { ...check, timeout: { ...wholeLeft.timeout, phase: "queued" as const } };
    expect(buildNeeds(facts({ jobs: [queued] }), { now, role: "owner" })[0].action).toMatchObject({ operationId: "storage.check", label: "Try again" });
  });
});

// 2026-09-29: the power went at 18:41 UTC and the server stayed off until 22:18, with Pi-hole on it.
describe("a power cut, said once (2026-09-29)", () => {
  const cut: OutageFact = { id: "7a0b2f1c3d4e5f60718293a4b5c6d7e8", stoppedAt: "2026-09-29T18:41:02.000Z", backAt: "2026-09-29T22:18:00.000Z", offForMs: 13_018_000, cause: "power", dnsApps: ["Pi-hole"], ups: false, acknowledged: null };
  const host = inventoryFactsFrom({ host: { hostname: "homebox", uptimeSeconds: 1_200 }, compute: {}, storage: {} });
  const watched = { targetConfigured: true, notices: [], alerts: [{ family: "power.lost", title: "homebox lost power (or froze) at 6:41 PM and was off for 3 h 37 min.", since: "2026-09-29T22:19:00.000Z", announced: true }] };

  it("says what happened, what went down with it, and what would help, with Got it for whoever may", () => {
    const needs = buildNeeds(facts({ outages: [cut], inventory: host, watch: watched }), { now: Date.parse("2026-09-29T22:40:00Z"), role: "owner" });
    // The ledger's copy of it is not said twice.
    expect(ids(needs)).toEqual([`outage:${cut.id}`]);
    const [need] = needs;
    expect(need).toMatchObject({ kind: "alert", severity: "warning", view: "system", action: null });
    expect(need.title).toMatch(/^homebox lost power \(or froze\) at .+ and was off for 3 h 37 min\.$/);
    // The one thing only a person at the machine can do stays in words; the rest is a button each.
    expect(need.detail).toBe("Pi-hole was down with it, so devices using it had no DNS. To have it start by itself when power returns, set “Restore on AC power loss” to Power On in its BIOS.");
    const opens = [
      { kind: "open", open: { view: "system", tab: "power" }, operationId: "", label: "Power settings", title: "Power settings", parameters: {}, preview: "", risk: "low" },
      { kind: "open", open: { view: "network", tab: "dns" }, operationId: "", label: "Second DNS steps", title: "Second DNS steps", parameters: {}, preview: "", risk: "low" },
    ];
    expect(need.actions).toEqual([{ kind: "acknowledge", operationId: "", label: "Got it", title: `Got it: ${need.title}`, parameters: { id: cut.id }, preview: "", risk: "low" }, ...opens]);
    // No DNS app went down with it: nothing to say about the router. Overheated: the power settings would not have helped.
    expect(buildNeeds(facts({ outages: [{ ...cut, dnsApps: [] }], inventory: host }), { now, role: "owner" })[0].actions?.map((action) => action.label)).toEqual(["Got it", "Power settings"]);
    expect(buildNeeds(facts({ outages: [{ ...cut, dnsApps: [], cause: "overheated" }], inventory: host }), { now, role: "owner" })[0].actions?.map((action) => action.label)).toEqual(["Got it"]);
    // Not a fix: Ops lists it with what is only looked at.
    expect(groupByTier(needs).look).toEqual(needs);
    const [viewed] = buildNeeds(facts({ outages: [cut], inventory: host }), { now, role: "viewer" });
    // A viewer cannot say Got it, and can still open the two pages.
    expect(viewed.actions).toEqual(opens);
    // First among the warnings: it explains what else came back broken.
    const unheard = { ...watched, targetConfigured: false, alerts: [{ ...watched.alerts[0], announced: false }, { family: "flow.failed", title: "Automation stopped: Update night", since: null, announced: false }] };
    expect(ids(buildNeeds(facts({ outages: [cut], inventory: host, watch: unheard }), { now, role: "owner" }))).toEqual([`outage:${cut.id}`, "unannounced", "alert:flow.failed:1"]);
  });

  it("is gone once someone said Got it, and the ledger's words stand in when the record cannot be read", () => {
    expect(buildNeeds(facts({ outages: [{ ...cut, acknowledged: { at: "2026-09-29T23:00:00.000Z", by: null } }] }), { now, role: "owner" })).toEqual([]);
    const fallback = buildNeeds(facts({ watch: watched }), { now, role: "owner" });
    expect(fallback.map((need) => [need.id, need.title, need.view])).toEqual([["alert:power.lost:0", "homebox lost power (or froze) at 6:41 PM and was off for 3 h 37 min.", "system"]]);
  });

  it("puts it in the owner's time, and says the day when it was not today", () => {
    const clock = { now: Date.parse("2026-09-29T22:40:00Z"), locale: "en-US", timeZone: "America/Chicago" };
    expect(outageTitle(cut, "homebox", clock)).toBe("homebox lost power (or froze) at 1:41 PM and was off for 3 h 37 min.");
    expect(outageTitle(cut, "homebox", { ...clock, now: Date.parse("2026-09-30T20:00:00Z") })).toBe("homebox lost power (or froze) at 1:41 PM on Tue 29 Sep and was off for 3 h 37 min.");
    expect(outageDetail({ ...cut, dnsApps: [], ups: true })).toBe("The UPS did not shut it down cleanly. To have it start by itself when power returns, set “Restore on AC power loss” to Power On in its BIOS.");
    expect(outageDetail({ ...cut, cause: "overheated" })).toBe("Pi-hole was down with it, so devices using it had no DNS. Check that its fans turn and its vents are free of dust.");
  });

  it("reads the server's list, and refuses one without it", () => {
    expect(outagesFrom({ outages: [{ ...cut, acknowledged: { at: "2026-09-29T23:00:00.000Z", by: null } }, { id: 7 } as never] })).toEqual([{ ...cut, acknowledged: { at: "2026-09-29T23:00:00.000Z", by: null } }]);
    expect(() => outagesFrom({} as never)).toThrow();
  });
});

describe("the verdict", () => {
  it("never calls a server healthy that it could not read", () => {
    expect(verdictFor([], { hostname: "homebox", checking: false, unread: ["Repair's problem scan"] })).toEqual({ status: "unknown", label: "Not fully checked", sentence: "Nothing wrong found, but BoxPilot could not read Repair's problem scan." });
    expect(verdictFor([], { hostname: "homebox", checking: true, unread: [] }).status).toBe("unknown");
    expect(verdictFor([], { hostname: "homebox", checking: false, unread: [] })).toEqual({ status: "good", label: "Healthy", sentence: "homebox is healthy. Nothing needs you." });
  });

  it("names the problems first, and does not wait for slow sources to say them", () => {
    const danger: Need = { id: "x", kind: "alert", severity: "danger", title: "x", detail: null, view: "home", action: null };
    const warning: Need = { ...danger, id: "y", severity: "warning" };
    const neutral: Need = { ...danger, id: "z", severity: "neutral" };
    expect(verdictFor([danger, warning], { hostname: "homebox", checking: true, unread: [] })).toMatchObject({ status: "danger", sentence: "homebox needs you: 1 problem and 1 thing to look at." });
    expect(verdictFor([warning, warning], { hostname: "homebox", checking: false, unread: [] })).toMatchObject({ status: "warning", sentence: "homebox is running. 2 things need a look." });
    expect(verdictFor([neutral], { hostname: "homebox", checking: false, unread: [] }).sentence).toBe("homebox is healthy. One small thing can wait.");
  });

  it("counts what can wait in the same sentence, so the headline adds up to the list", () => {
    // The owner saw "2 to look at" over a "What needs you" of 4: two could wait, and nothing said so.
    const danger: Need = { id: "x", kind: "alert", severity: "danger", title: "x", detail: null, view: "home", action: null };
    const warning: Need = { ...danger, id: "y", severity: "warning" };
    const neutral: Need = { ...danger, id: "z", severity: "neutral" };
    const needs = [warning, warning, neutral, neutral];
    const verdict = verdictFor(needs, { hostname: "homebox", checking: false, unread: [] });
    expect(verdict).toMatchObject({ label: "2 to look at", sentence: "homebox is running. 2 things need a look. 2 more can wait." });
    expect(needsLabel(needs, verdict)).toBe("2 to look at");
    expect(verdictFor([danger, neutral], { hostname: "homebox", checking: false, unread: [] }).sentence).toBe("homebox needs you: 1 problem. One more thing can wait.");
    expect(needsLabel([neutral, neutral], verdictFor([neutral, neutral], { hostname: "homebox", checking: false, unread: [] }))).toBe("2 can wait");
  });
});

describe("an app's tile", () => {
  it("says the worst thing about it, and never green for a stopped app", () => {
    expect(appHealth(app({ running: false, status: "exited" }), undefined, now)).toMatchObject({ status: "danger", detail: "Not running" });
    expect(appHealth(app({ running: false, paused: true, status: "paused" }), undefined, now).status).toBe("neutral");
    expect(appHealth(app({ troubledSidecar: { id: "database", status: "restarting" } }), undefined, now)).toMatchObject({ status: "warning", detail: "database restarting" });
    expect(appHealth(app(), { id: "jellyfin", name: "Jellyfin", protectable: true, backups: 0, newestAt: null }, now)).toMatchObject({ status: "warning", detail: "Never backed up" });
    expect(appHealth(app(), { id: "jellyfin", name: "Jellyfin", protectable: true, backups: 2, newestAt: hoursAgo(24 * 63) }, now)).toMatchObject({ status: "warning", detail: "Backup 63d old" });
    expect(appHealth(app({ updateAvailable: true }), undefined, now)).toMatchObject({ status: "good", detail: "Update ready" });
    expect(appHealth(app(), undefined, now)).toMatchObject({ status: "good", label: "Healthy", detail: "On your network" });
  });

  it("says who can reach it", () => {
    expect(reachOf({ port: 8096, exposure: "lan", served: true })).toBe("On your tailnet");
    expect(reachOf({ port: 11434, exposure: "loopback", served: false })).toBe("This server only");
    expect(reachOf({ port: null, exposure: null, served: false })).toBe("No web page");
  });
});

describe("reading the answers", () => {
  it("takes installed apps from the catalog, frozen ones as paused, and a looping helper as trouble", () => {
    const facts = appFactsFrom({ host: { lanAddress: "192.0.2.10" }, liveError: null, applications: [
      { manifest: { id: "jellyfin", name: "Jellyfin", icon: "🎬", category: "Media" }, live: { installed: true, container: { running: true, status: "running", health: "healthy" }, urls: [{ host: 8096, exposure: "lan" }] } },
      { manifest: { id: "open-webui", name: "Open WebUI", icon: "", category: "AI" }, live: { installed: true, container: { running: true, status: "paused", health: "none" }, urls: [] } },
      { manifest: { id: "immich", name: "Immich", category: "Photos" }, live: { installed: true, container: { running: true, status: "running" }, sidecars: [{ id: "database", running: true, status: "restarting" }], urls: [] } },
      { manifest: { id: "mealie", name: "Mealie" }, live: null },
    ] }, [{ dnsName: "homebox.example.ts.net", port: 8096 }]);
    expect(facts.apps.map((entry) => entry.id)).toEqual(["immich", "jellyfin", "open-webui"]);
    expect(facts.total).toBe(4);
    expect(facts.liveKnown).toBe(true);
    const [immich, jellyfin, webui] = facts.apps;
    expect(jellyfin).toMatchObject({ served: true, url: "https://homebox.example.ts.net:8096", icon: "🎬" });
    expect(webui).toMatchObject({ running: false, paused: true, icon: null });
    expect(immich.troubledSidecar).toEqual({ id: "database", status: "restarting" });
    expect(() => appFactsFrom({ status: "ok" } as never, [])).toThrow();
  });

  it("refuses an inventory it does not recognise rather than reading it as empty", () => {
    expect(() => inventoryFactsFrom({} as never)).toThrow();
    const inventory = inventoryFactsFrom({ host: { hostname: "homebox", uptimeSeconds: 90_000 }, compute: { cpuCount: 8, loadPercent: 11, memoryUsedPercent: 34 }, storage: { root: { totalBytes: 100, usedBytes: 20, usedPercent: 20 }, filesystems: { mounts: [{ target: "/", usedPercent: 20, capacityState: "healthy" }, { usedPercent: 1 }] } } });
    expect(inventory).toMatchObject({ hostname: "homebox", cpuCount: 8, root: { percent: 20 } });
    expect(inventory.mounts.map((mount) => mount.target)).toEqual(["/"]);
  });
});

describe("the words", () => {
  it("says how long ago, and how long", () => {
    expect(relativeTime(hoursAgo(0.001), now)).toBe("just now");
    expect(relativeTime(hoursAgo(0.5), now)).toBe("30 minutes ago");
    expect(relativeTime(hoursAgo(30), now)).toBe("30 hours ago");
    expect(relativeTime(hoursAgo(24 * 3), now)).toBe("3 days ago");
    expect(relativeTime(hoursAgo(-4), now)).toBe("in 4 hours");
    expect(relativeTime("not a time", now)).toBeNull();
    expect(shortAge(hoursAgo(3), now)).toBe("3h");
    expect(shortAge(hoursAgo(24 * 5), now)).toBe("5d");
    expect(elapsed(41_000)).toBe("41s");
    expect(elapsed(192_000)).toBe("3m 12s");
    expect(size(11 * 1024 ** 3)).toBe("11.0 GB");
    expect(size(412 * 1024 ** 2)).toBe("412 MB");
    expect(size(null)).toBe("—");
  });

  it("greets by the hour", () => {
    expect(greeting(new Date(2026, 8, 28, 9).getTime())).toBe("Good morning");
    expect(greeting(new Date(2026, 8, 28, 14).getTime())).toBe("Good afternoon");
    expect(greeting(new Date(2026, 8, 28, 22).getTime())).toBe("Good evening");
  });
});

describe("database copies from before the secret scrub (M36)", () => {
  const need = (databaseCopies: { heldSecrets: number; removable: number; total: number }, role = "owner") => buildNeeds({ ...none, databaseCopies }, { now, role }).find((entry) => entry.id === "database-copies");

  it("says so when removal can take any, and opens System's Housekeeping, where they are removed", () => {
    expect(need({ heldSecrets: 0, removable: 0, total: 3 })).toBeUndefined();
    expect(need({ heldSecrets: 1, removable: 1, total: 3 })).toMatchObject({ severity: "warning", title: "A database copy from before the secret scrub is still on disk", view: "system", action: { kind: "open", open: { view: "system", tab: "housekeeping" }, label: "Review copies" } });
    expect(need({ heldSecrets: 3, removable: 2, total: 4 })?.title).toBe("2 database copies from before the secret scrub are still on disk");
  });

  it("stays quiet about copies the rule always keeps, and for anyone who cannot remove them", () => {
    // The newest copy predates the scrub: removal never takes it, so Home would never clear.
    expect(need({ heldSecrets: 1, removable: 0, total: 1 })).toBeUndefined();
    expect(need({ heldSecrets: 2, removable: 2, total: 2 }, "operator")).toBeUndefined();
  });
});

describe("one row for one problem (M88)", () => {
  // The audit's probe: a restart pending, one failed unit, Vaultwarden unhealthy. Six rows came back.
  const probe = (overrides: Partial<FactValues> = {}) => facts({
    catalog: { apps: [app({ id: "vaultwarden", name: "Vaultwarden", health: "unhealthy" })], total: 160, liveKnown: true },
    updates: { count: 0, security: 0, rebootRequired: true },
    services: { failed: 1 },
    watch: { targetConfigured: true, notices: [], alerts: [
      { family: "system.reboot", title: "A restart is required", since: hoursAgo(3), announced: true },
      { family: "system.services", title: "1 system service failed", since: hoursAgo(3), announced: true },
      // BoxPilot names an app's container bp-<id> (server/catalog/compose.mjs), as the watcher's alerts do.
      { family: "docker.unhealthy", title: "Container bp-vaultwarden is unhealthy", since: hoursAgo(3), announced: true },
    ] },
    ...overrides,
  });

  it("says each condition once, from the live fact with its button, when that fact was read", () => {
    const needs = buildNeeds(probe(), { now, role: "owner" });
    expect(needs.map((need) => [need.id, need.severity])).toEqual([["services", "danger"], ["app-unwell:vaultwarden", "warning"], ["reboot", "warning"]]);
  });

  it("keeps the alert when the fact behind it could not be read, or is about a container BoxPilot did not install", () => {
    const unread = buildNeeds(probe({ updates: null, services: null, catalog: null }), { now, role: "owner" });
    expect(ids(unread)).toEqual(["alert:system.reboot:0", "alert:system.services:1", "alert:docker.unhealthy:2"]);
    const stranger = buildNeeds(probe({ watch: { targetConfigured: true, notices: [], alerts: [{ family: "docker.restarting", title: "Container watchtower keeps restarting", since: hoursAgo(1), announced: true }] } }), { now, role: "owner" });
    expect(ids(stranger)).toContain("alert:docker.restarting:0");
  });

  // M88 review: the rule matched `vaultwarden` and `vaultwarden-…`, which BoxPilot never names a
  // container, so it never fired in production, and it hid an owner's own `immich-old`.
  it("matches BoxPilot's bp- names, and only when the app's own row raises the same problem", () => {
    const alert = (title: string, family = "docker.unhealthy") => ({ watch: { targetConfigured: true, notices: [], alerts: [{ family, title, since: hoursAgo(1), announced: true }] } });
    const withApp = (overrides: Partial<AppFact>, title: string, family?: string) =>
      ids(buildNeeds(facts({ catalog: { apps: [app({ id: "immich", name: "Immich", ...overrides })], total: 160, liveKnown: true }, ...alert(title, family) }), { now, role: "owner" }));

    // The owner's own container that merely starts with an app's id keeps its alert.
    expect(withApp({ health: "unhealthy" }, "Container immich-old is unhealthy")).toEqual(["alert:docker.unhealthy:0", "app-unwell:immich"]);
    // The app's container, failing its check: the row says it.
    expect(withApp({ health: "unhealthy" }, "Container bp-immich is unhealthy")).toEqual(["app-unwell:immich"]);
    // The app's container restarting while the app is down: the row says it is not running.
    expect(withApp({ running: false, status: "restarting" }, "Container bp-immich keeps restarting", "docker.restarting")).toEqual(["app-down:immich"]);
    // Healthy by the catalog's read, so the row says nothing and the alert is all there is.
    expect(withApp({}, "Container bp-immich is unhealthy")).toEqual(["alert:docker.unhealthy:0"]);
    // A helper the row names as restarting is the row's.
    expect(withApp({ troubledSidecar: { id: "redis", status: "restarting" } }, "Container bp-immich-redis keeps restarting", "docker.restarting")).toEqual(["app-unwell:immich"]);
    // A running helper failing its own health check is not one the row sees: the alert stays.
    expect(withApp({}, "Container bp-immich-db is unhealthy")).toEqual(["alert:docker.unhealthy:0"]);
    // Nor does a row about another helper cover it.
    expect(withApp({ troubledSidecar: { id: "redis", status: "down" } }, "Container bp-immich-db is unhealthy")).toEqual(["alert:docker.unhealthy:0", "app-unwell:immich"]);
  });

  it("says how long a condition has gone on, not 'since … ago'", () => {
    const at = (since: string) => buildNeeds(facts({ watch: { targetConfigured: true, notices: [], alerts: [{ family: "flow.failed", title: "Automation stopped", since, announced: true }] } }), { now, role: "owner" })[0].detail;
    expect(at(hoursAgo(3))).toBe("For 3 hours");
    expect(at(hoursAgo(0.5))).toBe("For 30 minutes");
    expect(at(hoursAgo(24 * 3))).toBe("For 3 days");
    expect(at(new Date(now - 10_000).toISOString())).toMatch(/^Since \d{1,2}[:.]\d{2}/);
  });

  it("finds a failure in the merged history the live feed has lost behind newer jobs", () => {
    const newer = Array.from({ length: 30 }, (_, index) => job({ id: `n${index}`, type: "op:app.backup", state: "completed", parameters: { id: `app${index}` }, createdAt: hoursAgo(index / 10) }));
    const lost = job({ id: "old", type: "op:apt.upgrade", title: "Install package updates", state: "failed", error: "dpkg lock", createdAt: hoursAgo(5) });
    const staged = job({ id: "s", type: "op:storage.remount", title: "Reconnect a drive", state: "awaiting_approval" });
    // Before: built from the live feed alone, the failure was not there.
    expect(buildNeeds(facts({ jobs: [staged, ...newer] }), { now, role: "owner" }).filter((need) => need.kind === "job")).toEqual([]);
    const needs = buildNeeds(facts({ jobs: [staged, ...newer] }), { now, role: "owner", history: [staged, ...newer, lost] });
    expect(needs.filter((need) => need.kind === "job").map((need) => need.id)).toEqual(["job:old"]);
    // Approvals still come from the live feed, once.
    expect(needs.filter((need) => need.kind === "approval").map((need) => need.id)).toEqual(["approval:s"]);
    // With no live feed read, the history's approvals stand in.
    expect(buildNeeds(facts({ jobs: null }), { now, role: "owner", history: [staged] }).map((need) => need.id)).toEqual(["approval:s"]);
  });
});
