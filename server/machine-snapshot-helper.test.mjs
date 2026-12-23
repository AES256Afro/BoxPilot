import { createHash } from "node:crypto";
import {chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onWindows, testTar } from "../test/platform.mjs";
import { fixedRun } from "./exec.mjs";
import { createMachineSnapshotHelper } from "./machine-snapshot-helper.mjs";
import { hostBackupOperations } from "./ops/host-backup.mjs";

const directories = [];
const snapshotId = "11111111-1111-4111-8111-111111111111";

async function fixture({ mounted = true, ...options } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "boxpilot-machine-snapshot-"));
  directories.push(root);
  const paths = {
    snapshotRoot: path.join(root, "machine-snapshots"),
    catalogRoot: path.join(root, "catalog"),
    applicationBackupRoot: path.join(root, "backups", "catalog"),
    controllerBackupRoot: path.join(root, "backups", "boxpilot-controller"),
    mountRoot: path.join(root, "mount"),
    netplanDirectory: path.join(root, "netplan"),
    ufwDirectory: path.join(root, "ufw"),
    fstabPath: path.join(root, "fstab"),
    // A drive someone plugged into a rebuilt server: BoxPilot never wrote here.
    rescueRoot: path.join(root, "rescue"),
    // A share on x-systemd.automount that has gone idle: only the autofs door remains in the table.
    idleShareRoot: path.join(root, "idle-share"),
  };
  // An installed app with settings, a secret env, and one recorded data backup.
  await mkdir(path.join(paths.catalogRoot, "uptime-kuma"), { recursive: true });
  await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: true }));
  await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "compose.yaml"), "services: {}\n");
  await writeFile(path.join(paths.catalogRoot, "uptime-kuma", ".env"), "ADMIN_TOKEN=do-not-lose\n");
  await mkdir(path.join(paths.applicationBackupRoot, "uptime-kuma"), { recursive: true });
  await writeFile(path.join(paths.applicationBackupRoot, "uptime-kuma", "20260816T030000Z.tar.gz"), "app-backup-bytes");
  await mkdir(paths.controllerBackupRoot, { recursive: true });
  await mkdir(paths.netplanDirectory, { recursive: true });
  await writeFile(path.join(paths.netplanDirectory, "01-config.yaml"), "network: {version: 2}\n");
  await mkdir(paths.ufwDirectory, { recursive: true });
  await writeFile(path.join(paths.ufwDirectory, "user.rules"), "### RULES ###\n");
  await writeFile(paths.fstabPath, "# fstab\n");
  await mkdir(paths.mountRoot, { recursive: true });
  await mkdir(path.join(paths.rescueRoot, "boxpilot-local-mirror", "machine-snapshots"), { recursive: true });
  await mkdir(path.join(paths.idleShareRoot, "machine-snapshots"), { recursive: true });

  const controllerArtifactDirectory = path.join(paths.controllerBackupRoot, "generated");
  await mkdir(controllerArtifactDirectory, { recursive: true });
  await writeFile(path.join(controllerArtifactDirectory, "boxpilot.sqlite3"), "sqlite-copy-bytes");
  await writeFile(path.join(controllerArtifactDirectory, "manifest.json"), JSON.stringify({ schemaVersion: 1 }));
  const controllerBackups = {
    createBackup: vi.fn(async ({ backupId }) => ({
      backupId,
      applicationId: "boxpilot-controller",
      destination: "local-managed",
      artifactPath: path.join(controllerArtifactDirectory, "boxpilot.sqlite3"),
      manifestPath: path.join(controllerArtifactDirectory, "manifest.json"),
      checksumSha256: createHash("sha256").update("sqlite-copy-bytes").digest("hex"),
      sizeBytes: 17,
      downtimeMs: 0,
      restoreDrill: { passed: true },
    })),
  };
  // virsh reports one domain; findmnt reports the mount when `mounted`. tar runs for real.
  const run = vi.fn(async (binary, args, options) => {
    if (binary === "/usr/bin/virsh" && args.includes("list")) return { ok: true, stdout: "snapshot-lab\n" };
    if (binary === "/usr/bin/virsh" && args.includes("dumpxml")) return { ok: true, stdout: "<domain><name>snapshot-lab</name></domain>" };
    if (binary === "/usr/bin/findmnt") {
      // Discovery reads the whole table (autofs included); the mirror check asks about one mountpoint.
      if (!args.includes("--mountpoint")) {
        return { ok: true, stdout: JSON.stringify({ filesystems: [
          { target: "/", source: "/dev/mapper/root", fstype: "ext4", children: [{ target: paths.rescueRoot, source: "//nas/backups", fstype: "cifs" }] },
          { target: "/run/lock", source: "tmpfs", fstype: "tmpfs" },
          { target: paths.idleShareRoot, source: "systemd-1", fstype: "autofs" },
          ...(mounted ? [{ target: paths.mountRoot, source: "/dev/sdb1", fstype: "ext4" }] : []),
        ] }) };
      }
      if (!mounted) return { ok: false, stdout: "", stderr: "not mounted" };
      return { ok: true, stdout: JSON.stringify({ filesystems: [{ target: paths.mountRoot, source: "/dev/sdb1", fstype: "ext4" }] }) };
    }
    return fixedRun(binary, args, options);
  });
  const helper = createMachineSnapshotHelper({
    run,
    controllerBackups,
    ...paths,
    virshBinary: "/usr/bin/virsh",
    findmntBinary: "/usr/bin/findmnt",
    tarBinary: testTar,
    requireIndependentDevice: false,
    keep: 2,
    now: () => new Date("2026-08-21T02:00:00.000Z"),
    ...options,
  });
  return { helper, paths, controllerBackups, run };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/**
 * A snapshot archive laid out the way create() lays one out, written with a real tar: what an older
 * release left on disk. `files` are the members besides manifest.json, which lists them.
 */
async function archiveSnapshot(root, artifact, { apps, files }) {
  const staging = await mkdtemp(path.join(os.tmpdir(), "boxpilot-old-snapshot-"));
  directories.push(staging);
  for (const [relative, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(staging, relative)), { recursive: true });
    await writeFile(path.join(staging, relative), body);
  }
  const inventory = Object.entries(files).map(([relative, body]) => ({ path: relative, sha256: createHash("sha256").update(body).digest("hex") }));
  await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ schemaVersion: 1, createdAt: "2026-08-20T02:00:00.000Z", contents: { apps, system: null, vms: null }, files: inventory }));
  await mkdir(root, { recursive: true });
  const made = await fixedRun(testTar, ["-czf", path.join(root, artifact), "-C", staging, "."]);
  if (!made.ok) throw new Error(made.stderr);
  await writeFile(path.join(root, `${artifact}.meta.json`), JSON.stringify({ artifact, createdAt: "2026-08-20T02:00:00.000Z", checksumSha256: createHash("sha256").update(await readFile(path.join(root, artifact))).digest("hex") }));
}

