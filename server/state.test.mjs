import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createStateStore } from "./state.mjs";

const directories = [];

async function testStore(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-state-"));
  directories.push(directory);
  return createStateStore({ stateDirectory: directory, ...options });
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("BoxPilot state store", () => {
  it("drops retired feature tables from an existing database", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-state-legacy-"));
    directories.push(directory);
    const databasePath = path.join(directory, "boxpilot.sqlite3");
    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      CREATE TABLE fleet_agents (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE router_checkpoints (id TEXT PRIMARY KEY);
      CREATE TABLE migration_sources (id TEXT PRIMARY KEY);
      INSERT INTO fleet_agents VALUES ('11111111-1111-4111-8111-111111111111', 'porch-pi');
    `);
    legacy.close();

    const store = createStateStore({ databasePath, stateDirectory: directory });
    const inspector = new DatabaseSync(databasePath);
    const tables = inspector.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    inspector.close();
    expect(tables).not.toContain("fleet_agents");
    expect(tables).not.toContain("router_checkpoints");
    expect(tables).not.toContain("migration_sources");
    expect(tables).toContain("jobs");
    expect(store.listAudit()).toEqual([]);
    store.close();
  });

  it("requires a fresh server-local token to bootstrap one owner", async () => {
    const store = await testStore({ tokenBytes: () => Buffer.alloc(32, 7) });
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });

    expect(owner.username).toBe("operator");
    expect(store.ownerCount()).toBe(1);
    expect(() => store.consumeBootstrapToken(bootstrap.token, { username: "again", passwordHash: "hash" })).toThrow("already exists");
    expect(store.listAudit()).toMatchObject([{ type: "owner.bootstrapped", actorId: owner.id }]);
    store.close();
  });

  it("expires bootstrap tokens without creating an owner", async () => {
    let current = new Date("2026-08-15T12:00:00Z");
    const store = await testStore({ now: () => current });
    const bootstrap = store.createBootstrapToken({ ttlMs: 1000 });
    current = new Date("2026-08-15T12:00:02Z");

    expect(() => store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" })).toThrow("not valid or has run out");
    expect(store.ownerCount()).toBe(0);
    store.close();
  });

  it("stores only a digest of session tokens and enforces expiry", async () => {
    let current = new Date("2026-08-15T12:00:00Z");
    const store = await testStore({ now: () => current });
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const session = store.createSession(owner.id, { ttlMs: 1000 });

    expect(store.getSession(session.token)?.owner.username).toBe("operator");
    current = new Date("2026-08-15T12:00:02Z");
    expect(store.getSession(session.token)).toBeNull();
    expect(store.deleteExpiredSessions()).toBe(1);
    store.close();
  });

  // M36: after an update restarted BoxPilot the owner was back at the sign-in page. A restart is a
  // new process over the same file; the session, its CSRF token and its elevation must all be there.
  it("keeps a session across a restart of the service", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-state-restart-"));
    directories.push(directory);
    const current = new Date("2026-09-29T08:00:00Z");
    const before = createStateStore({ stateDirectory: directory, now: () => current });
    const owner = before.consumeBootstrapToken(before.createBootstrapToken().token, { username: "alex", passwordHash: "hash" });
    const session = before.createSession(owner.id);
    const elevatedUntil = before.elevateSession(before.getSession(session.token).tokenHash, new Date("2026-09-29T08:10:00Z"));
    before.close();

    const after = createStateStore({ stateDirectory: directory, now: () => new Date("2026-09-29T08:05:00Z") });
    expect(after.getSession(session.token)).toMatchObject({ owner: { id: owner.id, username: "alex" }, csrfToken: session.csrfToken, expiresAt: session.expiresAt, elevatedUntil });
    after.close();
  });

  it("persists job plans, approvals, steps, and terminal results", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const job = store.createJob({
      type: "helper.canary.verify",
      title: "Verify helper",
      createdBy: owner.id,
      recovery: { reason: "No mutation" },
    });

    expect(job.state).toBe("awaiting_approval");
    expect(job.steps).toHaveLength(2);
    store.addApproval(job.id, owner.id);
    store.transitionJob(job.id, "awaiting_approval", "applying");
    store.transitionJob(job.id, "applying", "completed", { result: { verified: true } });

    expect(store.getJob(job.id)).toMatchObject({
      state: "completed",
      result: { verified: true },
      approvals: [{ ownerId: owner.id }],
    });
    store.close();
  });

  it("persists immutable expiring plan revisions", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const plan = store.createPlan({
      type: "application.deploy",
      subjectId: "uptime-kuma",
      input: { hostPort: 3001 },
      output: { blockers: [] },
      createdBy: owner.id,
    });

    expect(store.getPlan(plan.id)).toMatchObject({ revision: plan.revision, status: "draft", expired: false });
    store.close();
  });

  it("records backup integrity and isolated restore evidence", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const backup = store.recordBackup({
      id: "11111111-1111-4111-8111-111111111111",
      applicationId: "uptime-kuma",
      destination: "local-managed",
      artifactPath: "/var/lib/boxpilot-managed/backups/uptime-kuma/fixture.tar.gz",
      checksumSha256: "a".repeat(64),
      sizeBytes: 4096,
      downtimeMs: 250,
      restoreDrill: { passed: true, network: "none", publishedPorts: 0 },
      createdBy: owner.id,
    });

    expect(backup).toMatchObject({ applicationId: "uptime-kuma", sizeBytes: 4096, restoreDrill: { passed: true, network: "none", publishedPorts: 0 } });
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "backup.verified", subjectId: backup.id })]));
    store.close();
  });

  it("records independent encrypted controller protection separately from its immutable local backup", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const backupId = "11111111-1111-4111-8111-111111111111";
    store.recordBackup({
      id: backupId,
      applicationId: "boxpilot-controller",
      destination: "local-managed",
      artifactPath: `/var/lib/boxpilot-managed/backups/boxpilot-controller/${backupId}/boxpilot.sqlite3`,
      checksumSha256: "a".repeat(64),
      sizeBytes: 8192,
      downtimeMs: 0,
      restoreDrill: { passed: true, mode: "isolated-copy-open", manifestChecksumSha256: "b".repeat(64) },
      createdBy: owner.id,
    });
    const protection = store.recordControllerBackupProtection({
      id: "22222222-2222-4222-8222-222222222222",
      backupId,
      destination: "mounted-restic-controller",
      repositoryId: "c".repeat(64),
      snapshotId: "d".repeat(64),
      sizeBytes: 8192,
      encrypted: true,
      independent: true,
      repositoryVerified: true,
      protected: true,
      restoreDrill: { passed: true, mode: "exact-snapshot-isolated-copy-open", network: "none", workspaceRemoved: true },
      createdBy: owner.id,
    });

    expect(protection).toMatchObject({ backupId, encrypted: true, independent: true, repositoryVerified: true, protected: true });
    expect(store.getControllerBackupProtectionByBackup(backupId)?.snapshotId).toBe("d".repeat(64));
    expect(store.listControllerBackupProtections()).toEqual([protection]);
    expect(() => store.recordControllerBackupProtection({ ...protection, id: "33333333-3333-4333-8333-333333333333" })).toThrow();
    const retention = store.recordControllerRetention({
      id: "44444444-4444-4444-8444-444444444444",
      repositoryId: protection.repositoryId,
      beforeSnapshotSetRevision: "e".repeat(64),
      afterSnapshotSetRevision: "f".repeat(64),
      beforeCount: 4,
      afterCount: 3,
      forgotten: [{ protectionId: protection.id, backupId, snapshotId: protection.snapshotId }],
      keptSnapshotIds: ["1".repeat(64), "2".repeat(64), "3".repeat(64)],
      repositoryVerified: true,
      complete: true,
      prunePerformed: false,
      createdBy: owner.id,
    });
    expect(retention).toMatchObject({ beforeCount: 4, afterCount: 3, repositoryVerified: true, complete: true, prunePerformed: false });
    expect(store.getControllerBackupProtection(protection.id)).toMatchObject({ protected: false, retained: false, retention: { runId: retention.id } });
    expect(store.listControllerRetentionRuns()).toEqual([retention]);
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "controller.backup.protected", subjectId: protection.id })]));
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "controller.retention.applied", subjectId: retention.id })]));
    store.close();
  });

  it("records a verified local VM export without promoting it to a protected backup", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const artifact = store.recordVmExport({
      id: "11111111-1111-4111-8111-111111111111",
      domainName: "ubuntu-lab",
      domainUuid: "22222222-2222-4222-8222-222222222222",
      destination: "local-managed",
      artifactPath: "/var/lib/boxpilot-managed/vm-exports/11111111-1111-4111-8111-111111111111",
      manifestChecksumSha256: "a".repeat(64),
      sizeBytes: 8192,
      protected: false,
      encrypted: false,
      restoreDrill: { passed: false, reason: "not run" },
      createdBy: owner.id,
    });

    expect(artifact).toMatchObject({ domainName: "ubuntu-lab", protected: false, encrypted: false, restoreDrill: { passed: false } });
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "vm.export.recorded", subjectId: artifact.id })]));
    store.close();
  });

  it("records an encrypted independent VM backup as unprotected until restore evidence exists", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const exportId = "11111111-1111-4111-8111-111111111111";
    store.recordVmExport({
      id: exportId, domainName: "ubuntu-lab", domainUuid: "22222222-2222-4222-8222-222222222222", destination: "local-managed",
      artifactPath: `/var/lib/boxpilot-managed/vm-exports/${exportId}`, manifestChecksumSha256: "a".repeat(64), sizeBytes: 8192,
      protected: false, encrypted: false, restoreDrill: { passed: false }, createdBy: owner.id,
    });
    const backup = store.recordVmBackup({
      id: "33333333-3333-4333-8333-333333333333", exportId, domainName: "ubuntu-lab", domainUuid: "22222222-2222-4222-8222-222222222222",
      destination: "mounted-restic", repositoryId: "b".repeat(64), snapshotId: "c".repeat(64), sizeBytes: 8192,
      encrypted: true, independent: true, repositoryVerified: true, protected: false, restoreDrill: { passed: false, reason: "not run" }, createdBy: owner.id,
    });

    expect(backup).toMatchObject({ exportId, encrypted: true, independent: true, repositoryVerified: true, protected: false, restoreDrill: { passed: false } });
    const protectedBackup = store.recordVmRestoreDrill({
      backupId: backup.id,
      restoreDrill: { passed: true, network: "none", transient: true, guestAgentPing: true, cleanupVerified: true },
      createdBy: owner.id,
    });
    expect(protectedBackup).toMatchObject({ protected: true, restoreDrill: { passed: true, network: "none", transient: true, guestAgentPing: true, cleanupVerified: true } });
    expect(() => store.recordVmRestoreDrill({ backupId: backup.id, restoreDrill: { passed: true }, createdBy: owner.id })).toThrow("already protected");
    const recovery = store.recordVmRecovery({
      id: "55555555-5555-4555-8555-555555555555",
      backupId: backup.id,
      sourceDomainName: "ubuntu-lab",
      sourceDomainUuid: "11111111-1111-4111-8111-111111111111",
      domainName: "ubuntu-recovered",
      domainUuid: "66666666-6666-4666-8666-666666666666",
      destination: "managed-libvirt-recovery",
      sizeBytes: 4096,
      state: "stopped",
      network: "none",
      autostart: false,
      createdBy: owner.id,
    });
    expect(recovery).toMatchObject({ backupId: backup.id, domainName: "ubuntu-recovered", destination: "managed-libvirt-recovery", state: "stopped", network: "none", autostart: false });
    expect(store.listVmRecoveries()).toHaveLength(1);
    const retention = store.recordVmRetention({
      id: "77777777-7777-4777-8777-777777777777",
      repositoryId: backup.repositoryId,
      beforeSnapshotSetRevision: "d".repeat(64),
      afterSnapshotSetRevision: "e".repeat(64),
      beforeCount: 4,
      afterCount: 3,
      forgotten: [{ backupId: backup.id, snapshotId: backup.snapshotId, domainName: backup.domainName }],
      keptSnapshotIds: ["f".repeat(64)],
      repositoryVerified: true,
      prunePerformed: false,
      createdBy: owner.id,
    });
    expect(retention).toMatchObject({ beforeCount: 4, afterCount: 3, repositoryVerified: true, prunePerformed: false });
    expect(store.getVmBackup(backup.id)).toMatchObject({ retained: false, retention: { runId: retention.id } });
    expect(store.listVmRetentionRuns()).toHaveLength(1);
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "vm.backup.recorded", subjectId: backup.id })]));
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "vm.restore_drill.passed", subjectId: backup.id })]));
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "vm.recovery.created", subjectId: recovery.id })]));
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "vm.retention.applied", subjectId: retention.id })]));
    store.close();
  });

  it("adds operators and viewers, changes roles, disables accounts, and keeps one owner", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    expect(store.findOwnerById(owner.id).role).toBe("owner");
    const sam = store.createOwnerAccount({ username: "sam", passwordHash: "hash2", role: "operator", createdBy: owner.id });
    expect(store.listOwners().map((person) => [person.username, person.role])).toEqual([["operator", "owner"], ["sam", "operator"]]);
    expect(() => store.createOwnerAccount({ username: "sam", passwordHash: "x", role: "viewer", createdBy: owner.id })).toThrow("already taken");
    expect(() => store.createOwnerAccount({ username: "eve", passwordHash: "x", role: "root", createdBy: owner.id })).toThrow("Role must be");
    const session = store.createSession(sam.id);
    expect(store.getSession(session.token).owner).toMatchObject({ username: "sam", role: "operator" });
    expect(store.setOwnerRole(sam.id, "viewer", { actorId: owner.id }).role).toBe("viewer");
    expect(store.getSession(session.token)).toBeNull(); // role changes end existing sessions
    expect(() => store.setOwnerRole(owner.id, "viewer", { actorId: owner.id })).toThrow("at least one owner");
    expect(() => store.disableOwner(owner.id, { actorId: owner.id })).toThrow("at least one owner");
    const keep = store.createSession(owner.id); const other = store.createSession(owner.id);
    store.setOwnerPassword(owner.id, "hash-new", { keepSessionTokenHash: store.getSession(keep.token).tokenHash });
    expect(store.findOwnerById(owner.id).passwordHash).toBe("hash-new");
    expect(store.getSession(keep.token)).not.toBeNull();
    expect(store.getSession(other.token)).toBeNull();
    expect(store.disableOwner(sam.id, { actorId: owner.id }).role).toBe("disabled");
    expect(store.listAudit().map((event) => event.type)).toEqual(expect.arrayContaining(["people.added", "people.role-changed", "people.password-changed", "people.disabled"]));
    store.close();
  });

  it("writes a job, its first steps and its audit line together or not at all", async () => {
    // Four separate commits: a failure after the first left a job with no steps and no record of who made it.
    const store = await testStore();
    const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "operator", passwordHash: "hash" });
    const created = () => store.listAudit().filter((event) => event.type === "job.created");
    expect(() => store.createJob({ type: "op:apt.refresh", title: "Half made", createdBy: owner.id, initialSteps: [{ name: "preflight", state: "completed", detail: "checked" }, { name: "checkpoint", state: "completed", detail: null }] })).toThrow();
    expect(store.listJobs(10)).toEqual([]);
    expect(created()).toEqual([]);
    // The store is not left inside a transaction: the next job is made and committed as usual.
    const job = store.createJob({ type: "op:apt.refresh", title: "Whole", createdBy: owner.id });
    expect(store.getJob(job.id).steps.map((step) => step.name)).toEqual(["preflight", "checkpoint"]);
    expect(created()).toMatchObject([{ subjectId: job.id, actorId: owner.id }]);
    // Made inside a caller's transaction, it is part of that one: kept when it commits, gone when it does not.
    const inside = store.updateSetting("made", null, () => { const made = store.createJob({ type: "op:apt.refresh", title: "Inside", createdBy: owner.id }); return { value: made.id, result: made.id }; });
    expect(store.getJob(inside)).toMatchObject({ title: "Inside" });
    let undone = null;
    expect(() => store.updateSetting("made", null, () => { undone = store.createJob({ type: "op:apt.refresh", title: "Undone", createdBy: owner.id }).id; throw new Error("the caller changed its mind"); })).toThrow("changed its mind");
    expect(store.getJob(undone)).toBeNull();
    expect(store.listJobs(10).map((entry) => entry.title).sort()).toEqual(["Inside", "Whole"]);
    store.close();
  });

  it("fails interrupted jobs without automatically retrying them", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const job = store.createJob({ type: "helper.canary.verify", title: "Verify helper", createdBy: owner.id });
    store.transitionJob(job.id, "awaiting_approval", "applying");

    expect(store.recoverInterruptedJobs()).toHaveLength(1);
    expect(store.getJob(job.id)).toMatchObject({ state: "failed", error: expect.stringContaining("restarted") });
    store.close();
  });

  it("leaves no step of an interrupted job running", async () => {
    const store = await testStore();
    const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "operator", passwordHash: "hash" });
    const applying = store.createJob({ type: "op:app.action", title: "Start app", createdBy: owner.id });
    store.transitionJob(applying.id, "awaiting_approval", "applying");
    store.addJobStep(applying.id, "apply", "running", "Running Start app");
    const verifying = store.createJob({ type: "op:app.backup", title: "Back up app", createdBy: owner.id });
    store.transitionJob(verifying.id, "awaiting_approval", "applying");
    store.addJobStep(verifying.id, "apply", "running", "Running Back up app");
    store.transitionJob(verifying.id, "applying", "verifying");
    store.addJobStep(verifying.id, "apply", "completed", "Back up app finished");

    store.recoverInterruptedJobs();
    const latest = (id) => new Map(store.getJob(id).steps.map((step) => [step.name, step]));
    expect(latest(applying.id).get("apply")).toMatchObject({ state: "failed", detail: "Cut off when BoxPilot restarted" });
    expect(latest(verifying.id).get("apply")).toMatchObject({ state: "completed" });
    expect(latest(verifying.id).get("verify")).toMatchObject({ state: "failed", detail: "Cut off when BoxPilot restarted" });
    for (const id of [applying.id, verifying.id]) expect([...latest(id).values()].filter((step) => step.state === "running")).toEqual([]);
    store.close();
  });

  it("notifies job subscribers with coalesced snapshots and stops after unsubscribe", async () => {
    const store = await testStore();
    const bootstrap = store.createBootstrapToken();
    const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
    const events = [];
    const unsubscribe = store.subscribeJobs((job) => events.push(job));

    const job = store.createJob({ type: "helper.canary.verify", title: "Verify helper", createdBy: owner.id });
    await Promise.resolve();
    // Creation plus its initial steps deliver one snapshot, not one per write.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: job.id, state: "awaiting_approval", steps: [expect.anything(), expect.anything()] });

    store.transitionJob(job.id, "awaiting_approval", "applying");
    store.addJobStep(job.id, "apply", "running", "Working");
    await Promise.resolve();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ id: job.id, state: "applying", steps: expect.arrayContaining([expect.objectContaining({ name: "apply" })]) });

    unsubscribe();
    store.transitionJob(job.id, "applying", "completed");
    await Promise.resolve();
    expect(events).toHaveLength(2);
    store.close();
  });
});

describe("history retention", () => {
  it("prunes old finished jobs beyond the newest few and caps audit rows", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-prune-"));
    directories.push(directory);
    const store = createStateStore({ stateDirectory: directory });
    const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "admin", passwordHash: "x" });
    const ids = [];
    for (let i = 0; i < 4; i += 1) ids.push(store.createJob({ type: "op:apt.refresh", title: "x", risk: "low", parameters: {}, createdBy: owner.id, initialSteps: [] }).id);
    store.transitionJob(ids[0], "awaiting_approval", "completed");
    store.transitionJob(ids[1], "awaiting_approval", "failed", { error: "x" });
    for (let i = 0; i < 30; i += 1) store.recordAudit("test.event", { actorId: owner.id, subjectId: null, details: {} });
    // A day later: the finished jobs are inside their window, and nothing is abandoned yet.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const early = store.pruneHistory({ keepJobs: 0, jobDays: 90, keepAudit: 20_000, now: tomorrow });
    expect(early).toMatchObject({ removedJobs: 0, removedAbandoned: 0 });
    expect(store.getJob(ids[2])).not.toBeNull();

    const future = new Date(Date.now() + 100 * 86_400_000).toISOString();
    const result = store.pruneHistory({ keepJobs: 0, jobDays: 90, keepAudit: 10, now: future });
    expect(result.removedJobs).toBe(2); // the two finished ones
    expect(store.getJob(ids[0])).toBeNull();
    // The two still awaiting approval were staged before a restart that lost their parameters:
    // after a month they are abandoned, not pending, so they go too.
    expect(result.removedAbandoned).toBe(2);
    expect(store.getJob(ids[2])).toBeNull();
    expect(result.removedAudit).toBeGreaterThan(0);
    store.close();
  });

  // Audit rows written straight into the file, in one transaction: 20,000 of them through
  // recordAudit is 20,000 commits. `from` is the first row's time, each next one a second later.
  function writeAudit(directory, type, count, from) {
    const writer = new DatabaseSync(path.join(directory, "boxpilot.sqlite3"));
    const insert = writer.prepare("INSERT INTO audit_events (id, type, actor_id, subject_id, details_json, created_at) VALUES (?, ?, NULL, NULL, '{}', ?)");
    writer.exec("BEGIN");
    for (let i = 0; i < count; i += 1) insert.run(`${type}-${from}-${i}`, type, new Date(Date.parse(from) + i * 1000).toISOString());
    writer.exec("COMMIT");
    writer.close();
  }
  function auditCounts(directory) {
    const reader = new DatabaseSync(path.join(directory, "boxpilot.sqlite3"));
    const rows = reader.prepare("SELECT type, COUNT(*) AS count, MIN(created_at) AS oldest FROM audit_events GROUP BY type").all();
    reader.close();
    return Object.fromEntries(rows.map((row) => [row.type, { count: Number(row.count), oldest: row.oldest }]));
  }
  async function auditStore() {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-prune-audit-"));
    directories.push(directory);
    return { directory, store: createStateStore({ stateDirectory: directory }) };
  }

  it("keeps a password reset when agent runs written after it would have filled the whole trail", async () => {
    // What happened before: one count of 20,000 for every row, so a fortnight of agent runs (or
    // 20,000 sign-ins by a viewer) removed the row that said who reset a password.
    const { directory, store } = await auditStore();
    writeAudit(directory, "auth.password.reset-from-console", 1, "2026-10-01T08:00:00.000Z");
    writeAudit(directory, "agents.run.finished", 20_800, "2026-10-01T09:00:00.000Z");
    const result = store.pruneHistory({ now: "2026-10-17T00:00:00.000Z" });
    const left = auditCounts(directory);
    expect(left["auth.password.reset-from-console"]?.count).toBe(1);
    expect(left["agents.run.finished"].count).toBe(5_000);
    expect(result.removedAudit).toBe(15_800);
    store.close();
  });

  it("keeps the newest of the routine rows, sign-ins counted apart from notices and agent runs", async () => {
    const { directory, store } = await auditStore();
    writeAudit(directory, "session.created", 40, "2026-10-01T00:00:00.000Z");
    writeAudit(directory, "auth.failed", 40, "2026-10-02T00:00:00.000Z");
    writeAudit(directory, "health.alert.sent", 40, "2026-10-03T00:00:00.000Z");
    // Share a prefix with a routine row and are not routine: a role change by way of a recovery
    // code, an agent made, a proposal somebody approved.
    for (const type of ["auth.password.reset-with-recovery-code", "recovery-code.used", "session.revoked", "agents.created", "agents.proposal.decided", "people.role-changed", "job.created", "job.approved", "settings.approval-mode.changed"]) writeAudit(directory, type, 1, "2026-09-01T00:00:00.000Z");
    const result = store.pruneHistory({ keepRoutineAudit: 50, now: "2026-10-04T00:00:00.000Z" });
    const left = auditCounts(directory);
    expect(result.removedAudit).toBe(30);
    expect(left["session.created"].count).toBe(10);
    expect(left["auth.failed"].count).toBe(40);
    expect(left["health.alert.sent"].count).toBe(40);
    for (const type of ["auth.password.reset-with-recovery-code", "recovery-code.used", "session.revoked", "agents.created", "agents.proposal.decided", "people.role-changed", "job.created", "job.approved", "settings.approval-mode.changed"]) expect(left[type]?.count, type).toBe(1);
    store.close();
  });

  it("keeps every other row for 400 days, by the time it is given", async () => {
    const { directory, store } = await auditStore();
    writeAudit(directory, "people.role-changed", 1, "2026-01-01T00:00:00.000Z");
    writeAudit(directory, "people.disabled", 1, "2026-01-03T00:00:00.000Z");
    const kept = store.pruneHistory({ now: "2027-02-04T00:00:00.000Z" }); // day 399 of the first row
    expect(kept.removedAudit).toBe(0);
    const result = store.pruneHistory({ now: "2027-02-06T00:00:00.000Z" }); // day 401 of the first, 399 of the second
    const left = auditCounts(directory);
    expect(result.removedAudit).toBe(1);
    expect(left["people.role-changed"]).toBeUndefined();
    expect(left["people.disabled"].count).toBe(1);
    store.close();
  });

  it("stops at a ceiling for the other rows too, newest kept, without touching the routine ones", async () => {
    const { directory, store } = await auditStore();
    writeAudit(directory, "job.completed", 30, "2026-10-01T00:00:00.000Z");
    writeAudit(directory, "session.created", 30, "2026-09-01T00:00:00.000Z");
    const result = store.pruneHistory({ keepAudit: 10, now: "2026-10-02T00:00:00.000Z" });
    const left = auditCounts(directory);
    expect(result.removedAudit).toBe(20);
    expect(left["job.completed"]).toEqual({ count: 10, oldest: "2026-10-01T00:00:20.000Z" });
    expect(left["session.created"].count).toBe(30);
    store.close();
  });

  it("clears expired sessions and spent plans, and keeps the ones still in use", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-prune-sessions-"));
    directories.push(directory);
    const store = createStateStore({ stateDirectory: directory });
    const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "admin", passwordHash: "x" });
    const live = store.createSession(owner.id, { ttlMs: 60 * 60_000 });
    const dead = store.createSession(owner.id, { ttlMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const result = store.pruneHistory({ now: new Date().toISOString() });
    expect(result.removedSessions).toBe(1);
    expect(store.getSession(live.token)).not.toBeNull();
    expect(store.getSession(dead.token)).toBeNull();
    store.close();
  });

  it("removes the bootstrap token row once it has been spent", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-prune-bootstrap-"));
    directories.push(directory);
    const store = createStateStore({ stateDirectory: directory });
    const { token } = store.createBootstrapToken();
    store.consumeBootstrapToken(token, { username: "admin", passwordHash: "x" });
    // Nothing may be left holding a hash of a credential that has already been used.
    const inspector = new DatabaseSync(path.join(directory, "boxpilot.sqlite3"), { readOnly: true });
    expect(inspector.prepare("SELECT COUNT(*) AS n FROM bootstrap_tokens").get().n).toBe(0);
    inspector.close();
    expect(() => store.consumeBootstrapToken(token, { username: "second", passwordHash: "x" })).toThrow();
    store.close();
  });
});

describe("job visibility", () => {
  it("lists only one account's jobs when scoped", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-scope-"));
    directories.push(directory);
    const store = createStateStore({ stateDirectory: directory });
    const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "admin", passwordHash: "x" });
    const helper = store.createOwnerAccount({ username: "helper", passwordHash: "x", role: "operator", createdBy: owner.id });
    const ownerJob = store.createJob({ type: "op:apt.refresh", title: "owner", risk: "low", parameters: { secret: "theirs" }, createdBy: owner.id, initialSteps: [] });
    const helperJob = store.createJob({ type: "op:apt.refresh", title: "helper", risk: "low", parameters: {}, createdBy: helper.id, initialSteps: [] });
    expect(store.listJobs(50).map((job) => job.id).sort()).toEqual([ownerJob.id, helperJob.id].sort());
    expect(store.listJobs(50, { createdBy: helper.id }).map((job) => job.id)).toEqual([helperJob.id]);
    store.close();
  });
});

describe("the bootstrap token", () => {
  it("can be checked without being spent, and stops being usable once it is", async () => {
    const store = await testStore();
    const { token } = store.createBootstrapToken();
    // Checking is read-only: the setup screen can reject junk without paying for a password hash.
    expect(store.bootstrapTokenUsable(token)).toBe(true);
    expect(store.bootstrapTokenUsable(token)).toBe(true);
    expect(store.bootstrapTokenUsable("not-a-real-token")).toBe(false);
    store.consumeBootstrapToken(token, { username: "admin", passwordHash: "x" });
    expect(store.bootstrapTokenUsable(token)).toBe(false);
    store.close();
  });
});

describe("flows storage", () => {
  it("gives a v1.33.0 flows table its cadence columns without losing the flows in it", async () => {
    // v1.33.0 shipped flows without a clock; a live server already has that table. Reopening the
    // database must add the columns the way owners once gained `role`, and the flow that was
    // there must come back enabled with no cadence rather than mangled.
    const { DatabaseSync } = await import("node:sqlite");
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-state-flows-"));
    const databasePath = path.join(directory, "boxpilot.sqlite3");
    const old = new DatabaseSync(databasePath);
    old.exec(`
      CREATE TABLE owners (id TEXT PRIMARY KEY, username TEXT, password_hash TEXT, created_at TEXT);
      CREATE TABLE flows (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, steps_json TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES owners(id),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        last_run_at TEXT, last_result TEXT, last_job_ids_json TEXT
      );
      INSERT INTO owners (id, username, password_hash, created_at) VALUES ('o1', 'alex', 'x', '2026-08-26T00:00:00Z');
      INSERT INTO flows (id, name, steps_json, created_by, created_at, updated_at)
        VALUES ('f1', 'Update night', '[{"operationId":"apt.upgrade","parameters":{}}]', 'o1', '2026-08-26T00:00:00Z', '2026-08-26T00:00:00Z');
    `);
    old.close();

    const store = createStateStore({ databasePath, stateDirectory: directory });
    const flow = store.getFlow("f1");
    expect(flow).toMatchObject({ name: "Update night", enabled: true, frequency: null, nextDueAt: null });
    expect(flow.steps).toEqual([{ operationId: "apt.upgrade", parameters: {} }]);
    // and the new columns are live, not decorative
    store.updateFlow("f1", { frequency: "weekly", minute: 0, hour: 3, weekday: 0, nextDueAt: "2026-08-30T03:00:00.000Z" });
    expect(store.listDueFlows("2026-08-30T03:00:01.000Z").map((entry) => entry.id)).toEqual(["f1"]);
    expect(store.listDueFlows("2026-08-29T00:00:00.000Z")).toEqual([]);
    store.updateFlow("f1", { enabled: false });
    expect(store.listDueFlows("2026-08-30T03:00:01.000Z")).toEqual([]);
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
});

describe("where the store puts its files", () => {
  // CI was red for four days over this. The store always created its default state directory, and
  // that default is under the temp directory on macOS but /var/lib/boxpilot on Linux — so every
  // test passing its own database path still reached for a system location, passing here and
  // failing on every Linux machine with EACCES.
  it("creates only the directory the given database path needs", async () => {
    const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
    const os = (await import("node:os")).default;
    const path = (await import("node:path")).default;
    const dir = mkdtempSync(path.join(os.tmpdir(), "boxpilot-statedir-"));
    const unreachable = path.join(dir, "never-create-me");
    try {
      const store = createStateStore({ databasePath: path.join(dir, "state.sqlite3"), stateDirectory: unreachable });
      try {
        expect(existsSync(path.join(dir, "state.sqlite3"))).toBe(true);
        expect(existsSync(unreachable)).toBe(false);   // the default was never wanted, so never made
      } finally { store.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("treats :memory: as SQLite's own, not a path to resolve", async () => {
    // Resolving it produces a real file called ":memory:" in the working directory, which two
    // suites then share — the second fails with "An owner already exists".
    const { existsSync } = await import("node:fs");
    const store = createStateStore({ databasePath: ":memory:" });
    try {
      expect(store.databasePath).toBe(":memory:");
      expect(existsSync(":memory:")).toBe(false);
    } finally { store.close(); }
  });

  it("still uses the default directory when no database path is given", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const os = (await import("node:os")).default;
    const path = (await import("node:path")).default;
    const dir = mkdtempSync(path.join(os.tmpdir(), "boxpilot-statedefault-"));
    try {
      const store = createStateStore({ stateDirectory: path.join(dir, "state") });
      try { expect(store.databasePath).toBe(path.join(dir, "state", "boxpilot.sqlite3")); } finally { store.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
