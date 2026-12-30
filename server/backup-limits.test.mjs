/**
 * Which old app backups go, and mostly which never do: the drive's copies are the only ones left when
 * this server's disk fails, and a deletion there cannot be undone.
 */
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onWindows } from "../test/platform.mjs";
import { backupLimitRanges, createBackupLimits, limitProblem, planBackups } from "./backup-limits.mjs";
import { laneFor } from "./helper-lanes.mjs";
import { validateParameters } from "./ops/registry.mjs";
import { registry } from "./ops/index.mjs";

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const self = { id: "a".repeat(32), name: "homebox" };
const other = { id: "b".repeat(32), name: "otherbox" };
const now = Date.parse("2026-12-30T12:00:00.000Z");
/** The archive a nightly backup `daysAgo` days back is written as. */
const nightly = (daysAgo, hour = 3) => `${new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "")}T${String(hour).padStart(2, "0")}0000Z.tar.gz`;
const nights = (from, to, hour) => Array.from({ length: to - from + 1 }, (_, index) => nightly(from + index, hour));

/** A server's store and a mounted drive. `snapshots`: { local: { name: { app: archive } | null }, drive: ... }. */
async function fixture({ mounted = true, snapshots = {}, metas = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "boxpilot-backup-limits-"));
  directories.push(root);
  const roots = { server: path.join(root, "store"), drive: path.join(root, "drive", "boxpilot-local-mirror", "application-backups") };
  const snapshotRoots = { local: path.join(root, "snapshots"), drive: path.join(root, "drive", "boxpilot-local-mirror", "machine-snapshots") };
  for (const folder of [...Object.values(roots), ...Object.values(snapshotRoots)]) await mkdir(folder, { recursive: true });
  for (const [place, held] of Object.entries(snapshots)) for (const name of Object.keys(held)) {
    await writeFile(path.join(snapshotRoots[place], name), `${place}-${name}`);
    if (metas[name]) await writeFile(path.join(snapshotRoots[place], `${name}.meta.json`), JSON.stringify(metas[name]));
  }
  const run = async (_binary, args) => {
    const place = args[1].startsWith(snapshotRoots.local) ? "local" : "drive";
    const named = snapshots[place]?.[path.basename(args[1])];
    if (!named) return { ok: false, stdout: "", stderr: "tar: damaged" };
    const member = args.at(-1);
    if (member === "./manifest.json") return { ok: true, stdout: JSON.stringify({ contents: { apps: Object.keys(named).map((id) => ({ id })) } }), stderr: "" };
    return { ok: true, stdout: JSON.stringify({ backups: [{ artifact: named[member.split("/")[2]] }] }), stderr: "" };
  };
  const add = async (place, id, names, record = {}, bytes = 100) => {
    await mkdir(path.join(roots[place], id), { recursive: true });
    for (const name of names) {
      await writeFile(path.join(roots[place], id, name), "x".repeat(bytes));
      const taken = new Date(name.replace(/^(....)(..)(..)T(..)(..)(..)Z.*$/, "$1-$2-$3T$4:$5:$6Z"));
      await utimes(path.join(roots[place], id, name), taken, taken);
      if (record !== null) await writeFile(path.join(roots[place], id, name.replace(".tar.gz", ".json")), JSON.stringify({ server: self, ...record }));
    }
  };
  const left = async (place, id) => (await readdir(path.join(roots[place], id))).filter((name) => name.endsWith(".tar.gz")).sort().reverse();
  const state = { mounted };
  const options = {
    applicationBackupRoot: roots.server, machineSnapshotRoot: snapshotRoots.local, mountRoot: path.join(root, "drive"),
    file: path.join(root, "limits.json"), usageFile: path.join(root, "usage.json"),
    run, tarBinary: "/fixture/tar", identity: async () => self, now: () => new Date(now),
    mountState: async () => (state.mounted ? { mounted: true, blocker: null } : { mounted: false, blocker: "The drive is not mounted" }),
  };
  return { root, roots, snapshotRoots, add, left, state, options, service: createBackupLimits(options) };
}