describe("machine snapshot helper", () => {
  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("assembles one verified secret-bearing archive from every live evidence family", async () => {
    const { helper, paths, controllerBackups } = await fixture();
    const result = await helper.create({ snapshotId });
    expect(result).toMatchObject({
      created: true,
      snapshotId,
      containsSecrets: true,
      contents: {
        apps: [{ id: "uptime-kuma", installed: true, projectFiles: 3, backups: 1 }],
        system: { netplanFiles: 1, ufwFiles: 1, fstab: true },
        vms: { available: true, domains: ["snapshot-lab"] },
      },
      boundary: { dataVolumesIncluded: false, deletesOutsideRetention: false, networkUsed: false },
    });
    expect(controllerBackups.createBackup).toHaveBeenCalledOnce();
    expect(result.controllerBackup.restoreDrill.passed).toBe(true);
    const artifact = await stat(result.artifactPath);
    expect(artifact.size).toBe(result.sizeBytes);
    expect(artifact.mode & 0o777).toBe(0o600);
    const meta = JSON.parse(await readFile(`${result.artifactPath}.meta.json`, "utf8"));
    expect(meta).toMatchObject({ snapshotId, checksumSha256: result.checksumSha256, containsSecrets: true });
    // No staging residue.
    expect((await readdir(paths.snapshotRoot)).filter((name) => name.startsWith(".staging"))).toEqual([]);
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("rejects malformed snapshot ids and keeps only the newest snapshots", async () => {
    const { helper, paths } = await fixture();
    await expect(helper.create({ snapshotId: "../../etc" })).rejects.toThrow("must be a UUID");
    await mkdir(paths.snapshotRoot, { recursive: true });
    for (const stamp of ["20260101T000000Z", "20260102T000000Z"]) {
      await writeFile(path.join(paths.snapshotRoot, `machine-snapshot-${stamp}-aaaaaaaa.tar.gz`), "old");
      await writeFile(path.join(paths.snapshotRoot, `machine-snapshot-${stamp}-aaaaaaaa.tar.gz.meta.json`), "{}");
    }
    const result = await helper.create({ snapshotId });
    expect(result.removedByRetention).toEqual(["machine-snapshot-20260101T000000Z-aaaaaaaa.tar.gz"]);
    expect((await helper.inspect()).snapshots).toHaveLength(2);
  });

  // M73: with the clock behind the stamps on disk, retention sorted the new snapshot oldest and
  // removed it, and the job still said created.
  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("never removes the snapshot it just wrote, when the clock is behind the ones on disk", async () => {
    const { helper, paths } = await fixture({ now: () => new Date("2026-11-25T02:00:00.000Z") });
    await mkdir(paths.snapshotRoot, { recursive: true });
    for (const stamp of ["20270101T000000Z", "20270102T000000Z", "20270103T000000Z"]) {
      await writeFile(path.join(paths.snapshotRoot, `machine-snapshot-${stamp}-aaaaaaaa.tar.gz`), "old");
      await writeFile(path.join(paths.snapshotRoot, `machine-snapshot-${stamp}-aaaaaaaa.tar.gz.meta.json`), "{}");
    }
    const result = await helper.create({ snapshotId });
    expect(result.artifact).toBe("machine-snapshot-20261125T020000Z-11111111.tar.gz");
    expect(result.removedByRetention).toEqual(["machine-snapshot-20270101T000000Z-aaaaaaaa.tar.gz"]);
    expect(result.removedByRetention).not.toContain(result.artifact);
    await expect(stat(result.artifactPath)).resolves.toBeTruthy();
    await expect(stat(`${result.artifactPath}.meta.json`)).resolves.toBeTruthy();
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("mirrors the local backup roots onto the mount with hash verification and no deletes", async () => {
    const { helper, paths } = await fixture();
    await helper.create({ snapshotId });
    await writeFile(path.join(paths.mountRoot, "operator-file.txt"), "keep me");
    const result = await helper.sync();
    expect(result).toMatchObject({ synced: true, verified: true, boundary: { deletesPerformed: false, networkUsed: false } });
    expect(result.copiedCount).toBeGreaterThan(0);
    const mirrored = await readFile(path.join(result.destination, "application-backups", "uptime-kuma", "20260816T030000Z.tar.gz"), "utf8");
    expect(mirrored).toBe("app-backup-bytes");
    expect(await readFile(path.join(paths.mountRoot, "operator-file.txt"), "utf8")).toBe("keep me");
    // Second sync copies nothing new and records its completion for the inspector.
    const repeat = await helper.sync();
    expect(repeat.copiedCount).toBe(0);
    expect((await helper.inspect()).sync.lastSync).toMatchObject({ copiedCount: 0 });
  });

  it("leaves a snapshot's or a restore's working folders out of the mirror", async () => {
    const { helper, paths } = await fixture();
    // What a crashed snapshot or restore can leave behind, and what a restore stages for review:
    // each holds the controller database and every app's .env in the clear.
    const name = "machine-snapshot-20260821T020000Z-11111111.tar.gz";
    for (const [relative, body] of [
      [name, "archive"],
      [`${name}.meta.json`, "{}"],
      [`.staging-${snapshotId}/apps/uptime-kuma/.env`, "ADMIN_TOKEN=do-not-lose\n"],
      [`.restore-${snapshotId}/controller/boxpilot.sqlite3`, "sqlite"],
      ["restored/20260821T020000Z/controller/boxpilot.sqlite3", "sqlite"],
    ]) {
      await mkdir(path.dirname(path.join(paths.snapshotRoot, relative)), { recursive: true });
      await writeFile(path.join(paths.snapshotRoot, relative), body);
    }
    const result = await helper.sync();
    expect(await readdir(path.join(result.destination, "machine-snapshots"))).toEqual([name, `${name}.meta.json`]);
  });

  it("leaves an app backup still being written out of the mirror", async () => {
    // A backup writes `<stamp>.tar.gz.partial` and renames it once whole. Copied mid-write it was kept
    // forever, a truncated archive beside the real one; renamed or grown mid-copy, the sync died.
    const { helper, paths } = await fixture();
    const partial = path.join(paths.applicationBackupRoot, "uptime-kuma", "20260821T015959Z.tar.gz.partial");
    await writeFile(partial, "half an archive");
    const result = await helper.sync();
    expect(await readdir(path.join(result.destination, "application-backups", "uptime-kuma"))).toEqual(["20260816T030000Z.tar.gz"]);
  });

  it("refuses to sync when the destination is not an independent mount", async () => {
    const { helper } = await fixture({ mounted: false });
    await expect(helper.sync()).rejects.toThrow("Mount an independent filesystem");
    const inspection = await helper.inspect();
    expect(inspection.sync.mount).toMatchObject({ mounted: false, independentFilesystem: false });
  });

  // R4S2-1: the mirror is on a drive, only as trustworthy as whoever last held it. Root copied each
  // backup through a link at its partial name and wrote the sync record through one at its name.
  // Symbolic links an unprivileged user may create.
  it.skipIf(onWindows)("never writes through a link someone left on the backup drive", async () => {
    const { helper, paths } = await fixture();
    const outside = await mkdtemp(path.join(os.tmpdir(), "boxpilot-outside-")); directories.push(outside);
    const victim = path.join(outside, "victim");
    await writeFile(victim, "untouched");
    const mirror = path.join(paths.mountRoot, "boxpilot-local-mirror");
    const backups = path.join(mirror, "application-backups", "uptime-kuma");
    await mkdir(backups, { recursive: true });
    await symlink(victim, path.join(mirror, ".boxpilot-sync.json"));
    await symlink(victim, path.join(backups, "20260816T030000Z.tar.gz.boxpilot-partial"));
    // A link where the copy belongs is no copy: it is replaced, never written through.
    await symlink(victim, path.join(backups, "20260816T030000Z.tar.gz"));
    const result = await helper.sync();
    expect(await readFile(victim, "utf8")).toBe("untouched");
    expect((await lstat(path.join(backups, "20260816T030000Z.tar.gz"))).isFile()).toBe(true);
    expect(await readFile(path.join(backups, "20260816T030000Z.tar.gz"), "utf8")).toBe("app-backup-bytes");
    expect((await helper.inspect()).sync.lastSync).toMatchObject({ completedAt: result.completedAt });
    // A link on the way to a copy refuses the sync rather than writing where it points.
    await rm(path.join(mirror, "application-backups"), { recursive: true });
    await symlink(outside, path.join(mirror, "application-backups"));
    await expect(helper.sync()).rejects.toMatchObject({ code: "ELOOP" });
    expect(await readdir(outside)).toEqual(["victim"]);
  });
});

describe("restoring from a machine snapshot", () => {
  /** A stand-in deployer that keeps the app's state file the way the real one does. */
  function deployer(paths, calls = { install: 0, restoreData: 0 }) {
    const stateFile = path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json");
    return {
      calls,
      internals: { readState: async (id) => JSON.parse(await readFile(path.join(paths.catalogRoot, id, "boxpilot.json"), "utf8")).id ? JSON.parse(await readFile(path.join(paths.catalogRoot, id, "boxpilot.json"), "utf8")) : null },
      install: async () => { calls.install += 1; await writeFile(stateFile, JSON.stringify({ id: "uptime-kuma", installed: true })); },
      restoreAppBackup: async () => { calls.restoreData += 1; },
    };
  }

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("refuses an archive whose checksum file is missing, before touching anything", async () => {
    const { helper, paths } = await fixture();
    const created = await helper.create({ snapshotId });
    await rm(`${created.artifactPath}.meta.json`);
    await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
    const apps = deployer(paths);
    await expect(helper.restore({ source: "local", artifact: created.artifact }, { apps })).rejects.toThrow(/cannot be verified/);
    expect(apps.calls.install).toBe(0);
  });

  it("refuses a snapshot whose manifest names an application outside the catalog", async () => {
    const { paths, controllerBackups } = await fixture();
    const artifact = "machine-snapshot-20260821T020000Z-11111111.tar.gz";
    await mkdir(paths.snapshotRoot, { recursive: true });
    await writeFile(path.join(paths.snapshotRoot, artifact), "crafted");
    await writeFile(path.join(paths.snapshotRoot, `${artifact}.meta.json`), JSON.stringify({ checksumSha256: createHash("sha256").update("crafted").digest("hex") }));
    // What the crafted archive unpacks to: a manifest whose app id climbs out of the catalog, which
    // the restore would otherwise create and write into as root.
    const run = vi.fn(async (_binary, args) => {
      if (args[0] === "-tvzf") return { ok: true, stdout: "", stderr: "" };
      if (args[0] !== "-xzf" || !args.includes("-C")) return { ok: false, stdout: "", stderr: "unexpected" };
      await writeFile(path.join(args[args.indexOf("-C") + 1], "manifest.json"), JSON.stringify({ contents: { apps: [{ id: "../escaped", installed: true }] }, files: [] }));
      return { ok: true, stdout: "", stderr: "" };
    });
    const helper = createMachineSnapshotHelper({ run, controllerBackups, ...paths, requireIndependentDevice: false, now: () => new Date("2026-08-21T02:00:00.000Z") });
    const apps = { internals: { readState: vi.fn(async () => null) }, install: vi.fn(async () => {}), restoreAppBackup: vi.fn(async () => {}) };
    await expect(helper.restore({ source: "local", artifact }, { apps })).rejects.toThrow(/not a valid application id/);
    await expect(stat(path.join(paths.catalogRoot, "..", "escaped"))).rejects.toThrow();
    expect(apps.install).not.toHaveBeenCalled();
  });

  // R4S2-1: everything after the unpack reads and copies out of the snapshot as root. A `system`
  // link to /etc had every file under /etc copied into the review folder, which the browser shows;
  // an app's `.env` as a link had root's copy of any file put in the app's folder.
  // Symbolic links an unprivileged user may create.
  it.skipIf(onWindows)("refuses a snapshot that holds a link, before reading or copying anything out of it", async () => {
    const { paths, controllerBackups } = await fixture();
    const outside = await mkdtemp(path.join(os.tmpdir(), "boxpilot-outside-")); directories.push(outside);
    await writeFile(path.join(outside, "shadow"), "root:secret");
    const artifact = "machine-snapshot-20260821T020000Z-11111111.tar.gz";
    await mkdir(paths.snapshotRoot, { recursive: true });
    await writeFile(path.join(paths.snapshotRoot, artifact), "crafted");
    await writeFile(path.join(paths.snapshotRoot, `${artifact}.meta.json`), JSON.stringify({ checksumSha256: createHash("sha256").update("crafted").digest("hex") }));
    // What GNU tar leaves once it has finished: the links the archive names, made last.
    const run = vi.fn(async (_binary, args) => {
      if (args[0] === "-tvzf") return { ok: true, stdout: "", stderr: "" };
      if (args[0] !== "-xzf" || !args.includes("-C")) return { ok: false, stdout: "", stderr: "unexpected" };
      const into = args[args.indexOf("-C") + 1];
      await writeFile(path.join(into, "manifest.json"), JSON.stringify({ contents: { apps: [{ id: "uptime-kuma", installed: true }] }, files: [] }));
      await symlink(outside, path.join(into, "system"));
      await mkdir(path.join(into, "apps", "uptime-kuma"), { recursive: true });
      await symlink(path.join(outside, "shadow"), path.join(into, "apps", "uptime-kuma", ".env"));
      return { ok: true, stdout: "", stderr: "" };
    });
    const helper = createMachineSnapshotHelper({ run, controllerBackups, ...paths, requireIndependentDevice: false, now: () => new Date("2026-08-21T02:00:00.000Z") });
    const apps = { internals: { readState: vi.fn(async () => null) }, install: vi.fn(async () => {}), restoreAppBackup: vi.fn(async () => {}) };
    await expect(helper.restore({ source: "local", artifact }, { apps })).rejects.toThrow("The snapshot holds apps/uptime-kuma/.env, system, links or special files, which a snapshot BoxPilot made never does. Nothing was changed.");
    expect(apps.install).not.toHaveBeenCalled();
    await expect(stat(path.join(paths.snapshotRoot, "restored"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(paths.catalogRoot, "uptime-kuma", ".env"), "utf8")).toBe("ADMIN_TOKEN=do-not-lose\n");
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("refuses a snapshot that would unpack to more than the free space, before unpacking it", async () => {
    // Its checksum sits beside it on the same drive, so a crafted archive always passes it: what it
    // inflates to is what protects the filesystem the live database is on.
    const { helper, paths } = await fixture({ freeBytesOf: async () => 1024 ** 3 + 1024, restoreReserveBytes: 1024 ** 3 });
    const created = await helper.create({ snapshotId });
    const apps = deployer(paths);
    await expect(helper.restore({ source: "local", artifact: created.artifact }, { apps })).rejects.toThrow(/unpacks to .* more than this server can take while keeping 1\.0 GiB free/);
    expect(apps.calls).toEqual({ install: 0, restoreData: 0 });
    expect((await readdir(paths.snapshotRoot)).filter((name) => name.startsWith(".restore-"))).toEqual([]);
    // With room to spare, the same snapshot restores.
    const roomy = await fixture({ freeBytesOf: async () => 64 * 1024 ** 3 });
    const made = await roomy.helper.create({ snapshotId });
    await expect(roomy.helper.restore({ source: "local", artifact: made.artifact }, { apps: deployer(roomy.paths) })).resolves.toMatchObject({ artifact: made.artifact });
  });

  // Linux only: needs /usr/bin/tar.
  it.skipIf(onWindows)("picks up where an interrupted restore stopped instead of starting over", async () => {
    const { helper, paths } = await fixture();
    const created = await helper.create({ snapshotId });
    const stateFile = path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json");
    // The app was installed by an earlier run of this same restore, which stopped before its data.
    await writeFile(stateFile, JSON.stringify({ id: "uptime-kuma", installed: true, restoredFrom: created.artifact }));
    const apps = deployer(paths);
    const first = await helper.restore({ source: "local", artifact: created.artifact }, { apps });
    expect(first.apps[0]).toMatchObject({ id: "uptime-kuma", installed: true, alreadyRestored: true, dataRestored: true, error: null });
    expect(apps.calls).toEqual({ install: 0, restoreData: 1 }); // installed once already; only the data was outstanding
    expect(JSON.parse(await readFile(stateFile, "utf8")).restoredDataFrom).toBe("20260816T030000Z.tar.gz");

    // Running it a third time is a no-op rather than a second data restore.
    const again = await helper.restore({ source: "local", artifact: created.artifact }, { apps });
    expect(again.apps[0]).toMatchObject({ installed: true, alreadyRestored: true, dataRestored: true });
    expect(apps.calls).toEqual({ install: 0, restoreData: 1 });
  });

  // R3B3-1: a restore that failed, or whose safety copy did, leaves `<id>.replaced` beside the app
  // with a boxpilot.json in it, and every snapshot since listed that as an installed app. The Restore
  // tab ticks every installed app, and the restore was then refused for a name that is no app id.
  it("leaves a restore's leftover folders out of a snapshot, and stops offering them from an older one", async () => {
    const { helper, paths } = await fixture();
    for (const leftover of ["uptime-kuma.replaced", "uptime-kuma.restoring"]) {
      await mkdir(path.join(paths.catalogRoot, leftover), { recursive: true });
      await writeFile(path.join(paths.catalogRoot, leftover, "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: true }));
    }
    const created = await helper.create({ snapshotId });
    expect(created.contents.apps.map((app) => app.id)).toEqual(["uptime-kuma"]);

    // One an earlier release took, with the leftover in it as an installed app.
    const older = "machine-snapshot-20260820T020000Z-abcdef12.tar.gz";
    const state = JSON.stringify({ id: "uptime-kuma", installed: true, values: { ports: {}, env: {}, volumes: {} } });
    await archiveSnapshot(paths.snapshotRoot, older, {
      apps: [{ id: "uptime-kuma", installed: true, projectFiles: 2, backups: 1 }, { id: "uptime-kuma.replaced", installed: true, projectFiles: 1, backups: 0 }],
      files: {
        "apps/uptime-kuma/boxpilot.json": state,
        "apps/uptime-kuma/.env": "ADMIN_TOKEN=do-not-lose\n",
        "apps/uptime-kuma/backups.json": JSON.stringify({ id: "uptime-kuma", backups: [{ artifact: "20260816T030000Z.tar.gz" }] }),
        "apps/uptime-kuma.replaced/boxpilot.json": state,
        "apps/uptime-kuma.replaced/backups.json": JSON.stringify({ id: "uptime-kuma.replaced", backups: [] }),
      },
    });
    const described = await helper.describe({ source: "local", artifact: older });
    expect(described.apps.map((app) => app.id)).toEqual(["uptime-kuma"]);

    // What the Restore tab sends, every installed app the snapshot describes, is what the operation takes.
    const chosen = described.apps.filter((app) => app.installed).map((app) => app.id);
    const operation = hostBackupOperations().find((entry) => entry.id === "host.snapshot.restore");
    expect(operation.parameters.fields.apps.validate(chosen)).toBeNull();
    await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
    const restored = await helper.restore({ source: "local", artifact: older, apps: chosen, restoreData: false }, { apps: deployer(paths) });
    expect(restored).toMatchObject({ restored: 1, failed: 0, apps: [{ id: "uptime-kuma", installed: true, error: null }] });
    expect(await readFile(path.join(paths.catalogRoot, "uptime-kuma", ".env"), "utf8")).toBe("ADMIN_TOKEN=do-not-lose\n");
  });

  const sha = (text) => createHash("sha256").update(text).digest("hex");
  /** An app data archive with the record this release writes beside it (app-backups.mjs backup()). */
  async function archiveWithRecord(directory, name, bytes, record = {}) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, name), bytes);
    await writeFile(path.join(directory, name.replace(/\.tar\.gz$/, ".json")), JSON.stringify({ recordVersion: 2, id: "uptime-kuma", createdAt: "2026-08-24T03:00:00.000Z", checksumSha256: sha(bytes), ...record }));
  }

  /** A deployer that records which data archive it was asked to restore. */
  const recordingDeployer = (paths) => {
    const restoredFrom = [];
    return {
      restoredFrom,
      internals: { readState: async (id) => readFile(path.join(paths.catalogRoot, id, "boxpilot.json"), "utf8").then(JSON.parse).catch(() => null) },
      install: async ({ id }) => { await writeFile(path.join(paths.catalogRoot, id, "boxpilot.json"), JSON.stringify({ id, installed: true })); return { installed: true, id, exposure: "lan", hostPorts: [] }; },
      restoreAppBackup: async ({ id, backup }) => { restoredFrom.push(`${id}/${backup}`); return { restored: true, id, backup }; },
    };
  };

  // R3B3-5: a server rebuilt from an old backup drive found the snapshot there, and looked for each
  // app's data only in its own (empty) store and the mirror it no longer had configured: every app
  // came back empty, with the archives sitting beside the snapshot on the same drive.
  it("takes each app's data from beside a snapshot found on a drive", async () => {
    const { helper, paths } = await fixture({ mounted: false });
    const created = await helper.create({ snapshotId });
    const drive = path.join(paths.rescueRoot, "boxpilot-local-mirror");
    for (const name of [created.artifact, `${created.artifact}.meta.json`]) await writeFile(path.join(drive, "machine-snapshots", name), await readFile(path.join(paths.snapshotRoot, name)));
    await mkdir(path.join(drive, "application-backups", "uptime-kuma"), { recursive: true });
    await writeFile(path.join(drive, "application-backups", "uptime-kuma", "20260816T030000Z.tar.gz"), "app-backup-bytes");
    // The rebuilt server: none of this machine's own snapshots or backups, and the app not installed.
    await rm(paths.snapshotRoot, { recursive: true, force: true });
    await rm(paths.applicationBackupRoot, { recursive: true, force: true });
    await rm(path.join(paths.catalogRoot, "uptime-kuma"), { recursive: true, force: true });

    const { locations } = await helper.discover();
    const found = locations.find((location) => location.root === path.resolve(drive, "machine-snapshots"));
    expect(found).toBeTruthy();
    const described = await helper.describe({ source: "discovered", root: found.root, artifact: created.artifact });
    expect(described.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", newestBackup: "20260816T030000Z.tar.gz", dataAvailable: true, dataLocation: "drive" })]);

    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "discovered", root: found.root, artifact: created.artifact, apps: ["uptime-kuma"] }, { apps });
    expect(result.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", installed: true, dataRestored: true, error: null })]);
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260816T030000Z.tar.gz"]);
    // Copied into this server's own store first, where the deployer restores from.
    expect(await readFile(path.join(paths.applicationBackupRoot, "uptime-kuma", "20260816T030000Z.tar.gz"), "utf8")).toBe("app-backup-bytes");
  });

  // R3B3-8: an app backup's keep-N pruning removed the archive a snapshot restores from.
  // R4B3-4: the stand-in was then the newest archive there was, newer than the snapshot too: the
  // safety copy a failed attempt took of an app installed empty, restored as "its data". Only an
  // archive the snapshot itself lists, taken before it, stands in, in the order it lists them.
  const olderSnapshot = "machine-snapshot-20260820T020000Z-abcdef12.tar.gz";
  async function snapshotListing(paths, backups) {
    await archiveSnapshot(paths.snapshotRoot, olderSnapshot, {
      apps: [{ id: "uptime-kuma", installed: true, projectFiles: 2, backups: backups.length }],
      files: {
        "apps/uptime-kuma/boxpilot.json": JSON.stringify({ id: "uptime-kuma", installed: true, values: {} }),
        "apps/uptime-kuma/.env": "ADMIN_TOKEN=do-not-lose\n",
        "apps/uptime-kuma/backups.json": JSON.stringify({ id: "uptime-kuma", backups: backups.map((artifact) => ({ artifact })) }),
      },
    });
    await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
  }

  it("stands in an older archive the snapshot lists when the one it names is gone, never a newer one, and says which", async () => {
    const { helper, paths } = await fixture();
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    // Listed newest first, as a snapshot lists them; the one dated after the snapshot is never one it saw.
    await snapshotListing(paths, ["20260816T030000Z.tar.gz", "20260825T000000Z.tar.gz", "20260815T030000Z.tar.gz", "20260814T030000Z.tar.gz"]);
    await rm(path.join(store, "20260816T030000Z.tar.gz"));
    for (const name of ["20260825T000000Z.tar.gz", "20260815T030000Z.tar.gz", "20260814T030000Z.tar.gz", "20260817T030000Z.tar.gz", "20260822T010000Z.tar.gz"]) await writeFile(path.join(store, name), name);

    // Only the snapshot's own data (M91: the default is the newest there is, below).
    const described = await helper.describe({ source: "local", artifact: olderSnapshot, dataFrom: "snapshot" });
    expect(described.apps[0]).toMatchObject({ newestBackup: "20260816T030000Z.tar.gz", dataAvailable: true, dataArchive: "20260815T030000Z.tar.gz" });
    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "local", artifact: olderSnapshot, dataFrom: "snapshot" }, { apps });
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260815T030000Z.tar.gz"]);
    const warning = "The data archive this snapshot names, 20260816T030000Z.tar.gz, is no longer there, so its data came from 20260815T030000Z.tar.gz, an older backup the snapshot also lists.";
    expect(result.apps[0]).toMatchObject({ dataRestored: true, error: null, warnings: [warning] });
    expect(result.warnings).toEqual([`uptime-kuma: ${warning}`]);
  });

  it("restores no data when none of the archives the snapshot lists is left, and says so", async () => {
    const { helper, paths } = await fixture();
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    await rm(path.join(store, "20260816T030000Z.tar.gz"));
    // A failed attempt's safety copy of the app as it then was: installed, and empty.
    await writeFile(path.join(store, "20260822T010000Z.tar.gz"), "an empty app");

    const described = await helper.describe({ source: "local", artifact: olderSnapshot, dataFrom: "snapshot" });
    expect(described.apps[0]).toMatchObject({ newestBackup: "20260816T030000Z.tar.gz", dataAvailable: false, dataArchive: null });
    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "local", artifact: olderSnapshot, dataFrom: "snapshot" }, { apps });
    expect(apps.restoredFrom).toEqual([]);
    const warning = "The data archive this snapshot names, 20260816T030000Z.tar.gz, is no longer there, nor is any older one it lists, so the app was installed without its data. A backup taken after the snapshot is not used in its place.";
    expect(result.apps[0]).toMatchObject({ installed: true, dataRestored: false, error: null, warnings: [warning] });
    expect(result.warnings).toEqual([`uptime-kuma: ${warning}`]);
  });

  // M91: with a weekly snapshot, a disk that died on Friday lost up to six days of every app's data,
  // though Thursday's nightly archives were on the backup drive: a restore took only the archive the
  // snapshot named. Now it takes the newest there is, wherever a restore looks, and never a restore's
  // own safety copy, which it knows by its record, not its date.
  it("restores each app's newest data from the backup drive, taken after the snapshot, never a restore's safety copy", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    const drive = path.join(paths.mountRoot, "boxpilot-local-mirror", "application-backups", "uptime-kuma");
    await mkdir(drive, { recursive: true });
    await archiveWithRecord(drive, "20260824T030000Z.tar.gz", "thursday's nightly");
    // Newer still: the safety copy an earlier attempt took of the app as it found it, installed and empty.
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    await archiveWithRecord(store, "20260825T010000Z.tar.gz", "an empty app", { safetyCopy: { restoring: "20260816T030000Z.tar.gz" } });

    const described = await helper.describe({ source: "local", artifact: olderSnapshot });
    expect(described.apps[0]).toMatchObject({ newestBackup: "20260816T030000Z.tar.gz", snapshotArchive: "20260816T030000Z.tar.gz", dataAvailable: true, dataArchive: "20260824T030000Z.tar.gz", dataLocation: "mirror", dataNewer: true });
    // Asked for, the snapshot's own is still there to choose.
    const own = await helper.describe({ source: "local", artifact: olderSnapshot, dataFrom: "snapshot" });
    expect(own.apps[0]).toMatchObject({ dataArchive: "20260816T030000Z.tar.gz", dataLocation: "local", dataNewer: false });

    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260824T030000Z.tar.gz"]);
    expect(result.apps[0]).toMatchObject({ dataRestored: true, dataNewer: true, error: null, warnings: [] });
    // Copied into this server's own store first, where the deployer restores from, with its record.
    expect(await readFile(path.join(store, "20260824T030000Z.tar.gz"), "utf8")).toBe("thursday's nightly");
  });

  it("restores the data of an app first backed up after the snapshot was taken", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, []);
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    await rm(path.join(store, "20260816T030000Z.tar.gz"));
    await archiveWithRecord(store, "20260823T030000Z.tar.gz", "its first backup");
    const described = await helper.describe({ source: "local", artifact: olderSnapshot });
    expect(described.apps[0]).toMatchObject({ newestBackup: null, snapshotArchive: null, dataArchive: "20260823T030000Z.tar.gz", dataNewer: true });
    const apps = recordingDeployer(paths);
    await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260823T030000Z.tar.gz"]);
    // Nor when only the snapshot's own data was asked for.
    expect((await helper.describe({ source: "local", artifact: olderSnapshot, dataFrom: "snapshot" })).apps[0]).toMatchObject({ dataAvailable: false, dataArchive: null });
  });

  // M91 review, finding 1(a): a restore that failed under an earlier release left a safety copy of the
  // app installed empty, dated after the snapshot, whose record has no marker. Retried after upgrading,
  // it was the newest archive there was, and was restored as the app's data, shown green as "newer".
  it("passes over an archive dated after the snapshot whose record cannot say it is the app's data, and says so", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    // An earlier release's safety copy: a record with no recordVersion, and no safetyCopy either.
    await writeFile(path.join(store, "20260825T010000Z.tar.gz"), "an empty app");
    await writeFile(path.join(store, "20260825T010000Z.json"), JSON.stringify({ id: "uptime-kuma", createdAt: "2026-08-25T01:00:00.000Z", checksumSha256: sha("an empty app") }));
    // And one with no record at all.
    await writeFile(path.join(store, "20260826T010000Z.tar.gz"), "who knows");

    const described = await helper.describe({ source: "local", artifact: olderSnapshot });
    expect(described.apps[0]).toMatchObject({ dataArchive: "20260816T030000Z.tar.gz", dataNewer: false, snapshotArchive: "20260816T030000Z.tar.gz" });
    expect(described.apps[0].dataSkipped).toEqual([expect.stringMatching(/^20260826T010000Z\.tar\.gz, taken after the snapshot, has no record/), expect.stringMatching(/^20260825T010000Z\.tar\.gz, taken after the snapshot, was written by an earlier BoxPilot/)]);
    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260816T030000Z.tar.gz"]);
    expect(result.apps[0]).toMatchObject({ dataRestored: true, dataNewer: false, error: null });
    expect(result.apps[0].warnings).toEqual([expect.stringMatching(/earlier BoxPilot.*Its data came from 20260816T030000Z\.tar\.gz instead\. To use one that was passed over, restore it from the app's Backups tab\.$/)]);
  });

  // M91 review, finding 1(b): an app this restore installed but whose data restore failed was backed
  // up empty every night once the database (and its schedules) came back; the drive kept those for
  // good, and each was newer than everything, so every later restore took one.
  it("passes over every backup of an app a snapshot restore installed without its data", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    const refused = { ...recordingDeployer(paths), restoreAppBackup: async () => { throw new Error("Port 3001 is taken"); } };
    const first = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps: refused });
    expect(first.apps[0]).toMatchObject({ installed: true, dataRestored: false });
    // The app's state says when, and from what, it was installed without its data.
    const state = JSON.parse(await readFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), "utf8"));
    expect(state).toMatchObject({ restoredFrom: olderSnapshot, restoredInstalledAt: expect.any(String) });
    expect(state.restoredDataFrom).toBeUndefined();
    // A nightly of the empty app on this server, after that install: its record is this release's
    // (as one written before the marker below was, or one whose marker was lost), so only the app's
    // own state can tell.
    const installed = new Date(state.restoredInstalledAt);
    const stampAt = (ms) => new Date(installed.getTime() + ms).toISOString().replaceAll(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    await archiveWithRecord(store, `${stampAt(3_600_000)}.tar.gz`, "the empty app, nightly");
    // And on the backup drive, the nightly of the same empty app as a later rebuilt server finds it:
    // its record says a snapshot restore installed the app without its data.
    const drive = path.join(paths.mountRoot, "boxpilot-local-mirror", "application-backups", "uptime-kuma");
    await archiveWithRecord(drive, `${stampAt(7_200_000)}.tar.gz`, "the empty app, mirrored", { snapshotRestore: { snapshot: olderSnapshot, installedAt: state.restoredInstalledAt, dataFrom: null } });

    const apps = recordingDeployer(paths);
    const described = await helper.describe({ source: "local", artifact: olderSnapshot }, { apps });
    expect(described.apps[0]).toMatchObject({ dataArchive: "20260816T030000Z.tar.gz", dataNewer: false });
    expect(described.apps[0].dataSkipped).toEqual([expect.stringContaining("installed the app on this server without its data"), expect.stringContaining("installed the app on this server without its data")]);
    const retried = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260816T030000Z.tar.gz"]);
    expect(retried.apps[0]).toMatchObject({ dataRestored: true, dataNewer: false, error: null });

    // On a server rebuilt again, with no state of the app: the drive's record alone still says so.
    await rm(store, { recursive: true, force: true });
    await rm(path.join(paths.catalogRoot, "uptime-kuma"), { recursive: true, force: true });
    await mkdir(path.join(paths.catalogRoot, "uptime-kuma"), { recursive: true });
    const rebuilt = await helper.describe({ source: "local", artifact: olderSnapshot });
    expect(rebuilt.apps[0]).toMatchObject({ dataArchive: null, dataAvailable: false, dataNewer: false });
    expect(rebuilt.apps[0].dataSkipped).toEqual([expect.stringContaining("as a snapshot restore")]);
  });

  // M91 review, finding 2: a damaged newest archive was chosen without its checksum being looked at,
  // and its data restore then failed: the app came back empty though an older nightly was whole.
  it("falls back past a damaged newest archive to the next one, and says which and why", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    const drive = path.join(paths.mountRoot, "boxpilot-local-mirror", "application-backups", "uptime-kuma");
    await archiveWithRecord(drive, "20260824T030000Z.tar.gz", "thursday's nightly");
    await archiveWithRecord(drive, "20260825T030000Z.tar.gz", "friday's nightly");
    await writeFile(path.join(drive, "20260825T030000Z.tar.gz"), "friday's nightly, damaged on the drive");

    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
    expect(apps.restoredFrom).toEqual(["uptime-kuma/20260824T030000Z.tar.gz"]);
    expect(result.apps[0]).toMatchObject({ dataRestored: true, dataNewer: true, error: null });
    expect(result.apps[0].warnings).toEqual([expect.stringMatching(/^20260825T030000Z\.tar\.gz does not match the checksum recorded when it was written.*Its data came from 20260824T030000Z\.tar\.gz instead/)]);

    // Every newer one damaged (the copy the restore made here as well): the snapshot's own, ending
    // where the old behaviour did.
    await writeFile(path.join(drive, "20260824T030000Z.tar.gz"), "thursday's nightly, damaged too");
    await writeFile(path.join(paths.applicationBackupRoot, "uptime-kuma", "20260824T030000Z.tar.gz"), "thursday's nightly, damaged too");
    await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
    const again = recordingDeployer(paths);
    await helper.restore({ source: "local", artifact: olderSnapshot }, { apps: again });
    expect(again.restoredFrom).toEqual(["uptime-kuma/20260816T030000Z.tar.gz"]);
  });

  // U6: a drive (or a store fetched into) that two servers back up to holds both servers' archives,
  // and the newest was whichever server ran last.
  describe("where two servers' backups are", () => {
    const homebox = { id: "a".repeat(32), name: "homebox" };
    const attic = { id: "b".repeat(32), name: "attic" };
    const rebuilt = { id: "c".repeat(32), name: "homebox" };
    const stampServer = async (paths, server) => {
      const file = path.join(paths.snapshotRoot, `${olderSnapshot}.meta.json`);
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), server }));
    };
    const shared = async (server, self = rebuilt) => {
      const made = await fixture({ identity: async () => self });
      await snapshotListing(made.paths, []);
      if (server) await stampServer(made.paths, server);
      await rm(path.join(made.paths.applicationBackupRoot, "uptime-kuma"), { recursive: true, force: true });
      return { ...made, drive: path.join(made.paths.mountRoot, "boxpilot-local-mirror", "application-backups", "uptime-kuma") };
    };

    it("restores the snapshot's server's data onto a new machine, not the other server's newer backup", async () => {
      const { helper, paths, drive } = await shared(homebox);
      await archiveWithRecord(drive, "20260824T030000Z.tar.gz", "homebox's data", { server: homebox });
      await archiveWithRecord(drive, "20260825T030000Z.tar.gz", "attic's data", { server: attic });
      const described = await helper.describe({ source: "local", artifact: olderSnapshot });
      expect(described).toMatchObject({ server: homebox, dataServer: homebox.id, otherServers: [attic] });
      expect(described.apps[0]).toMatchObject({ dataArchive: "20260824T030000Z.tar.gz", dataUnsure: false, dataOthers: [{ ...attic, count: 1, newest: "20260825T030000Z.tar.gz" }] });
      const apps = recordingDeployer(paths);
      const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
      expect(apps.restoredFrom).toEqual(["uptime-kuma/20260824T030000Z.tar.gz"]);
      expect(result.apps[0]).toMatchObject({ dataRestored: true, warnings: [] });
      // What the next backup's record reads to say whose data this server now carries on.
      expect(JSON.parse(await readFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), "utf8")).restoredServer).toEqual(homebox);
    });

    it("restores no data and names the other server when only its backups are there, until it is chosen", async () => {
      const { helper, paths, drive } = await shared(homebox);
      await archiveWithRecord(drive, "20260825T030000Z.tar.gz", "attic's data", { server: attic });
      const apps = recordingDeployer(paths);
      const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
      expect(apps.restoredFrom).toEqual([]);
      expect(result.apps[0].warnings).toEqual(expect.arrayContaining([expect.stringContaining("made by attic (bbbbbbbb)")]));
      await writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
      await helper.restore({ source: "local", artifact: olderSnapshot, dataServer: attic.id }, { apps });
      expect(apps.restoredFrom).toEqual(["uptime-kuma/20260825T030000Z.tar.gz"]);
    });

    it("asks when the snapshot names no server and the backups do", async () => {
      const { helper, paths, drive } = await shared(null);
      await archiveWithRecord(drive, "20260825T030000Z.tar.gz", "attic's data", { server: attic });
      const described = await helper.describe({ source: "local", artifact: olderSnapshot });
      expect(described).toMatchObject({ server: null, dataServer: null, otherServers: [attic] });
      const apps = recordingDeployer(paths);
      const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
      expect(apps.restoredFrom).toEqual([]);
      expect(result.apps[0].warnings).toEqual(expect.arrayContaining([expect.stringContaining("The snapshot does not say which server made it")]));
      expect((await helper.describe({ source: "local", artifact: olderSnapshot, dataServer: attic.id })).apps[0]).toMatchObject({ dataArchive: "20260825T030000Z.tar.gz" });
    });

    it("uses a record without a server as the last resort for a snapshot that names one, and says so", async () => {
      const { helper, paths, drive } = await shared(homebox);
      await archiveWithRecord(drive, "20260818T030000Z.tar.gz", "from before the upgrade");
      await archiveWithRecord(drive, "20260825T030000Z.tar.gz", "nobody's, after the snapshot");
      expect((await helper.describe({ source: "local", artifact: olderSnapshot })).apps[0]).toMatchObject({ dataArchive: "20260818T030000Z.tar.gz", dataUnsure: true, dataSkipped: [expect.stringContaining("does not say which server made it")] });
      const apps = recordingDeployer(paths);
      const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
      expect(apps.restoredFrom).toEqual(["uptime-kuma/20260818T030000Z.tar.gz"]);
      expect(result.apps[0].warnings).toEqual(expect.arrayContaining(["Its data came from 20260818T030000Z.tar.gz, whose record does not say which server made it."]));
    });

    // Linux only: needs /usr/bin/tar.
    it.skipIf(onWindows)("records the server in a new snapshot, and retention leaves another server's snapshots", async () => {
      const { helper, paths } = await fixture({ identity: async () => homebox });
      await mkdir(paths.snapshotRoot, { recursive: true });
      const earlier = (day) => `machine-snapshot-2026010${day}T000000Z-aaaaaaaa.tar.gz`;
      for (const [day, record] of [[1, { server: attic }], [2, {}], [3, { server: homebox }], [4, { server: attic }]]) {
        await writeFile(path.join(paths.snapshotRoot, earlier(day)), "old");
        await writeFile(path.join(paths.snapshotRoot, `${earlier(day)}.meta.json`), JSON.stringify(record));
      }
      const result = await helper.create({ snapshotId });
      expect(result.removedByRetention).toEqual([earlier(2)]);
      const left = (await helper.inspect()).snapshots;
      expect(left.map((entry) => entry.server)).toEqual([homebox, attic, homebox, attic]);
      expect(await helper.describe({ source: "local", artifact: result.artifact })).toMatchObject({ server: homebox });
    });
  });

  // M91 review, finding 3: the folder an archive was found in was taken as the app it is of.
  it("takes an archive in an app's folder only when its record names that app", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    const drive = path.join(paths.mountRoot, "boxpilot-local-mirror", "application-backups", "uptime-kuma");
    await archiveWithRecord(drive, "20260825T030000Z.tar.gz", "another app's data", { id: "vaultwarden" });
    const described = await helper.describe({ source: "local", artifact: olderSnapshot });
    expect(described.apps[0]).toMatchObject({ dataArchive: "20260816T030000Z.tar.gz", dataNewer: false });
    expect(described.apps[0].dataSkipped).toEqual([expect.stringContaining("record names another app (\"vaultwarden\")")]);
  });

  // R5B4-2: an app whose data restore was refused (or that could not be installed) was said only in
  // its own line of the result, which the job's page does not show, and the job read "Completed."
  // in green. Said on the job's warnings too, first, so it reads "Completed with notice".
  it("says on the job which apps were not restored, and why", async () => {
    const { helper, paths } = await fixture();
    await snapshotListing(paths, ["20260816T030000Z.tar.gz"]);
    const refusal = "Uptime Kuma was not restored; nothing was changed. Port 3001 is taken on every address by process node (pid 4242).";
    const apps = { ...recordingDeployer(paths), restoreAppBackup: async () => { throw new Error(refusal); } };
    const result = await helper.restore({ source: "local", artifact: olderSnapshot }, { apps });
    expect(result).toMatchObject({ restored: 1, failed: 1 });
    expect(result.apps[0]).toMatchObject({ installed: true, dataRestored: false, error: refusal });
    expect(result.warnings).toEqual([`uptime-kuma: ${refusal}`]);
  });

  // R4B3-7: for a snapshot loose at the top of a drive, its archives were looked for beside the
  // folder the drive is mounted on: outside the drive, where another drive's archives could be.
  it("takes each app's data from the drive a snapshot lies loose on, never from beside the drive", async () => {
    const { helper, paths } = await fixture({ mounted: false });
    const created = await helper.create({ snapshotId });
    const drive = paths.rescueRoot;
    for (const name of [created.artifact, `${created.artifact}.meta.json`]) await writeFile(path.join(drive, name), await readFile(path.join(paths.snapshotRoot, name)));
    await mkdir(path.join(drive, "application-backups", "uptime-kuma"), { recursive: true });
    await writeFile(path.join(drive, "application-backups", "uptime-kuma", "20260816T030000Z.tar.gz"), "on the drive");
    // Beside the folder the drive is mounted on, outside it.
    await mkdir(path.join(path.dirname(drive), "application-backups", "uptime-kuma"), { recursive: true });
    await writeFile(path.join(path.dirname(drive), "application-backups", "uptime-kuma", "20260816T030000Z.tar.gz"), "outside the drive");
    await rm(paths.snapshotRoot, { recursive: true, force: true });
    await rm(paths.applicationBackupRoot, { recursive: true, force: true });
    await rm(path.join(paths.catalogRoot, "uptime-kuma"), { recursive: true, force: true });

    const { locations } = await helper.discover();
    const found = locations.find((location) => location.root === path.resolve(drive));
    expect(found, `looked for ${drive} in ${locations.map((l) => l.root).join(", ")}`).toBeTruthy();
    const described = await helper.describe({ source: "discovered", root: found.root, artifact: created.artifact });
    expect(described.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", dataAvailable: true, dataLocation: "drive" })]);
    const apps = recordingDeployer(paths);
    const result = await helper.restore({ source: "discovered", root: found.root, artifact: created.artifact, apps: ["uptime-kuma"] }, { apps });
    expect(result.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", dataRestored: true, error: null })]);
    expect(await readFile(path.join(paths.applicationBackupRoot, "uptime-kuma", "20260816T030000Z.tar.gz"), "utf8")).toBe("on the drive");
  });

  it("does not look beside the drive when the drive has no archives for a loose snapshot", async () => {
    const { helper, paths } = await fixture({ mounted: false });
    const created = await helper.create({ snapshotId });
    const drive = paths.rescueRoot;
    for (const name of [created.artifact, `${created.artifact}.meta.json`]) await writeFile(path.join(drive, name), await readFile(path.join(paths.snapshotRoot, name)));
    await mkdir(path.join(path.dirname(drive), "application-backups", "uptime-kuma"), { recursive: true });
    await writeFile(path.join(path.dirname(drive), "application-backups", "uptime-kuma", "20260816T030000Z.tar.gz"), "outside the drive");
    await rm(paths.applicationBackupRoot, { recursive: true, force: true });
    const { locations } = await helper.discover();
    const found = locations.find((location) => location.root === path.resolve(drive));
    const described = await helper.describe({ source: "discovered", root: found.root, artifact: created.artifact });
    expect(described.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", dataAvailable: false, dataLocation: null })]);
  });

  // R3B3-4: only the app.install operation published a tailnet-only app with Tailscale Serve; a
  // snapshot restore called the deployer directly, so Zulip came back "installed" and unreachable.
  it("publishes a tailnet-only app it brings back with Tailscale Serve, as an install does", async () => {
    const { helper, paths } = await fixture();
    const created = await helper.create({ snapshotId });
    const notInstalled = () => writeFile(path.join(paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
    await notInstalled();
    const apps = {
      ...recordingDeployer(paths),
      install: async ({ id }) => {
        await writeFile(path.join(paths.catalogRoot, id, "boxpilot.json"), JSON.stringify({ id, installed: true }));
        return { installed: true, id, name: "Uptime Kuma", exposure: "tailnet", hostPorts: [{ id: "web", host: 3001, protocol: "tcp", exposure: "loopback", tailnet: "serve" }] };
      },
    };
    const serving = JSON.stringify({ Web: { "homebox.tail1234.ts.net:3001": { Handlers: { "/": { Proxy: "http://127.0.0.1:3001" } } } } });
    const run = vi.fn(async (_binary, args) => (args[1] === "status" ? { ok: true, stdout: serving, stderr: "" } : { ok: true, stdout: "", stderr: "" }));
    const operation = hostBackupOperations().find((entry) => entry.id === "host.snapshot.restore");
    const parameters = { source: "local", artifact: created.artifact, apps: ["uptime-kuma"], restoreData: false };
    const result = await operation.run(parameters, { machineSnapshot: helper, apps, run, progress: () => {} });
    expect(run).toHaveBeenCalledWith(expect.stringContaining("tailscale"), ["serve", "--bg", "--yes", "--https=3001", "http://127.0.0.1:3001"], expect.anything());
    expect(result.apps[0]).toMatchObject({ installed: true, error: null, urls: ["https://homebox.tail1234.ts.net:3001"], warnings: [] });
    expect(result.warnings).toBeUndefined();

    // Serve failing leaves the app restored, and the job says how to publish it.
    await notInstalled();
    run.mockImplementation(async (_binary, args) => (args[1] === "--bg" ? { ok: false, stdout: "", stderr: "serve: Tailscale is stopped" } : { ok: true, stdout: "{}", stderr: "" }));
    const again = await operation.run(parameters, { machineSnapshot: helper, apps, run, progress: () => {} });
    expect(again.apps[0]).toMatchObject({ installed: true, error: null });
    expect(again.warnings).toEqual([expect.stringMatching(/^uptime-kuma: Uptime Kuma is installed for your tailnet only, but publishing it with Tailscale Serve failed \(3001: serve: Tailscale is stopped\)\..*choose Publish on the tailnet\.$/)]);
  });
});

/**
 * Finding a snapshot on a drive nobody told BoxPilot about is the whole of disaster recovery: a
 * reinstalled server has no snapshots of its own and no destination configured, because the
 * settings describing the destination were on the disk that died.
 */
describe("finding snapshots on a drive that was just plugged in", () => {
  async function plant(directory, name) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, name), "archive-bytes");
    await writeFile(path.join(directory, `${name}.meta.json`), JSON.stringify({
      sizeBytes: 13, createdAt: "2026-08-20T02:00:00.000Z", checksumSha256: "a".repeat(64), contents: { apps: [{ id: "jellyfin" }, { id: "pi-hole" }] },
    }));
  }

  it("finds one BoxPilot never wrote, and says which drive it is on", async () => {
    const { helper, paths } = await fixture();
    const mirror = path.join(paths.rescueRoot, "boxpilot-local-mirror", "machine-snapshots");
    await plant(mirror, "machine-snapshot-20260820T020000Z-abcdef12.tar.gz");

    const { locations } = await helper.discover();
    const found = locations.find((location) => location.root === path.resolve(mirror));
    expect(found, `looked for ${mirror} in ${locations.map((l) => l.root).join(", ")}`).toBeTruthy();
    expect(found.mount).toMatchObject({ source: "//nas/backups", filesystem: "cifs" });
    // Enough to choose between two snapshots without opening either.
    expect(found.snapshots[0]).toMatchObject({ artifact: "machine-snapshot-20260820T020000Z-abcdef12.tar.gz", apps: 2, sizeBytes: 13 });
  });

  // Linux only: creates symlinks. Everything discovery reads, it reads as root; a link on the drive
  // could name a device or a huge file elsewhere on the server and hang the checksum, or make
  // another folder of this server look like the drive's.
  it.skipIf(onWindows)("does not follow a link on the drive to a folder or a snapshot elsewhere", async () => {
    const { helper, paths } = await fixture();
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), "boxpilot-elsewhere-"));
    await plant(elsewhere, "machine-snapshot-20260820T020000Z-abcdef12.tar.gz");
    await mkdir(paths.rescueRoot, { recursive: true });
    await symlink(elsewhere, path.join(paths.rescueRoot, "machine-snapshots"));
    const mirror = path.join(paths.rescueRoot, "boxpilot-local-mirror", "machine-snapshots");
    await mkdir(mirror, { recursive: true });
    await symlink(path.join(elsewhere, "machine-snapshot-20260820T020000Z-abcdef12.tar.gz"), path.join(mirror, "machine-snapshot-20260821T020000Z-abcdef12.tar.gz"));
    await plant(mirror, "machine-snapshot-20260822T020000Z-abcdef12.tar.gz");
    await symlink("/dev/zero", path.join(mirror, "machine-snapshot-20260822T020000Z-abcdef12.tar.gz.meta.json.tmp"));
    const { locations } = await helper.discover();
    const onDrive = locations.filter((location) => location.root.startsWith(path.resolve(paths.rescueRoot)));
    expect(onDrive.map((location) => location.root)).toEqual([path.resolve(mirror)]);
    expect(onDrive[0].snapshots.map((snapshot) => snapshot.artifact)).toEqual(["machine-snapshot-20260822T020000Z-abcdef12.tar.gz"]);
    await rm(elsewhere, { recursive: true, force: true });
  });

  it("says nothing about a drive that has none", async () => {
    const { helper, paths } = await fixture();
    const { locations } = await helper.discover();
    expect(locations.some((location) => location.root.startsWith(path.resolve(paths.rescueRoot)))).toBe(false);
  });

  it("does not report the local store and the mirror twice", async () => {
    const { helper, paths } = await fixture();
    await plant(paths.snapshotRoot, "machine-snapshot-20260819T020000Z-11111111.tar.gz");
    const { locations } = await helper.discover();
    expect(locations.map((location) => location.root)).not.toContain(path.resolve(paths.snapshotRoot));
  });

  it("probes an idle automounted share, which is a door and not a pseudo filesystem", async () => {
    // BoxPilot's own share mounting uses x-systemd.automount, so an idle share is not in the
    // mount table: an autofs entry stands where it was, and reading the path brings it back.
    // Discovery used findmnt --real, which hides autofs, so it could not see the drives the
    // product itself mounts. Three snapshots on a live NAS reported as none, from idleness alone.
    const { helper, paths } = await fixture();
    await plant(path.join(paths.idleShareRoot, "machine-snapshots"), "machine-snapshot-20260819T010000Z-0ddba11a.tar.gz");
    const { locations } = await helper.discover();
    const found = locations.find((location) => location.mount.target === paths.idleShareRoot);
    expect(found, `expected the autofs mount among ${locations.map((l) => l.mount.target).join(", ")}`).toBeTruthy();
    expect(found.mount.filesystem).toBe("autofs");
    // "systemd-1" is what the kernel calls the door; the owner knows the drive by its path.
    expect(found.mount.source).toBe(paths.idleShareRoot);
    expect(found.snapshots[0].artifact).toBe("machine-snapshot-20260819T010000Z-0ddba11a.tar.gz");
  });

  // Linux only: chmod 000 must make a folder unreadable.
  it.skipIf(onWindows)("tells a drive that did not answer apart from a drive with nothing on it", async () => {
    // A soft network mount mid-hiccup errors the read; the first version reported that as "no
    // snapshots found", which is an invented all-clear delivered to someone mid-rebuild. Seen
    // live: the same CIFS mount answered three snapshots on one read and an error on the one before.
    const { helper, paths } = await fixture();
    const mirror = path.join(paths.rescueRoot, "boxpilot-local-mirror", "machine-snapshots");
    await mkdir(mirror, { recursive: true });
    await chmod(mirror, 0o000);
    try {
      const { locations, unanswered } = await helper.discover();
      expect(locations.some((location) => location.root.startsWith(path.resolve(paths.rescueRoot)))).toBe(false);
      expect(unanswered).toEqual([expect.objectContaining({ source: "//nas/backups", error: "EACCES" })]);
    } finally {
      await chmod(mirror, 0o755);
    }
  });

  it("does not cry unanswered over a drive that merely lacks the folders", async () => {
    const { helper } = await fixture();
    const { unanswered } = await helper.discover();
    expect(unanswered).toEqual([]);
  });

  it("ignores the pseudo filesystems, which are dozens and hold nothing", async () => {
    const { helper } = await fixture();
    const { locations } = await helper.discover();
    expect(locations.some((location) => location.root.startsWith("/run/lock"))).toBe(false);
  });
});

