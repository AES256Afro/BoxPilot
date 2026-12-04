import { describe, expect, it } from "vitest";
import { backupPolicy, type PolicyInputs } from "./policy";

const verdict = (id: string, scheduled: boolean, newestAt: string | null) => ({ id, name: id, scheduled, backups: newestAt ? 1 : 0, newestAt, ageDays: null, state: newestAt ? "ok" : "never" }) as const;
const everything: PolicyInputs = {
  schedules: [
    { operationId: "app.backup", parameters: { subject: "films" }, cadence: "every day at 02:00" },
    { operationId: "app.backup", parameters: { subject: "notes" }, cadence: "every day at 02:00" },
    { operationId: "controller.backup.create", cadence: "every day at 03:15" },
    { operationId: "host.snapshot.create", cadence: "every Sunday at 04:00" },
    { operationId: "backup.sync", cadence: "every day at 04:15" },
    { operationId: "backup.cloud.sync", cadence: "every day at 05:15", enabled: false },
  ],
  verdicts: [verdict("films", true, "2026-12-03T02:00:00.000Z"), verdict("notes", true, "2026-12-04T02:00:00.000Z")],
  keepPerApp: 5,
  backups: [{ id: "b", applicationId: "boxpilot-controller", destination: "", checksumSha256: "", sizeBytes: 1, downtimeMs: 0, restoreDrill: null, createdAt: "2026-12-04T03:15:00.000Z" }],
  retention: { policy: { minimumCopies: 7, minimumAgeDays: 14 } },
  machine: { snapshots: [{ artifact: "a", sizeBytes: 1, checksumSha256: null, createdAt: "2026-11-30T04:00:00.000Z", contents: null }], keep: 3, sync: { destination: "/mnt/boxpilot-backup/boxpilot", mount: { mounted: true }, lastSync: { completedAt: "2026-12-04T04:20:00.000Z", copiedCount: 3 } } },
  remoteSettings: { destination: null, lastSync: null },
  cloudSettings: { destination: { provider: "r2" }, lastSync: { completedAt: "2026-12-01T05:20:00.000Z", filesTransferred: 1, bytesTransferred: null, destination: "r2" } },
};
const row = (rows: ReturnType<typeof backupPolicy>, id: string) => rows.find((entry) => entry.id === id)!;

describe("the backup policy in one place (M20.1)", () => {
  it("says what is copied, how often, how many are kept, where, and when it last ran", () => {
    const rows = backupPolicy(everything);
    expect(row(rows, "apps")).toEqual({ id: "apps", what: "Each app's data", often: "every day at 02:00, for 2 of 2 apps", kept: "the newest 5 of each app", where: "this server", last: "2026-12-04T02:00:00.000Z", status: undefined });
    expect(row(rows, "database")).toMatchObject({ often: "every day at 03:15", kept: "at least 7, and every one under 14 days old", last: "2026-12-04T03:15:00.000Z" });
    expect(row(rows, "snapshot")).toMatchObject({ often: "every Sunday at 04:00", kept: "the newest 3", last: "2026-11-30T04:00:00.000Z" });
    expect(row(rows, "drive")).toMatchObject({ often: "every day at 04:15", where: "/mnt/boxpilot-backup/boxpilot", last: "2026-12-04T04:20:00.000Z" });
    expect(row(rows, "ssh")).toMatchObject({ often: "not set up", status: "neutral" });
  });

  it("marks a copy that is set up with nothing running it, a paused schedule counting as none", () => {
    expect(row(backupPolicy(everything), "cloud")).toMatchObject({ often: "not scheduled", kept: "everything ever copied: nothing is deleted there", where: "r2", status: "warning" });
  });

  it("marks apps left out of the nightly backups, and a database with no schedule", () => {
    const rows = backupPolicy({ ...everything, verdicts: [...everything.verdicts!, verdict("photos", false, null)], schedules: everything.schedules!.filter((entry) => entry.operationId !== "controller.backup.create") });
    expect(row(rows, "apps")).toMatchObject({ often: "every day at 02:00, for 2 of 3 apps", status: "warning" });
    expect(row(rows, "database")).toMatchObject({ often: "not scheduled", status: "warning" });
  });

  it("says not read about what was not read, never not scheduled or never", () => {
    const rows = backupPolicy({ schedules: null, verdicts: null, keepPerApp: null, backups: null, retention: null, machine: null, remoteSettings: null, cloudSettings: null });
    for (const entry of rows) {
      expect(entry.often, entry.id).toBe("not read");
      expect(entry.status, entry.id).toBeUndefined();
    }
  });

  it("names another machine only as that to someone not shown where", () => {
    expect(row(backupPolicy({ ...everything, remoteSettings: { destination: { hidden: true }, lastSync: null } }), "ssh").where).toBe("another machine");
  });
});