describe("which backups a number keeps", () => {
  const archive = (name, extra = {}) => ({ name, bytes: 1, writtenAt: null, kind: "backup", others: false, recorded: true, ...extra });
  const goes = (planned) => planned.filter((entry) => entry.keptBecause === null).map((entry) => entry.name);

  it("keeps the newest of each kind apart, so backups taken before a change do not push the nightly ones out", () => {
    const planned = planBackups([...nights(0, 5).map((name) => archive(name)), ...nights(0, 5, 9).map((name) => archive(name, { kind: "checkpoint" }))], { keep: 4 });
    expect(goes(planned)).toEqual([nightly(4, 9), nightly(4), nightly(5, 9), nightly(5)]);
  });

  it("deletes nothing without a number, and never one of the newest three whatever the number", () => {
    const archives = nights(0, 9).map((name) => archive(name));
    expect(goes(planBackups(archives, { keep: 0 }))).toEqual([]);
    expect(goes(planBackups(archives, { keep: 1 }))).toHaveLength(7);
  });

  it("keeps the backup written last when the clock was behind and its name sorts as the oldest", () => {
    const planned = planBackups([...nights(0, 5).map((name) => archive(name, { writtenAt: 1 })), archive(nightly(400), { writtenAt: 2 })], { keep: 3 });
    expect(goes(planned)).toEqual(nights(3, 5));
  });

  it("does not count backups named for a time still to come, which would push the real newest ones out", () => {
    const ahead = nights(-400, -396);
    const planned = planBackups([...ahead, ...nights(0, 5)].map((name) => archive(name)), { keep: 4, now });
    expect(goes(planned)).toEqual(nights(4, 5));
    expect(planned.filter((entry) => entry.keptBecause === "future").map((entry) => entry.name).sort()).toEqual([...ahead].sort());
  });

  it("keeps one that does not say who made it, once another server's are in the folder", () => {
    const archives = nights(0, 6).map((name) => archive(name, { recorded: false }));
    expect(goes(planBackups(archives, { keep: 3 }))).toHaveLength(4);
    expect(goes(planBackups([...archives, archive(nightly(9), { others: true })], { keep: 3 }))).toEqual([]);
  });
});

