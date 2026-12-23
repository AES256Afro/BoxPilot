import { describe, expect, it } from "vitest";
import { driveLoss, type LossInputs } from "./driveLoss";

/*
 * "If this disk died right now" (M61): a server with the system on one disk, media on a second and
 * the backup drive on a third, and each disk taken away in turn.
 */

const day = (iso: string) => new Date(iso).toLocaleDateString();
const base: LossInputs = {
  disks: [
    { path: "/dev/nvme0n1", model: "System SSD", mounts: ["/", "/boot/efi"] },
    { path: "/dev/sdb", model: "Media HDD", mounts: ["/mnt/media"] },
    { path: "/dev/sdc", model: "Backup USB", mounts: ["/mnt/boxpilot/backup"] },
    { path: "/dev/sdd", model: null, mounts: [] },
  ],
  apps: [
    { id: "jellyfin", name: "Jellyfin", paths: ["/mnt/media/films"] },
    { id: "immich", name: "Immich", paths: ["/mnt/media/photos"] },
  ],
  shares: [{ name: "media", path: "/mnt/media" }, { name: "home", path: "/srv/home" }],
  backups: [{ id: "jellyfin", name: "Jellyfin", newestAt: "2026-12-03T02:00:00Z" }, { id: "immich", name: "Immich", newestAt: null }],
  offBoxAt: null,
  backupDrive: { target: "/mnt/boxpilot/backup", syncedAt: "2026-12-03T04:00:00Z" },
};
const of = (inputs: LossInputs, path: string) => driveLoss(inputs).find((loss) => loss.disk.path === path)!;

describe("if a disk died right now", () => {
  it("says the system disk comes back from the backup drive's snapshot, and that a share's files on it are not BoxPilot's to bring back", () => {
    const rebuilt = { what: "BoxPilot, its database, and every app's settings and containers", from: `the machine snapshot on the backup drive, from ${day("2026-12-03T04:00:00Z")}` };
    expect(of({ ...base, shares: [] }, "/dev/nvme0n1")).toMatchObject({ verdict: "recoverable", lines: [rebuilt], shares: [] });
    const system = of(base, "/dev/nvme0n1");
    // BoxPilot copies no shared folder: whether its files come back depends on a copy it cannot see.
    expect(system.verdict).toBe("unknown");
    expect(system.lines).toEqual([rebuilt, { what: "the files shared as home in /srv/home", from: null, unknown: true, why: "BoxPilot keeps no copy of a shared folder; only one you keep yourself would bring them back" }]);
    expect(system.shares).toEqual(["home"]);
  });

  it("says not known, never lost, when the copies kept elsewhere could not be read", () => {
    const unread = { ...base, shares: [], offBoxAt: undefined, backupDrive: { target: "/mnt/boxpilot/backup", syncedAt: undefined } };
    expect(of(unread, "/dev/nvme0n1")).toMatchObject({ verdict: "unknown", lines: [{ from: null, unknown: true, why: "the copies kept off this disk could not be read" }] });
    // One of the two read and found is enough; both read and empty is a loss.
    expect(of({ ...unread, offBoxAt: "2026-12-02T03:00:00Z" }, "/dev/nvme0n1").verdict).toBe("recoverable");
    expect(of({ ...unread, offBoxAt: null, backupDrive: null }, "/dev/nvme0n1").verdict).toBe("loses-data");
  });

  it("says which app's data on a drive has a backup elsewhere, and which is lost for good", () => {
    const media = of(base, "/dev/sdb");
    expect(media.verdict).toBe("loses-data");
    expect(media.lines).toEqual([
      { what: "Jellyfin's data in /mnt/media/films", from: `its backup of ${day("2026-12-03T02:00:00Z")}` },
      { what: "Immich's data in /mnt/media/photos", from: null },
      expect.objectContaining({ what: "the files shared as media in /mnt/media", unknown: true }),
    ]);
    expect(media.shares).toEqual(["media"]);
    // A share that is an app's own folder is said once, by the app's line.
    const inside = of({ ...base, shares: [{ name: "films", path: "/mnt/media/films" }] }, "/dev/sdb");
    expect(inside.lines.map((line) => line.what)).toEqual(["Jellyfin's data in /mnt/media/films", "Immich's data in /mnt/media/photos"]);
    expect(inside.shares).toEqual(["films"]);
  });

  it("says losing the backup drive leaves only the system disk's own backups, unless a copy is kept off the server", () => {
    expect(of(base, "/dev/sdc").lines).toEqual([{ what: "the backup drive and the snapshots on it", from: "the apps' own backups on the system disk; nothing else holds a second copy" }]);
    const withCloud = of({ ...base, offBoxAt: "2026-12-02T03:00:00Z" }, "/dev/sdc");
    expect(withCloud.lines[0].from).toBe(`the copy off this server, from ${day("2026-12-02T03:00:00Z")}; the apps' own backups stay on the system disk`);
    expect(of(base, "/dev/sdd")).toMatchObject({ verdict: "nothing", lines: [], shares: [] });
  });

  it("does not count a copy kept on the disk that died", () => {
    // The backup drive is a folder on the system disk, not a disk of its own.
    const sameDisk = { ...base, shares: [], disks: [{ ...base.disks[0], mounts: ["/", "/mnt/boxpilot/backup"] }, base.disks[1]] };
    expect(of(sameDisk, "/dev/nvme0n1")).toMatchObject({ verdict: "loses-data", lines: [{ what: "BoxPilot, its database, and every app's settings and containers", from: null }, { what: "the backup drive and the snapshots on it", from: expect.any(String) }] });
    // Nothing synced to the backup drive yet: it holds no snapshot to rebuild from.
    expect(of({ ...base, backupDrive: { target: "/mnt/boxpilot/backup", syncedAt: null } }, "/dev/nvme0n1").verdict).toBe("loses-data");
    // The apps' backups mounted from the media disk die with the data they copy, unless copied elsewhere.
    const backupsOnMedia = { ...base, disks: [base.disks[0], { ...base.disks[1], mounts: ["/mnt/media", "/var/lib/boxpilot-managed/backups"] }], backupDrive: null };
    expect(of(backupsOnMedia, "/dev/sdb").lines).toContainEqual({ what: "Jellyfin's data in /mnt/media/films", from: null });
    expect(of({ ...backupsOnMedia, offBoxAt: "2026-12-02T03:00:00Z" }, "/dev/sdb").lines[0].from).toBe(`its backup of ${day("2026-12-03T02:00:00Z")}, from the copy off this server`);
  });

  it("says unknown, never lost, when which apps have a backup could not be read", () => {
    const media = of({ ...base, backups: null }, "/dev/sdb");
    expect(media.verdict).toBe("unknown");
    expect(media.lines.every((line) => line.unknown && line.from === null)).toBe(true);
  });
});