describe("restoring from a discovered drive", () => {
  it("refuses a path the browser made up", async () => {
    const { helper } = await fixture();
    // `root` reaches the server as a string from a page. Only a location this process can find
    // again for itself is allowed — otherwise a chosen path is a way to read any file on the box.
    await expect(helper.internals.resolveDiscovered("/etc", "machine-snapshot-20260820T020000Z-abcdef12.tar.gz"))
      .rejects.toThrow(/no longer mounted|no longer has snapshots/);
  });

  it("refuses an artifact that is not on the drive it names", async () => {
    const { helper, paths } = await fixture();
    const mirror = path.join(paths.rescueRoot, "boxpilot-local-mirror", "machine-snapshots");
    await mkdir(mirror, { recursive: true });
    await writeFile(path.join(mirror, "machine-snapshot-20260820T020000Z-abcdef12.tar.gz"), "archive-bytes");
    await expect(helper.internals.resolveDiscovered(mirror, "machine-snapshot-20260101T000000Z-99999999.tar.gz"))
      .rejects.toThrow(/not on that drive/);
  });

  it("resolves one that is really there", async () => {
    const { helper, paths } = await fixture();
    const mirror = path.join(paths.rescueRoot, "boxpilot-local-mirror", "machine-snapshots");
    await mkdir(mirror, { recursive: true });
    await writeFile(path.join(mirror, "machine-snapshot-20260820T020000Z-abcdef12.tar.gz"), "archive-bytes");
    const resolved = await helper.internals.resolveDiscovered(mirror, "machine-snapshot-20260820T020000Z-abcdef12.tar.gz");
    expect(resolved.artifactPath).toBe(path.join(path.resolve(mirror), "machine-snapshot-20260820T020000Z-abcdef12.tar.gz"));
  });
});