describe("holding the limits", () => {
  it("deletes nothing from the drive until a number is set for it", async () => {
    const { service, add, left } = await fixture();
    await add("drive", "jellyfin", nights(0, 40));
    expect(await service.afterCopy()).toEqual({ copies: 0, freedBytes: 0 });
    expect(await left("drive", "jellyfin")).toHaveLength(41);
  });

  it("deletes what the preview named, with the records, and holds the number after each copy", async () => {
    const { service, add, left, roots } = await fixture();
    await add("drive", "jellyfin", nights(0, 9));
    await add("drive", "plex", nights(0, 3));
    const preview = await service.previewLimits({ drive: 5 });
    expect(preview).toMatchObject({ copies: 5, bytes: 500, going: [{ place: "drive", id: "jellyfin", copies: 5, oldestAt: "2026-12-21T03:00:00.000Z", newestAt: "2026-12-25T03:00:00.000Z" }] });
    expect(await left("drive", "jellyfin")).toHaveLength(10);
    expect(await service.setLimits({ drive: 5 })).toMatchObject({ copies: 5, freedBytes: 500 });
    expect(await readdir(path.join(roots.drive, "jellyfin"))).toHaveLength(10);
    expect(await left("drive", "jellyfin")).toEqual(nights(0, 4));
    await add("drive", "jellyfin", [nightly(0, 5)]);
    expect(await service.afterCopy()).toMatchObject({ copies: 1 });
    expect(await left("drive", "jellyfin")).toEqual([nightly(0, 5), ...nights(0, 3)]);
  });

  it("gives one app its own number, and puts it back to the others' when it has none", async () => {
    const { service, add, left } = await fixture();
    for (const id of ["jellyfin", "plex"]) await add("drive", id, nights(0, 9));
    await service.setLimits({ id: "plex", drive: 0, warnGib: 50 });
    await service.setLimits({ drive: 4 });
    expect([(await left("drive", "jellyfin")).length, (await left("drive", "plex")).length]).toEqual([4, 10]);
    expect((await service.usage()).apps.find((app) => app.id === "plex").limits).toEqual({ server: 5, drive: 0, warnGib: 50, own: true });
    await service.setLimits({ id: "plex" });
    expect(await left("drive", "plex")).toHaveLength(4);
  });

  it("keeps a backup that is still on this server, one a snapshot restores from, and another server's", async () => {
    const [kept, old, others] = ["machine-snapshot-20261201T000000Z-abcdef01.tar.gz", "machine-snapshot-20261101T000000Z-abcdef02.tar.gz", "machine-snapshot-20261229T000000Z-abcdef03.tar.gz"];
    const { service, add, left } = await fixture({
      snapshots: { local: { [kept]: { jellyfin: nightly(29) } }, drive: { [old]: { jellyfin: nightly(20) }, [others]: { jellyfin: nightly(21) } } },
      metas: { [others]: { server: other } },
    });
    await add("drive", "jellyfin", nights(0, 30));
    await add("drive", "jellyfin", [nightly(40)], { server: other });
    await add("server", "jellyfin", [nightly(10)]);
    await service.setLimits({ drive: 3 });
    expect(await left("drive", "jellyfin")).toEqual([...nights(0, 2), nightly(10), nightly(20), nightly(29), nightly(40)]);
  });

  it("deletes nothing when a snapshot that may name a backup cannot be read, and says which", async () => {
    const damaged = "machine-snapshot-20261201T000000Z-abcdef01.tar.gz";
    const { service, add, left } = await fixture({ snapshots: { drive: { [damaged]: null } } });
    await add("drive", "jellyfin", nights(0, 9));
    await expect(service.setLimits({ drive: 3 })).rejects.toThrow(`${damaged} could not be read, and an old backup it restores from could be among these, so none was deleted`);
    const lines = [];
    expect((await service.afterCopy({ progress: (line) => lines.push(line) })).error).toContain(damaged);
    expect(lines.join("\n")).toContain("were not all deleted");
    expect(await left("drive", "jellyfin")).toHaveLength(10);
  });

  it("deletes nothing by a limits file that is damaged, and has a backup run keep the most there can be", async () => {
    const { service, add, left, options } = await fixture();
    await add("drive", "jellyfin", nights(0, 9));
    // The last one: an app allowed more than the others must not fall back to their number.
    for (const text of ["{\"all\":{\"drive\":", "null", "[]", "{\"all\":{\"drive\":3}}", JSON.stringify({ all: { drive: 1 }, apps: {} }), JSON.stringify({ all: { drive: 3 }, apps: { jellyfin: { drive: "50" } } })]) {
      await writeFile(options.file, text);
      expect((await service.afterCopy()).error, text).toContain("does not hold backup limits");
      expect(await service.serverKeep("jellyfin"), text).toBe(30);
    }
    expect(await left("drive", "jellyfin")).toHaveLength(10);
    await rm(options.file);
    expect(await service.serverKeep("jellyfin")).toBe(5);
  });

  it("deletes nothing while this server cannot say which one it is", async () => {
    const { add, left, options } = await fixture();
    await add("drive", "jellyfin", nights(0, 9));
    await createBackupLimits({ ...options, identity: async () => { throw new Error("unreadable"); } }).setLimits({ drive: 3 });
    expect(await left("drive", "jellyfin")).toHaveLength(10);
  });

  it.skipIf(onWindows)("never deletes through a link the drive holds", async () => {
    const { service, add, left, roots, root } = await fixture();
    await add("server", "jellyfin", nights(0, 9));
    await rm(path.join(roots.drive), { recursive: true });
    await symlink(roots.server, roots.drive);
    expect((await service.previewLimits({ drive: 3 }).catch((error) => error)).message).toContain("is a link");
    expect((await service.usage()).places.drive).toMatchObject({ answered: false });
    // A link for one app's folder is not that app's folder, and a link with an archive's name is not an archive.
    await rm(roots.drive);
    await mkdir(path.join(roots.drive, "plex"), { recursive: true });
    await symlink(path.join(roots.server, "jellyfin"), path.join(roots.drive, "jellyfin"));
    await writeFile(path.join(root, "outside"), "mine");
    for (const name of nights(0, 9)) await symlink(path.join(root, "outside"), path.join(roots.drive, "plex", name));
    await service.setLimits({ server: 30, drive: 3 });
    expect(await left("server", "jellyfin")).toHaveLength(10);
    expect(await left("drive", "plex")).toHaveLength(10);
    await expect(service.removeOldest({ id: "jellyfin", place: "drive", names: [nightly(9)] })).rejects.toThrow("is a link");
    expect(await readFile(path.join(root, "outside"), "utf8")).toBe("mine");
  });

  it("does not touch the folder under a drive that is not mounted", async () => {
    const { service, add, left, state } = await fixture();
    await add("drive", "jellyfin", nights(0, 9));
    state.mounted = false;
    await service.setLimits({ drive: 3 });
    await expect(service.oldest({ id: "jellyfin", place: "drive" })).rejects.toThrow("The drive is not mounted");
    await expect(service.removeOldest({ id: "jellyfin", place: "drive", names: [nightly(9)] })).rejects.toThrow("The drive is not mounted");
    expect(await left("drive", "jellyfin")).toHaveLength(10);
  });

  it("holds this server's number for the nightly backups, and leaves those taken before a change to their own", async () => {
    const { service, add, left } = await fixture();
    await add("server", "jellyfin", nights(0, 7));
    await add("server", "jellyfin", nights(0, 7, 9), { checkpoint: { reason: "update" } });
    await service.setLimits({ server: 3 });
    expect(await left("server", "jellyfin")).toEqual([...nights(0, 4, 9), ...nights(0, 2)].sort().reverse());
    expect(await service.serverKeep("jellyfin")).toBe(3);
  });
});

