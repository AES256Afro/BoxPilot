import { useEffect, useState } from "react";
import { formatBytes } from "../../formatBytes";
import { Button, Field, Notice, Select, Sheet, TextInput, riskOf } from "../../ui";
import type { LiveState, Manifest, ManifestVolume } from "./types";

/*
 * Moving one of an app's folders onto another drive (M64, app.data.move): pick a drive BoxPilot
 * mounted and name a new folder on it. The server stops the app, copies, counts both sides and
 * starts it on the copy; the old folder stays where it is. Only drives in this server that are
 * mounted now are offered, never the backup drive: the server refuses the rest anyway.
 */

const backupDrive = "boxpilot-backup";
const folderPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/;

interface Drive { name: string; mountpoint: string; availableBytes: number | null }
interface Overview { mounts?: Array<{ target: string; availableBytes: number | null }>; fstab?: Array<{ mountpoint: string; managedName: string | null }> }

/** The drives a copy may go onto, from the storage overview. */
function movableDrives(report: Overview | null): Drive[] {
  const mounted = new Map((report?.mounts ?? []).map((mount) => [mount.target, mount.availableBytes]));
  return (report?.fstab ?? [])
    .filter((row): row is { mountpoint: string; managedName: string } => Boolean(row.managedName) && row.managedName !== backupDrive && !row.managedName!.startsWith("share-") && mounted.has(row.mountpoint))
    .map((row) => ({ name: row.managedName, mountpoint: row.mountpoint, availableBytes: mounted.get(row.mountpoint) ?? null }));
}

export interface MoveDataSheetProps {
  manifest: Manifest;
  live: LiveState | null;
  volume: ManifestVolume;
  onSubmit: (choice: { drive: string; folder: string }) => void;
  onCancel: () => void;
}

export function MoveDataSheet({ manifest, live, volume, onSubmit, onCancel }: MoveDataSheetProps) {
  const current = live?.state?.values.volumes?.[volume.id] ?? volume.hostPath ?? "";
  const [drives, setDrives] = useState<Drive[] | null>(null);
  const [drive, setDrive] = useState("");
  const [folder, setFolder] = useState(`${manifest.id}/${volume.id}`);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    fetch("/api/v1/storage/overview").then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status))))).then((report: Overview) => {
      if (!active) return;
      const found = movableDrives(report);
      setDrives(found);
      setDrive((chosen) => chosen || (found[0]?.name ?? ""));
    }).catch(() => { if (active) { setFailed(true); setDrives([]); } });
    return () => { active = false; };
  }, []);

  const picked = drives?.find((entry) => entry.name === drive) ?? null;
  const badFolder = !folderPattern.test(folder) || folder.split("/").some((part) => part === "." || part === "..");
  const ready = Boolean(picked) && !badFolder;
  return (
    <Sheet
      kicker="Move data"
      title={`${manifest.name}: ${volume.label}`}
      onClose={onCancel}
      onSubmit={() => { if (picked && ready) onSubmit({ drive: picked.name, folder }); }}
      footer={<>
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" type="submit" risk={riskOf("app.data.move")} disabled={!ready}>Move the data</Button>
      </>}
    >
      <p className="catalog-form__hint">
        Stops {manifest.name}, copies <code>{current || "its folder"}</code> into a new folder on the drive you pick, counts every file and byte on both sides, then starts {manifest.name} on the copy. The old folder is kept as it is until you remove it. If {manifest.name} does not start on the copy, it goes back to the old folder.
      </p>
      {failed && <Notice tone="danger" title="The drives could not be read">Open Storage to see them, then try again.</Notice>}
      {drives !== null && !failed && drives.length === 0 && (
        <Notice tone="info" title="No drive to move it to">Add and mount a drive under Storage first. The backup drive is not offered: it keeps your backups only.</Notice>
      )}
      {drives !== null && drives.length > 0 && (
        <div className="catalog-form__fields">
          <Field label="Drive" hint={picked?.availableBytes != null ? `${formatBytes(picked.availableBytes)} free at ${picked.mountpoint}` : picked?.mountpoint}>
            <Select value={drive} onValueChange={setDrive} options={drives.map((entry) => ({ value: entry.name, label: entry.name }))} />
          </Field>
          <Field label="New folder" error={badFolder ? "Letters, digits, dots, dashes and underscores, up to four levels deep, starting with a letter or digit." : undefined}
            hint={picked && !badFolder ? <>It will be at <code>{`${picked.mountpoint}/${folder}`}</code>. It must be new or empty.</> : undefined}>
            <TextInput mono value={folder} onValueChange={setFolder} spellCheck={false} autoCapitalize="off" />
          </Field>
        </div>
      )}
    </Sheet>
  );
}