// R2B3-6: tar wrote straight to the snapshot's own name, so a disk that filled part-way left half an
// archive that was listed, mirrored off the box, and took one of the retention slots.
describe("a machine snapshot archive while it is being written", () => {
  const fakeTar = (run, { fail = false } = {}) => {
    const original = run.getMockImplementation();
    const written = [];
    run.mockImplementation(async (binary, args, options) => {
      if (args[0] !== "-czf") return original(binary, args, options);
      written.push(args[1]);
      await writeFile(args[1], fail ? "half an archive" : "a whole archive");
      return fail ? { ok: false, stdout: "", stderr: "tar: Cannot write: No space left on device" } : { ok: true, stdout: "", stderr: "" };
    });
    return written;
  };

  it("leaves nothing behind when it cannot be finished", async () => {
    const { helper, paths, run } = await fixture();
    const written = fakeTar(run, { fail: true });
    await expect(helper.create({ snapshotId })).rejects.toThrow("No space left on device");
    expect(written).toEqual([path.join(paths.snapshotRoot, "machine-snapshot-20260821T020000Z-11111111.tar.gz.partial")]);
    expect(await readdir(paths.snapshotRoot)).toEqual([]);
    expect((await helper.inspect()).snapshots).toEqual([]);
  });

  it("takes its name only once it is whole and described", async () => {
    const { helper, paths, run } = await fixture();
    fakeTar(run);
    const result = await helper.create({ snapshotId });
    expect(result.artifactPath).toBe(path.join(paths.snapshotRoot, "machine-snapshot-20260821T020000Z-11111111.tar.gz"));
    expect(await readFile(result.artifactPath, "utf8")).toBe("a whole archive");
    expect(result.checksumSha256).toBe(createHash("sha256").update("a whole archive").digest("hex"));
    expect((await readdir(paths.snapshotRoot)).sort()).toEqual([result.artifact, `${result.artifact}.meta.json`]);
    expect((await helper.inspect()).snapshots).toEqual([expect.objectContaining({ artifact: result.artifact, checksumSha256: result.checksumSha256 })]);
  });

  // R3B3-7: a power cut during a snapshot or a restore left the half-written archive, the folder it
  // was assembled in and the one a restore unpacked into, for good: an unencrypted copy of the
  // controller database and every app's .env that nothing ever read again.
  it("is swept away when the helper starts after a snapshot or a restore was cut off", async () => {
    const { helper, paths } = await fixture();
    const whole = "machine-snapshot-20260820T020000Z-22222222.tar.gz";
    const cut = "machine-snapshot-20260821T020000Z-11111111.tar.gz";
    const restoreId = "33333333-3333-4333-8333-333333333333";
    for (const [relative, body] of [
      [whole, "a whole archive"], [`${whole}.meta.json`, "{}"],
      [`${cut}.partial`, "half an archive"], [`${cut}.meta.json`, "{}"],
      [`.staging-${snapshotId}/controller/boxpilot.sqlite3`, "sqlite"],
      [`.staging-${snapshotId}/apps/uptime-kuma/.env`, "ADMIN_TOKEN=do-not-lose\n"],
      [`.restore-${restoreId}/apps/uptime-kuma/.env`, "ADMIN_TOKEN=do-not-lose\n"],
      ["restored/20260821T030000Z/system/fstab", "# fstab\n"],
    ]) {
      await mkdir(path.dirname(path.join(paths.snapshotRoot, relative)), { recursive: true });
      await writeFile(path.join(paths.snapshotRoot, relative), body);
    }
    const swept = await helper.sweepInterrupted();
    expect(swept.removed.sort()).toEqual([`.restore-${restoreId}`, `.staging-${snapshotId}`, `${cut}.meta.json`, `${cut}.partial`].sort());
    // A finished snapshot and what a finished restore staged for review stay.
    expect((await readdir(paths.snapshotRoot)).sort()).toEqual([whole, `${whole}.meta.json`, "restored"]);
    await expect(helper.sweepInterrupted()).resolves.toEqual({ removed: [] });
  });
});
// R4B3-2: an archive copied in from the mirror or a drive for a restore was written straight to its
// own name. A restart mid-copy left half an archive there: the restore preferred it (tar: unexpected
// EOF), and the next sync, seeing a different size, copied it over the mirror's whole one.
describe("an app's data archive copied in for a restore", () => {
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const name = "20260816T030000Z.tar.gz";
  const record = name.replace(/\.tar\.gz$/, ".json");

  /** The snapshot, with the app's archive only on the mirror; `mirrored` is what the mirror holds. */
  async function onlyOnTheMirror({ mirrored = "app-backup-bytes", recorded = "app-backup-bytes" } = {}) {
    const harness = await fixture();
    const created = await harness.helper.create({ snapshotId });
    const mirror = path.join(harness.paths.mountRoot, "boxpilot-local-mirror", "application-backups", "uptime-kuma");
    await mkdir(mirror, { recursive: true });
    await writeFile(path.join(mirror, name), mirrored);
    if (recorded !== null) await writeFile(path.join(mirror, record), JSON.stringify({ artifact: name, checksumSha256: sha(recorded), sizeBytes: Buffer.byteLength(recorded) }));
    await rm(path.join(harness.paths.applicationBackupRoot, "uptime-kuma", name));
    await writeFile(path.join(harness.paths.catalogRoot, "uptime-kuma", "boxpilot.json"), JSON.stringify({ id: "uptime-kuma", installed: false }));
    return { ...harness, created, mirror, store: path.join(harness.paths.applicationBackupRoot, "uptime-kuma") };
  }

  /** A deployer that records what the local store held when it was asked to restore. */
  const watchingDeployer = (paths, store) => {
    const seen = [];
    return {
      seen,
      internals: { readState: async (id) => readFile(path.join(paths.catalogRoot, id, "boxpilot.json"), "utf8").then(JSON.parse).catch(() => null) },
      install: async ({ id }) => { await writeFile(path.join(paths.catalogRoot, id, "boxpilot.json"), JSON.stringify({ id, installed: true })); return { installed: true, id }; },
      restoreAppBackup: async ({ backup }) => { seen.push({ backup, store: (await readdir(store)).sort(), bytes: await readFile(path.join(store, backup), "utf8") }); return { restored: true }; },
    };
  };

  it("takes its name only once it matches its record, with the record beside it", async () => {
    const { helper, paths, created, store } = await onlyOnTheMirror();
    const apps = watchingDeployer(paths, store);
    const result = await helper.restore({ source: "local", artifact: created.artifact }, { apps });
    expect(result.apps[0]).toMatchObject({ dataRestored: true, error: null });
    expect(apps.seen).toEqual([{ backup: name, store: [record, name].sort(), bytes: "app-backup-bytes" }]);
  });

  it("refuses a copy that does not match its record, and leaves nothing under the archive's name", async () => {
    const { helper, paths, created, store } = await onlyOnTheMirror({ mirrored: "app-backup" });
    const apps = watchingDeployer(paths, store);
    const result = await helper.restore({ source: "local", artifact: created.artifact }, { apps });
    expect(result.apps[0]).toMatchObject({ installed: true, dataRestored: false, error: `The copy of ${name} does not match the checksum recorded when it was written, so it was not used.` });
    expect(apps.seen).toEqual([]);
    expect(await readdir(store)).toEqual([]);
  });

  it("checks a copy without a record against the original's size", async () => {
    const { helper, paths, created, store } = await onlyOnTheMirror({ recorded: null });
    const apps = watchingDeployer(paths, store);
    const result = await helper.restore({ source: "local", artifact: created.artifact }, { apps });
    expect(result.apps[0]).toMatchObject({ dataRestored: true, error: null });
    expect(apps.seen).toEqual([{ backup: name, store: [name], bytes: "app-backup-bytes" }]);
  });

  // Linux only: creates file symlinks, which need a privilege on Windows.
  it.skipIf(onWindows)("never copies through a link, at the copy's name or as the archive on the mirror", async () => {
    const outside = path.join(os.tmpdir(), `boxpilot-outside-${process.pid}-${Date.now()}`);
    directories.push(outside);
    await mkdir(outside);
    await writeFile(path.join(outside, "victim"), "untouched");

    // A link left where the copy is written goes; what it points at is never written.
    const first = await onlyOnTheMirror();
    await symlink(path.join(outside, "victim"), path.join(first.store, `${name}.partial`));
    const restored = await first.helper.restore({ source: "local", artifact: first.created.artifact }, { apps: watchingDeployer(first.paths, first.store) });
    expect(restored.apps[0]).toMatchObject({ dataRestored: true, error: null });
    expect(await readFile(path.join(outside, "victim"), "utf8")).toBe("untouched");
    expect((await lstat(path.join(first.store, name))).isFile()).toBe(true);

    // An archive on the mirror that is a link to a file elsewhere is not copied in.
    const second = await onlyOnTheMirror();
    await rm(path.join(second.mirror, name));
    await symlink(path.join(outside, "victim"), path.join(second.mirror, name));
    const refused = await second.helper.restore({ source: "local", artifact: second.created.artifact }, { apps: watchingDeployer(second.paths, second.store) });
    expect(refused.apps[0]).toMatchObject({ dataRestored: false, error: expect.stringContaining("is a symbolic link") });
    expect(await readdir(second.store)).toEqual([]);
  });

  it("is swept away when the helper starts after a restart cut the copy off", async () => {
    const { helper, paths } = await fixture();
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    await writeFile(path.join(store, "20260817T030000Z.tar.gz.partial"), "half an archive");
    await writeFile(path.join(store, "notes.partial"), "not an archive this writes");
    const swept = await helper.sweepInterrupted();
    expect(swept.removed).toEqual(["uptime-kuma/20260817T030000Z.tar.gz.partial"]);
    expect((await readdir(store)).sort()).toEqual([name, "notes.partial"]);
  });

  it("never replaces the mirror's copy with a local one that does not match its record", async () => {
    const { helper, paths } = await fixture();
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    const first = await helper.sync();
    const mirrored = path.join(first.destination, "application-backups", "uptime-kuma", name);
    expect(await readFile(mirrored, "utf8")).toBe("app-backup-bytes");
    // Half the archive under its own name, with the record of the whole one.
    await writeFile(path.join(store, name), "app-backup");
    await writeFile(path.join(store, record), JSON.stringify({ artifact: name, checksumSha256: sha("app-backup-bytes") }));
    const second = await helper.sync();
    expect(await readFile(mirrored, "utf8")).toBe("app-backup-bytes");
    expect(second.warnings).toEqual([`application-backups/uptime-kuma/${name} was not copied: it does not match the checksum recorded when it was written, so it may be damaged.`]);
    // Nor one with no record to say it is whole.
    await rm(path.join(store, record));
    const third = await helper.sync();
    expect(await readFile(mirrored, "utf8")).toBe("app-backup-bytes");
    expect(third.warnings).toEqual([`application-backups/uptime-kuma/${name} was not copied: it has no record to check it against, and the copy on the backup drive differs from it.`]);
  });

  // R5B4-7: what a sync left out was said only in its job, and the drive's sync record kept just the
  // counts, so the Off-box tab and Home showed "Last synced ... N files" with nothing amiss.
  it("keeps what a sync left out in the drive's sync record, and clears it once all is copied", async () => {
    const { helper, paths } = await fixture();
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    await helper.sync();
    await writeFile(path.join(store, name), "app-backup");
    await writeFile(path.join(store, record), JSON.stringify({ artifact: name, checksumSha256: sha("app-backup-bytes") }));
    const skipped = await helper.sync();
    const said = `application-backups/uptime-kuma/${name} was not copied: it does not match the checksum recorded when it was written, so it may be damaged.`;
    expect(skipped.warnings).toEqual([said]);
    expect((await helper.inspect()).sync.lastSync).toMatchObject({ completedAt: skipped.completedAt, skippedCount: 1, skipped: [said] });
    await writeFile(path.join(store, name), "app-backup-bytes");
    await helper.sync();
    expect((await helper.inspect()).sync.lastSync).toMatchObject({ skippedCount: 0, skipped: [] });
  });

  it("still copies one that matches its record over a mirror copy that differs", async () => {
    const { helper, paths } = await fixture();
    const store = path.join(paths.applicationBackupRoot, "uptime-kuma");
    const first = await helper.sync();
    const mirrored = path.join(first.destination, "application-backups", "uptime-kuma", name);
    await writeFile(mirrored, "stale");
    await writeFile(path.join(store, record), JSON.stringify({ artifact: name, checksumSha256: sha("app-backup-bytes") }));
    const again = await helper.sync();
    expect(await readFile(mirrored, "utf8")).toBe("app-backup-bytes");
    expect(again.warnings).toBeUndefined();
  });
});