describe("deleting the oldest by hand", () => {
  it("lists them oldest first and deletes only the listed ones that may go", async () => {
    const { service, add, left } = await fixture();
    await add("drive", "jellyfin", nights(0, 9));
    const { archives } = await service.oldest({ id: "jellyfin", place: "drive" });
    expect(archives.map((archive) => archive.artifact)).toEqual(nights(0, 9).reverse());
    expect(archives.filter((archive) => archive.keptBecause).map((archive) => archive.artifact)).toEqual(nights(0, 2).reverse());
    const lines = [];
    const result = await service.removeOldest({ id: "jellyfin", place: "drive", names: [nightly(9), nightly(8), nightly(0), nightly(99)], progress: (line) => lines.push(line) });
    expect(result).toMatchObject({ copies: 2, freedBytes: 200, kept: [nightly(0), nightly(99)] });
    expect(lines.join("\n")).toContain(`kept ${nightly(0)}: one of the newest 3`);
    expect(await left("drive", "jellyfin")).toEqual(nights(0, 7));
  });

  it("takes archive names only, from a place it knows", () => {
    const spec = registry.get("app.backups.oldest.delete").parameters;
    const ask = (change) => validateParameters(spec, { id: "jellyfin", place: "drive", names: [nightly(9)], ...change });
    expect(ask({})).toBeNull();
    for (const names of [[], ["../../etc/passwd"], [`../plex/${nightly(9)}`], [`${nightly(9)}\n`], [7]]) expect(ask({ names })).toContain("names");
    for (const change of [{ id: "../plex" }, { id: "" }, { place: "/etc" }]) expect(ask(change)).not.toBeNull();
  });
});

describe("who may do what", () => {
  it("lets an operator read, and only the owner set a limit or delete", () => {
    for (const id of ["app.backups.usage", "app.backups.usage.last", "app.backups.limits.preview", "app.backups.oldest"]) expect(registry.get(id), id).toMatchObject({ readOnly: true, risk: "low", minimumRole: "operator" });
    for (const id of ["app.backups.limits.set", "app.backups.oldest.delete"]) {
      expect(registry.get(id), id).toMatchObject({ risk: "medium", minimumRole: "owner" });
      // Never while a copy to the drive or a backup writes the same folders.
      expect(laneFor(id, { id: "jellyfin" })).toEqual(expect.arrayContaining(laneFor("backup.sync", {})));
    }
  });
});

describe("what the backups take", () => {
  it("measures both places, says what is over its size, and when the drive is full at the rate of the last two weeks", async () => {
    const { service, add, options } = await fixture();
    await add("drive", "jellyfin", nights(0, 27), {}, 1400);
    await add("server", "jellyfin", nights(0, 1), {}, 1400);
    await add("drive", "jellyfin", [nightly(3, 9)], { checkpoint: { reason: "update" } });
    await add("drive", "plex", nights(0, 1), { server: other });
    const usage = await service.usage();
    expect(usage.apps).toHaveLength(1);
    expect(usage.apps[0]).toMatchObject({ id: "jellyfin", server: { copies: 2, bytes: 2800, over: false }, drive: { copies: 28, beforeChange: 1, bytes: 28 * 1400 + 100, over: false } });
    expect(usage.places.drive.addedPerDayBytes).toBe(Math.round((14 * 1400 + 100) / 14));
    expect(usage.places.drive.fullInDays).toBeGreaterThan(0);
    // At its number, an app loses one for each new one, so it does not fill the drive.
    await service.setLimits({ drive: 20 });
    expect((await service.usage()).places.drive).toMatchObject({ addedPerDayBytes: 0, fullInDays: null });
    // A scan reads the last measurement, after a restart too, and not the drive.
    const afterRestart = createBackupLimits({ ...options, mountState: async () => { throw new Error("the drive was asked"); } });
    expect((await afterRestart.lastUsage()).apps[0].drive.copies).toBe(20);
  });

  // Read as "no record", another server's backup would pass for this one's and could be deleted.
  it.skipIf(onWindows || process.getuid?.() === 0)("deletes nothing of an app when a record is there and cannot be read", async () => {
    const { service, add, roots, left } = await fixture();
    await add("drive", "jellyfin", nights(0, 8));
    await add("drive", "jellyfin", [nightly(9)], { server: other });
    await chmod(path.join(roots.drive, "jellyfin", nightly(9).replace(".tar.gz", ".json")), 0o000);
    await expect(service.setLimits({ drive: 3 })).rejects.toThrow("EACCES");
    expect(await left("drive", "jellyfin")).toHaveLength(10);
  });

  it("takes whole numbers in range, and 0 for none where none is allowed", () => {
    expect([limitProblem("server", 5), limitProblem("drive", 0), limitProblem("warnGib", 0), limitProblem("drive", 1000)]).toEqual([null, null, null, null]);
    for (const [name, value] of [["server", 0], ["server", 2], ["server", 31], ["drive", 2], ["drive", -1], ["drive", 3.5], ["drive", Number.NaN], ["warnGib", -1]]) expect(limitProblem(name, value)).toContain("whole number");
    expect(backupLimitRanges.server[0]).toBe(3);
  });
});
