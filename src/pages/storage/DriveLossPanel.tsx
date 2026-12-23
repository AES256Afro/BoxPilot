import { useEffect, useState } from "react";
import { driveLoss, type DiskLoss, type LossBackup } from "../../driveLoss";
import { readJson } from "../../http";
import { BACKUP_MOUNTPOINT } from "../../mountpoints";
import { inspectOperation } from "../../operations";
import type { MapApp, MapSambaShare } from "../../storageMap";
import { Panel, StatusChip, type Status } from "../../ui";
import { diskOfMount, type StorageReport } from "./types";

/*
 * "If this disk died right now" (M61): each disk, what goes with it, and where each piece would
 * come back from. Read from what this tab already has (the disks, the apps' folders, the shares)
 * and three reads of its own: which apps have a backup, the copy off this server, and the backup
 * drive's last machine snapshot. A read that fails is said as unknown, never as "no copy".
 */

const verdictChip: Record<DiskLoss["verdict"], { status: Status; label: string }> = {
  nothing: { status: "neutral", label: "nothing of BoxPilot's" },
  recoverable: { status: "good", label: "comes back" },
  unknown: { status: "unknown", label: "not known" },
  "loses-data": { status: "danger", label: "loses data" },
};

type DestinationAnswer = { lastSync?: { completedAt?: string } | string | null };
const syncedAt = (answer: DestinationAnswer | null) => (typeof answer?.lastSync === "string" ? answer.lastSync : answer?.lastSync?.completedAt ?? null);

export function DriveLossPanel({ report, mapApps, sambaShares }: { report: StorageReport | null; mapApps: MapApp[]; sambaShares: MapSambaShare[] }) {
  const [backups, setBackups] = useState<LossBackup[] | null>(null);
  const [offBoxAt, setOffBoxAt] = useState<string | null | undefined>(undefined);
  const [snapshotAt, setSnapshotAt] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    inspectOperation<{ available?: boolean; apps?: Array<{ id: string; name: string; newestAt: string | null }> }>("app.backup.protection")
      .then(({ result }) => { if (live && result?.available !== false && Array.isArray(result?.apps)) setBackups(result.apps.map((app) => ({ id: app.id, name: app.name, newestAt: app.newestAt ?? null }))); })
      .catch(() => {});
    Promise.all(["/api/v1/settings/cloud-destination", "/api/v1/settings/backup-destination"].map((url) => fetch(url).then((response) => readJson<DestinationAnswer>(response)).catch(() => null)))
      // One place unread and the other empty is still not known.
      .then((answers) => { if (live) setOffBoxAt(answers.map(syncedAt).filter((at): at is string => Boolean(at)).sort().at(-1) ?? (answers.includes(null) ? undefined : null)); });
    inspectOperation<{ sync?: { lastSync?: { completedAt?: string } | null } }>("host.snapshot.inspect")
      .then(({ result }) => { if (live) setSnapshotAt(result?.sync?.lastSync?.completedAt ?? null); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  if (!report) return null;
  const disks = report.devices.filter((device) => device.type === "disk" && device.depth === 0 && device.path).map((device) => ({
    path: device.path as string,
    model: device.model,
    mounts: report.mounts.filter((mount) => diskOfMount(report, mount) === device.path).map((mount) => mount.target),
  }));
  if (disks.length === 0) return null;
  const backupMounted = report.mounts.some((mount) => mount.target === BACKUP_MOUNTPOINT);
  const losses = driveLoss({
    disks,
    apps: mapApps,
    shares: sambaShares,
    backups,
    offBoxAt,
    backupDrive: backupMounted ? { target: BACKUP_MOUNTPOINT, syncedAt: snapshotAt } : null,
  });
  const losing = losses.filter((loss) => loss.verdict === "loses-data").length;
  const unknown = losses.filter((loss) => loss.verdict === "unknown").length;
  return (
    <Panel className="storage-loss" title="If a disk died right now"
      count={losing ? { status: "danger", label: `${losing} would lose data` } : unknown ? { status: "unknown", label: `${unknown} not fully known` } : { status: "good", label: "everything comes back" }}
      meta="what goes with each disk, and where it would come back from">
      <ul className="storage-loss__disks">
        {losses.map((loss) => {
          const chip = verdictChip[loss.verdict];
          return (
            <li key={loss.disk.path} className="storage-loss__disk" data-status={chip.status}>
              <div className="storage-loss__head">
                <strong><code>{loss.disk.path}</code>{loss.disk.model ? ` (${loss.disk.model})` : ""}</strong>
                <StatusChip status={chip.status}>{chip.label}</StatusChip>
              </div>
              {loss.lines.length === 0 ? <p className="storage-dim">Nothing BoxPilot runs or keeps is on it.</p> : (
                <ul className="storage-loss__lines">
                  {loss.lines.map((line) => (
                    <li key={line.what} data-lost={(line.from === null && !line.unknown) || undefined}>
                      <b>{line.what.charAt(0).toUpperCase()}{line.what.slice(1)}</b>: {line.from ? `comes back from ${line.from}.` : line.unknown ? `not known, since ${line.why ?? "which apps have a backup could not be read"}.` : "no copy anywhere else; lost for good."}
                    </li>
                  ))}
                </ul>
              )}
              {loss.shares.length > 0 && <p className="storage-dim">Shares that stop answering until it is replaced: {loss.shares.join(", ")}.</p>}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