// Sweep 4: a snapshot restore asks the deployer what each app's data archive would start, and the
// data folders its settings name, and refuses before it changes anything when an archive's compose
// file needs allowing and was not, or cannot be allowed at all. The data restore checks again what
// it actually unpacks (app-helper composeGate).
describe("what a snapshot restore's data archives would start", () => {
  const hash = "b".repeat(64);
  const powerful = { id: "uptime-kuma", verbatim: true, reason: "edited", findings: [{ service: "uptime-kuma", setting: "privileged", value: "true", detail: "runs privileged: every device and capability, no confinement - root on this server", system: true }], refusals: [], sha256: hash, sameAsRunning: false, needsAllow: true };
  function reviewing(paths, review, { problems = [] } = {}) {
    const calls = { install: 0, restored: [], reviewed: [], folders: [] };
    return {
      calls,
      internals: { readState: async (id) => readFile(path.join(paths.catalogRoot, id, "boxpilot.json"), "utf8").then(JSON.parse).catch(() => null) },
      reviewArchive: async ({ id, archive }) => { calls.reviewed.push([id, path.basename(archive)]); return review; },
      dataFoldersRefused: async ({ id, values }) => { calls.folders.push([id, values]); return problems; },
      install: async ({ id }) => { calls.install += 1; await writeFile(path.join(paths.catalogRoot, id, "boxpilot.json"), JSON.stringify({ id, installed: true })); return { installed: true, id }; },
      restoreAppBackup: async (parameters) => { calls.restored.push(parameters); return { restored: true }; },
    };
  }
  /** A snapshot of the fixture's app with one data archive, restored onto a server without the app. */
  async function snapshotted() {
    const { helper, paths } = await fixture();
    const created = await helper.create({ snapshotId });
    await rm(path.join(paths.catalogRoot, "uptime-kuma"), { recursive: true, force: true });
    return { helper, paths, artifact: created.artifact };
  }

  it("says, per app, what its data archive would start", async () => {
    const { helper, paths, artifact } = await snapshotted();
    const apps = reviewing(paths, powerful);
    const described = await helper.describe({ source: "local", artifact }, { apps });
    expect(described.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", dataArchive: "20260816T030000Z.tar.gz", compose: powerful })]);
    expect(apps.calls.reviewed).toEqual([["uptime-kuma", "20260816T030000Z.tar.gz"]]);
    // Without a deployer to ask, as before.
    expect((await helper.describe({ source: "local", artifact })).apps[0].compose).toBeUndefined();
  });

  it("refuses before it changes anything when an archive's compose file was not allowed", async () => {
    for (const allowCompose of [null, { "uptime-kuma": "c".repeat(64) }]) {
      const { helper, paths, artifact } = await snapshotted();
      const apps = reviewing(paths, powerful);
      await expect(helper.restore({ source: "local", artifact, apps: ["uptime-kuma"], ...(allowCompose ? { allowCompose } : {}) }, { apps }))
        .rejects.toThrow(`The snapshot was not restored; nothing was changed. uptime-kuma: its data archive's compose file would be started exactly as it was backed up, and gives it more than the catalog does: uptime-kuma: runs privileged: every device and capability, no confinement - root on this server (compose sha256 ${hash}). Allow these settings in the restore dialog`);
      expect(apps.calls.install).toBe(0);
      await expect(stat(path.join(paths.catalogRoot, "uptime-kuma"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("restores with exactly the file allowed, and hands the allowance to the data restore", async () => {
    const { helper, paths, artifact } = await snapshotted();
    const apps = reviewing(paths, powerful);
    const result = await helper.restore({ source: "local", artifact, apps: ["uptime-kuma"], allowCompose: { "uptime-kuma": hash } }, { apps });
    expect(result.apps).toEqual([expect.objectContaining({ id: "uptime-kuma", installed: true, dataRestored: true, error: null })]);
    expect(apps.calls.restored).toEqual([{ id: "uptime-kuma", backup: "20260816T030000Z.tar.gz", allowCompose: hash }]);
  });

  it("refuses what cannot be allowed at all, and data folders an install would refuse", async () => {
    for (const [review, problems, words] of [
      [{ ...powerful, needsAllow: false, findings: [], refusals: ["the file pulls in other compose files, whose settings BoxPilot cannot see from here"] }, [], "uptime-kuma: the file pulls in other compose files"],
      [{ ...powerful, needsAllow: false, findings: [] }, ["Media folder is set to \"/etc\", which points at a protected system location"], "uptime-kuma: its settings point it at data folders an install would refuse: Media folder is set to \"/etc\""],
    ]) {
      const { helper, paths, artifact } = await snapshotted();
      const apps = reviewing(paths, review, { problems });
      await expect(helper.restore({ source: "local", artifact, apps: ["uptime-kuma"], allowCompose: { "uptime-kuma": hash } }, { apps })).rejects.toThrow(words);
      expect(apps.calls.install).toBe(0);
    }
  });

  it("asks nothing of an archive that is written again from the catalog, or of a restore without data", async () => {
    const { helper, paths, artifact } = await snapshotted();
    const apps = reviewing(paths, { ...powerful, verbatim: false, needsAllow: false, sha256: null, findings: [] });
    await helper.restore({ source: "local", artifact, apps: ["uptime-kuma"] }, { apps });
    expect(apps.calls.restored).toEqual([{ id: "uptime-kuma", backup: "20260816T030000Z.tar.gz" }]);
    const again = await snapshotted();
    const without = reviewing(again.paths, powerful);
    await expect(again.helper.restore({ source: "local", artifact: again.artifact, apps: ["uptime-kuma"], restoreData: false }, { apps: without })).resolves.toMatchObject({ restored: 1 });
    expect(without.calls.reviewed).toEqual([]);
  });
});

// M91 (Design #4): every snapshot was listed twice, and nothing said how many apps come back with data.
describe("the snapshots a restore lists", () => {
  it.skipIf(onWindows)("say how many of their apps had a data backup when they were taken", async () => {
    const { helper } = await fixture();
    await helper.create({ snapshotId });
    await helper.sync();
    const { sources } = await helper.sources();
    expect(sources.map((entry) => entry.snapshots.map((snapshot) => ({ apps: snapshot.apps, withData: snapshot.withData })))).toEqual([[{ apps: 1, withData: 1 }], [{ apps: 1, withData: 1 }]]);
  });
});

// M91 (Function #4): a database backup could be made and protected from the browser, never put back.
describe("the database backups a restore can put back", () => {
  const backupId = "22222222-2222-4222-8222-222222222222";
  async function plant(folder, { drill = true, body = "sqlite-bytes", productVersion = undefined } = {}) {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "boxpilot.sqlite3"), body);
    await writeFile(path.join(folder, "manifest.json"), JSON.stringify({ createdAt: "2026-08-20T02:00:00.000Z", checksumSha256: createHash("sha256").update(body).digest("hex"), restoreDrill: { passed: drill }, ...(productVersion === undefined ? {} : { productVersion }) }));
  }

  // M91 review: the release that took a copy is what tells a restore it came from a newer one.
  it("passes on the release a backup's record names, and nothing that is not a version", async () => {
    const { helper, paths } = await fixture();
    await plant(path.join(paths.controllerBackupRoot, backupId), { productVersion: "1.200.0" });
    await plant(path.join(paths.snapshotRoot, "restored", "20260821T020000Z", "controller"), { productVersion: "../../not a version" });
    await expect(helper.databaseSource({ kind: "backup", id: backupId })).resolves.toMatchObject({ productVersion: "1.200.0" });
    await expect(helper.databaseSource({ kind: "snapshot", id: "20260821T020000Z" })).resolves.toMatchObject({ productVersion: null });
    expect((await helper.databaseSources()).copies.find((copy) => copy.kind === "backup")).toMatchObject({ productVersion: "1.200.0" });
  });

  it("lists verified controller backups and the copy each snapshot restore staged, and finds each again by kind and id", async () => {
    const { helper, paths } = await fixture();
    await plant(path.join(paths.controllerBackupRoot, backupId));
    await plant(path.join(paths.controllerBackupRoot, "33333333-3333-4333-8333-333333333333"), { drill: false });
    await plant(path.join(paths.snapshotRoot, "restored", "20260821T020000Z", "controller"));
    const { copies } = await helper.databaseSources();
    expect(copies.map((copy) => `${copy.kind}:${copy.id}`).sort()).toEqual([`backup:${backupId}`, "snapshot:20260821T020000Z"]);
    await expect(helper.databaseSource({ kind: "snapshot", id: "20260821T020000Z" })).resolves.toMatchObject({ file: path.join(paths.snapshotRoot, "restored", "20260821T020000Z", "controller", "boxpilot.sqlite3"), checksumSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(helper.databaseSource({ kind: "backup", id: "33333333-3333-4333-8333-333333333333" })).rejects.toThrow(/no verified record/);
    await expect(helper.databaseSource({ kind: "backup", id: "../../etc" })).rejects.toThrow(/Name a database backup/);
  });

  // B7: the recovery kit says a rebuilt server can put back the copy on its backup drive, and the list left it out.
  it("lists a database backup only the backup drive has, once, and only while the drive is mounted", async () => {
    const { helper, paths } = await fixture();
    const mirror = path.join(paths.mountRoot, "boxpilot-local-mirror", "controller-backups");
    const onlyThere = "44444444-4444-4444-8444-444444444444";
    await plant(path.join(mirror, onlyThere));
    await plant(path.join(mirror, backupId));
    await plant(path.join(paths.controllerBackupRoot, backupId));
    expect((await helper.databaseSources()).copies.map((copy) => copy.id).sort()).toEqual([backupId, onlyThere]);
    await expect(helper.databaseSource({ kind: "backup", id: onlyThere })).resolves.toMatchObject({ file: path.join(mirror, onlyThere, "boxpilot.sqlite3") });
    await expect(helper.databaseSource({ kind: "backup", id: backupId })).resolves.toMatchObject({ file: path.join(paths.controllerBackupRoot, backupId, "boxpilot.sqlite3") });
    const away = await fixture({ mounted: false });
    await plant(path.join(away.paths.mountRoot, "boxpilot-local-mirror", "controller-backups", onlyThere));
    expect((await away.helper.databaseSources()).copies).toEqual([]);
  });

  it.skipIf(onWindows)("never reads a database backup through a link", async () => {
    const { helper, paths } = await fixture();
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), "boxpilot-elsewhere-")); directories.push(elsewhere);
    await plant(elsewhere);
    await mkdir(paths.controllerBackupRoot, { recursive: true });
    await symlink(elsewhere, path.join(paths.controllerBackupRoot, backupId));
    expect((await helper.databaseSources()).copies).toEqual([]);
    await rm(path.join(paths.controllerBackupRoot, backupId));
    await mkdir(path.join(paths.controllerBackupRoot, backupId));
    await symlink(path.join(elsewhere, "boxpilot.sqlite3"), path.join(paths.controllerBackupRoot, backupId, "boxpilot.sqlite3"));
    await writeFile(path.join(paths.controllerBackupRoot, backupId, "manifest.json"), await readFile(path.join(elsewhere, "manifest.json")));
    await expect(helper.databaseSource({ kind: "backup", id: backupId })).rejects.toThrow(/not on this server any more/);
  });
});
