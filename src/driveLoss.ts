/**
 * "If this disk died right now" (M61): for each physical disk, what goes with it and where each
 * piece would come back from. Pure: the Storage page hands it the disks with what is mounted on
 * each, the apps' folders, the shares, which apps have a backup, and the copies kept elsewhere.
 *
 * The rules are the ones a rebuild follows. BoxPilot, its database and every app's settings live on
 * the system disk, and so do the apps' own backups (under /var/lib/boxpilot-managed) unless that
 * folder is mounted from elsewhere. An app's data on a drive comes back from its backup, wherever
 * that is kept, as of when it was taken. The system disk comes back from a machine snapshot on the
 * backup drive or from the copy kept off this server. A copy on the dead disk itself counts for
 * nothing. A shared folder's files go with the disk too; BoxPilot keeps no copy of them, so whether
 * they come back is not something it can know.
 */

export interface LossDisk { path: string; model: string | null; mounts: string[] }
export interface LossApp { id: string; name: string; paths: string[] }
export interface LossShare { name: string; path: string }
export interface LossBackup { id: string; name: string; newestAt: string | null }
export interface LossInputs {
  disks: LossDisk[];
  apps: LossApp[];
  shares: LossShare[];
  /** Which apps have a backup and how new; null when it could not be read. */
  backups: LossBackup[] | null;
  /** The copy kept off this server (cloud or SSH): when it was last written, null for none, undefined when that was not read. */
  offBoxAt: string | null | undefined;
  /** The backup drive's mount point, when one is mounted, and when the machine snapshot last went to it (undefined: not read). */
  backupDrive: { target: string; syncedAt: string | null | undefined } | null;
}
export type LossVerdict = "nothing" | "recoverable" | "unknown" | "loses-data";
export interface DiskLoss {
  disk: LossDisk;
  verdict: LossVerdict;
  /** One line per thing that goes, each saying where it would come back from, that it would not, or that it is not known (and why). */
  lines: Array<{ what: string; from: string | null; unknown?: boolean; why?: string }>;
  shares: string[];
}

const appBackupRoot = "/var/lib/boxpilot-managed/backups";
const contains = (base: string, path: string) => base === "/" || path === base || path.startsWith(`${base.replace(/\/+$/, "")}/`);
/** The mount a path lives on: the deepest that contains it. */
function mountOf(path: string, mounts: string[]): string | null {
  return mounts.filter((mount) => contains(mount, path)).sort((a, b) => b.length - a.length)[0] ?? null;
}
const day = (iso: string) => new Date(iso).toLocaleDateString();

export function driveLoss({ disks, apps, shares, backups, offBoxAt, backupDrive }: LossInputs): DiskLoss[] {
  const allMounts = disks.flatMap((disk) => disk.mounts);
  const diskOfPath = (path: string) => {
    const mount = mountOf(path, allMounts);
    return mount ? disks.find((disk) => disk.mounts.includes(mount)) ?? null : null;
  };
  const systemDisk = diskOfPath("/");
  const backupRootDisk = diskOfPath(appBackupRoot);
  const backupDriveDisk = backupDrive ? diskOfPath(backupDrive.target) : null;
  const backupOf = (id: string) => backups?.find((entry) => entry.id === id) ?? null;

  return disks.map((disk) => {
    const lines: DiskLoss["lines"] = [];
    // Where the system disk comes back from, apart from this disk.
    const snapshotElsewhere = backupDrive?.syncedAt && backupDriveDisk !== disk ? `the machine snapshot on the backup drive, from ${day(backupDrive.syncedAt)}` : null;
    const offBox = offBoxAt ? `the copy off this server, from ${day(offBoxAt)}` : null;
    // Neither copy known, and at least one of the two not read: not the same as having none.
    const elsewhere = snapshotElsewhere ?? offBox;
    const unread = !elsewhere && (offBoxAt === undefined || Boolean(backupDrive && backupDriveDisk !== disk && backupDrive.syncedAt === undefined));
    const fromElsewhere = (what: string) => ({ what, from: elsewhere, ...(unread ? { unknown: true, why: "the copies kept off this disk could not be read" } : {}) });
    if (disk === systemDisk) lines.push(fromElsewhere("BoxPilot, its database, and every app's settings and containers"));
    for (const app of apps) {
      const here = app.paths.filter((path) => diskOfPath(path) === disk);
      if (here.length === 0) continue;
      const backup = backupOf(app.id);
      const kept = backup?.newestAt && backupRootDisk !== disk ? `its backup of ${day(backup.newestAt)}`
        : backup?.newestAt && (snapshotElsewhere || offBox) ? `its backup of ${day(backup.newestAt)}, from ${snapshotElsewhere ? "the backup drive" : "the copy off this server"}`
        : null;
      const what = `${app.name}'s data in ${here.join(", ")}`;
      lines.push(backups === null ? { what, from: null, unknown: true } : !kept && backup?.newestAt && unread ? fromElsewhere(what) : { what, from: kept });
    }
    if (disk === backupRootDisk && disk !== systemDisk && backups?.some((entry) => entry.newestAt)) {
      lines.push(fromElsewhere("the apps' backups kept on this server"));
    }
    if (disk === backupDriveDisk) {
      lines.push({ what: "the backup drive and the snapshots on it", from: offBox ? `${offBox}; the apps' own backups stay on the system disk` : "the apps' own backups on the system disk; nothing else holds a second copy" });
    }
    const onDisk = shares.filter((share) => diskOfPath(share.path) === disk);
    // A share that is an app's folder, or inside one, is already said by that app's line.
    const appPaths = apps.flatMap((app) => app.paths.filter((path) => diskOfPath(path) === disk));
    for (const share of onDisk) {
      if (appPaths.some((path) => contains(path, share.path))) continue;
      lines.push({ what: `the files shared as ${share.name} in ${share.path}`, from: null, unknown: true, why: "BoxPilot keeps no copy of a shared folder; only one you keep yourself would bring them back" });
    }
    const verdict: LossVerdict = lines.length === 0 ? "nothing" : lines.some((line) => line.from === null && !line.unknown) ? "loses-data" : lines.some((line) => line.unknown) ? "unknown" : "recoverable";
    return { disk, verdict, lines, shares: onDisk.map((share) => share.name) };
  });
}
