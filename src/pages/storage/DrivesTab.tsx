import { useEffect, useState, type CSSProperties } from "react";
import { openView } from "../../activityEvents";
import { useOperation } from "../../shell/ApproveDialog";
import { autoReconnectRule, type AutoReconnectControl } from "../../AutoReconnect";
import { BACKUP_MOUNT_NAME, BACKUP_MOUNTPOINT, mountpointFor } from "../../mountpoints";
import { mayServe } from "../../servedFolder";
import type { MapApp, MapSambaShare } from "../../storageMap";
import { Button, Checkbox, EmptyState, Field, KeyValue, Notice, Panel, Sheet, StatusChip, Table, Tag, TextInput, mayStart, type KnownOperation, riskOf, type Status, type TableColumn } from "../../ui";
import { badSectorWords, DriveHealthPanel } from "./DriveHealthPanel";
import { DriveLossPanel } from "./DriveLossPanel";
import { ReconnectSwitch, UsageMeter } from "./parts";
import { checkableFs, diskOfMount, gib, healthChip, managedMounts, nameValid, percentUsed, permissionlessFs, slug, type DeviceRow, type DriveHealth, type MountRow, type StorageReport } from "./types";
import { SelfTestPanel } from "./SelfTestPanel";
import { WeeklyWakePanel } from "./WeeklyWakePanel";

/*
 * Drives (M33.9): the drives BoxPilot mounted, each with its check, its unmount and whether it
 * reconnects by itself when it drops; then every disk and partition, where a new drive is mounted
 * or an empty one formatted. Claiming LVM space the installer left unused is said first, as the one
 * thing here that is an opportunity rather than a fact.
 */

export interface DrivesTabProps {
  csrfToken: string;
  role: string;
  report: StorageReport | null;
  loading: boolean;
  autoReconnect: AutoReconnectControl;
  /** Apps and the folders they mount, for what a check pauses. */
  mapApps: MapApp[];
  /** Samba's shares, for which computers a check disconnects. */
  sambaShares: MapSambaShare[];
  onChanged: () => void;
  /** Reads the drives again, quietly: a drive plugged in shows up without Check again. */
  onReread?: () => void;
  /** "Share on network": open File sharing's Add a share with this folder filled in. */
  onShareFolder: (prefill: { name: string; path: string }) => void;
  /** Each drive's SMART health as the storage scan last read it, by device (/dev/sda). */
  driveHealth?: DriveHealth[];
}

interface MountForm { device: DeviceRow; name: string; readOnly: boolean; appWritable: boolean }

// storage.lvm.extend keeps 32 GiB unallocated for snapshots and does nothing below 256 MiB of real
// growth, so the offer only appears when there is something to claim.
const snapshotReserveBytes = 32 * 1024 ** 3;

const canMount = (device: DeviceRow) => Boolean(!device.protected && device.uuid && device.fstype && device.fstype !== "swap" && device.mountpoints.length === 0 && !device.readOnly);
const canFormat = (device: DeviceRow) => Boolean(!device.protected && device.path && !device.readOnly && ["disk", "part"].includes(device.type ?? "") && device.mountpoints.length === 0);
// A folder the file servers would serve: never one under /mnt/boxpilot, the backup destination.
const dataMountpoint = (device: DeviceRow) => device.mountpoints.find((point) => (point.startsWith("/mnt/") || point.startsWith("/srv/")) && mayServe(point));

/** A filesystem as a person would know it: ext4 “photos”. */
const namedFs = (device: DeviceRow) => `${device.fstype}${device.label ? ` “${device.label}”` : ""}`;

/**
 * What a device holds, for the sentence before it is erased: its own filesystem, or those of the
 * partitions under it (the rows that follow it, deeper, until the next one at its level).
 */
function holdsWords(device: DeviceRow, devices: DeviceRow[]): string {
  if (device.fstype) return `It holds ${namedFs(device)}.`;
  const at = devices.indexOf(device);
  const below: DeviceRow[] = [];
  for (let index = at + 1; at >= 0 && index < devices.length && devices[index].depth > device.depth; index += 1) below.push(devices[index]);
  const held = below.filter((entry) => entry.fstype);
  if (held.length === 0) return "It has no filesystem.";
  return `Its ${held.length === 1 ? "partition holds" : "partitions hold"} ${held.map((entry) => `${namedFs(entry)}${entry.path ? ` (${entry.path})` : ""}`).join(", ")}.`;
}

function filesystemOf(device: DeviceRow) {
  if (device.type === "lvm" && device.volumeGroup) return <>LVM volume <code>{device.volumeGroup}/{device.logicalVolume}</code>{device.fstype ? ` · ${device.fstype}` : ""}</>;
  if (device.fstype === "LVM2_member") return <>LVM physical volume{device.holdsVolumeGroups.length ? <> for <code>{device.holdsVolumeGroups.join(", ")}</code></> : null}</>;
  return <>{device.fstype ?? "—"}{device.label ? ` (${device.label})` : ""}</>;
}

/** How often the drives are read again while this tab shows and nothing is open over it. */
const rereadEveryMs = 15_000;

/** A drive's health chip, or a dash for a disk the storage scan has no reading of. */
function HealthCell({ disk }: { disk: DriveHealth | undefined }) {
  if (!disk) return <span className="storage-dim">—</span>;
  const chip = healthChip(disk);
  return <StatusChip status={chip.status}>{chip.label}</StatusChip>;
}

/** A row red for a failing drive, amber for one to look at. */
const healthRowStatus = (disk: DriveHealth | undefined): Status | undefined => {
  const status = disk ? healthChip(disk).status : undefined;
  return status === "danger" || status === "warning" ? status : undefined;
};

export default function DrivesTab({ csrfToken, role, report, loading, autoReconnect, mapApps, sambaShares, onChanged, onReread, onShareFolder, driveHealth = [] }: DrivesTabProps) {
  const { start, dialog, active } = useOperation(csrfToken, () => onChanged());
  const [form, setForm] = useState<MountForm | null>(null);
  // The device just formatted, whose mount form opens once the drives are read again: its new
  // filesystem and UUID are what Mount needs, and the report from before the format has neither.
  const [mountNext, setMountNext] = useState<string | null>(null);

  const quiet = !form && !active;
  useEffect(() => {
    if (!onReread || !quiet) return undefined;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") onReread(); }, rereadEveryMs);
    return () => window.clearInterval(timer);
  }, [onReread, quiet]);

  const managed = managedMounts(report);
  const drives = (report?.mounts ?? []).flatMap((mount) => { const name = managed.get(mount.target); return name ? [{ name, mount }] : []; });
  const growable = (report?.volumeGroups ?? []).flatMap((group) => group.logicalVolumes.filter((volume) => volume.growable).map((volume) => ({ group, volume }))).filter(({ group }) => group.freeBytes - snapshotReserveBytes >= 256 * 1024 ** 2);
  const devices = report?.devices ?? [];
  // Health is keyed by disk (/dev/sdb); a drive BoxPilot mounted is named by its mount (backup), so
  // each mount is followed down the block tree to the disk it is on.
  const healthBy = new Map(driveHealth.map((disk) => [disk.device, disk]));
  const knownDisks = driveHealth.map((disk) => disk.device);
  const healthOfMount = (mount: MountRow) => { const disk = diskOfMount(report, mount, knownDisks); return disk ? healthBy.get(disk) : undefined; };
  const healthOfDevice = (device: DeviceRow) => (device.type === "disk" && device.path ? healthBy.get(device.path) : undefined);
  const mountsOfDisk = (device: string) => drives.filter(({ mount }) => diskOfMount(report, mount, knownDisks) === device).map(({ mount }) => mount.target);
  const failing = driveHealth.filter((disk) => healthChip(disk).status === "danger");
  // An entry BoxPilot keeps for a drive that is not mounted now: safely removed, switched off, or not yet back.
  const mountedTargets = new Set((report?.mounts ?? []).map((mount) => mount.target));
  const notMounted = [...managed].filter(([target, name]) => target === mountpointFor(name) && !mountedTargets.has(target)).map(([target, name]) => ({ target, name }));

  const may = (operationId: KnownOperation) => mayStart(role, operationId);

  // The check Repair offers after a drop or an unclean unmount, on demand for any drive BoxPilot
  // mounted. The preview names the apps it pauses, since those are what the owner will notice.
  /** The apps whose folders are on the drive, and the shares of it: what a person will notice go. */
  const dependents = (mount: MountRow) => {
    const on = (path: string) => path === mount.target || path.startsWith(`${mount.target}/`);
    const users = mapApps.filter((app) => app.paths.some(on)).map((app) => app.name);
    // A share of a folder on the drive, or of one above it, keeps it busy while a PC has it open.
    const shares = sambaShares.filter((share) => on(share.path) || mount.target.startsWith(`${share.path.replace(/\/+$/, "")}/`)).map((share) => share.name);
    return { users, shares };
  };
  const checkDrive = (name: string, mount: MountRow) => {
    const { users, shares } = dependents(mount);
    const checker = mount.fstype === "exfat" ? "fsck.exfat -n" : mount.fstype === "vfat" ? "fsck.fat -n" : "e2fsck -fn";
    start({
      operationId: "storage.check",
      title: `Check ${mount.target}`,
      parameters: { name },
      preview: <span>{users.length ? `Pauses ${users.join(", ")} while ` : "No app uses it, so nothing is paused while "}<code>{mount.target}</code> is unmounted, runs {checker} on it, then mounts it again{users.length ? " and starts them" : ""}.{shares.length ? ` Computers using the ${shares.join(", ")} share${shares.length === 1 ? "" : "s"} are disconnected for it and reconnect by themselves.` : ""} The check only reads: nothing on the drive is repaired or written.</span>,
    });
  };
  // The preview names what loses the drive (M49): an app writing there would write to the system
  // disk instead, and a share of it stops answering.
  const unmount = (name: string, mount: MountRow) => {
    const { users, shares } = dependents(mount);
    start({
      operationId: "storage.unmount",
      title: `Unmount ${mount.target}`,
      parameters: { name },
      preview: <span>Unmounts <code>{mount.target}</code> and removes its fstab entry. Data on the disk and the empty directory are kept.{users.length ? ` ${users.join(", ")} ${users.length === 1 ? "keeps" : "keep"} data there: stop ${users.length === 1 ? "it" : "them"} first, or ${users.length === 1 ? "it" : "they"} would write to the system disk instead.` : ""}{shares.length ? ` The share${shares.length === 1 ? "" : "s"} ${shares.join(", ")} stop${shares.length === 1 ? "s" : ""} answering until it is mounted again.` : ""}</span>,
    });
  };
  // Before hardware work or carrying a drive away: the entry stays, and the disk is parked so the
  // power can go without an emergency head retract (a USB dock never gets the kernel's own stop).
  const safelyRemove = (name: string, mount: MountRow) => {
    const { users, shares } = dependents(mount);
    start({
      operationId: "storage.safely-remove",
      title: `Safely remove ${mount.target}`,
      parameters: { name },
      preview: <span>{users.length ? <><strong>{users.join(", ")} {users.length === 1 ? "keeps" : "keep"} data there: stop {users.length === 1 ? "it" : "them"} first.</strong> This is refused while an app uses the drive. </> : null}Unmounts <code>{mount.target}</code>, keeps its fstab entry, and puts its disk to sleep with its heads parked. Then the drive can be switched off or unplugged.{shares.length ? ` Computers using the ${shares.join(", ")} share${shares.length === 1 ? " are" : "s are"} disconnected, and see an empty folder until the drive is mounted again.` : ""} It mounts again at the next start, or with Mount again here.</span>,
    });
  };
  const mountAgain = (name: string, target: string) => start({
    operationId: "storage.remount",
    title: `Mount ${target} again`,
    parameters: { name },
    preview: <span>Checks that the drive is connected, then mounts <code>{target}</code> from its fstab entry and checks that it reads. If it is not connected, nothing is changed.</span>,
  });
  const format = (device: DeviceRow) => start({
    operationId: "storage.format",
    title: `Erase and format ${device.path}`,
    parameters: { device: device.path },
    confirmText: device.path ?? "",
    // A formatted drive is not in use until it is mounted: the next step, not a hunt down the table.
    after: may("storage.mount") && device.path ? { label: "Mount it", open: () => { setMountNext(device.path); onChanged(); } } : undefined,
    preview: <span>Erases <code>{device.path}</code> ({gib(device.sizeBytes)}{device.model ? `, ${device.model}` : ""}) and formats it as ext4. {holdsWords(device, report?.devices ?? [])} <strong>Everything on it is destroyed.</strong></span>,
  });
  // A drive with no label of its own (one just formatted) starts with a name rather than an empty
  // box: BoxPilot's backups when nothing is mounted for them yet, else "data", or the first of
  // data2, data3… that no mount has.
  const suggestedName = () => {
    const mounted = new Set((report?.mounts ?? []).map((mount) => mount.target));
    const promised = new Set((report?.fstab ?? []).map((row) => row.mountpoint));
    const free = (name: string) => !mounted.has(mountpointFor(name)) && !promised.has(mountpointFor(name));
    if (report && free(BACKUP_MOUNT_NAME)) return BACKUP_MOUNT_NAME;
    for (let count = 1; count <= 20; count += 1) { const name = count === 1 ? "data" : `data${count}`; if (free(name)) return name; }
    return "";
  };
  const openMount = (device: DeviceRow) => setForm({ device, name: device.label ? slug(device.label) : suggestedName(), readOnly: false, appWritable: permissionlessFs(device.fstype) });
  useEffect(() => {
    if (!mountNext || active || form) return;
    const device = (report?.devices ?? []).find((entry) => entry.path === mountNext);
    if (!device || !canMount(device)) return;
    setMountNext(null);
    openMount(device);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mountNext, report, active, form]);
  const submitMount = () => {
    if (!form || !nameValid(form.name)) return;
    const { device, name, readOnly, appWritable } = form;
    setForm(null);
    start({
      operationId: "storage.mount",
      title: `Mount ${device.path} at ${mountpointFor(name)}`,
      // The drive BoxPilot's backups go to is empty until something is copied: that is on Backups.
      after: name === BACKUP_MOUNT_NAME ? { label: "Copy backups to it", open: () => openView("backups", { tab: "offbox" }) } : undefined,
      parameters: { uuid: device.uuid, name, ...(readOnly ? { readOnly: true } : {}), ...(appWritable && !readOnly ? { appWritable: true } : {}) },
      preview: <span>Mounts <code>{device.path}</code> ({device.fstype ?? "auto"}) at <code>{mountpointFor(name)}</code> with a <code>nofail</code> fstab entry, so a missing disk never blocks boot.{readOnly ? " Read-only." : appWritable ? (permissionlessFs(device.fstype) ? " Owned by your apps user so containers and shares can write to it." : " The top folder is handed to your apps user so containers can write to it.") : ""}</span>,
    });
  };

  const armable = drives.some(({ name, mount }) => mount.target === mountpointFor(name));
  const driveColumns: Array<TableColumn<{ name: string; mount: MountRow }>> = [
    {
      id: "drive", header: "Drive", sortValue: ({ mount }) => mount.target, cell: ({ mount }) => (
        <span className="storage-name">
          <code className="storage-name__main">{mount.target}</code>
          <span className="storage-name__sub">{mount.source} · {mount.fstype}</span>
        </span>
      ),
    },
    { id: "used", header: "Used", sortValue: ({ mount }) => percentUsed(mount.usedBytes, mount.sizeBytes), cell: ({ mount }) => <UsageMeter used={mount.usedBytes} size={mount.sizeBytes} label={mount.target} /> },
    { id: "health", header: "Health", cell: ({ mount }) => <HealthCell disk={healthOfMount(mount)} /> },
    {
      id: "reconnect", header: "If it drops", label: "If it drops", cell: ({ name, mount }) => (mount.target === mountpointFor(name)
        ? <ReconnectSwitch drive={name} control={autoReconnect} canChange={may("storage.remount")} />
        : <span className="storage-dim">—</span>),
    },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "storage-actions-cell", cell: ({ name, mount }) => (
        <span className="storage-actions">
          {may("storage.check") && mount.target === mountpointFor(name) && checkableFs(mount.fstype) && (
            <Button risk={riskOf("storage.check")} aria-label={`Check this drive: ${mount.target}`} onClick={() => checkDrive(name, mount)}>Check</Button>
          )}
          {may("storage.safely-remove") && mount.target === mountpointFor(name) && (
            <Button risk={riskOf("storage.safely-remove")} aria-label={`Safely remove ${mount.target}`} onClick={() => safelyRemove(name, mount)}>Safely remove</Button>
          )}
          {may("storage.unmount") && <Button risk={riskOf("storage.unmount")} aria-label={`Unmount ${mount.target}`} onClick={() => unmount(name, mount)}>Unmount</Button>}
        </span>
      ),
    },
  ];

  const deviceColumns: Array<TableColumn<DeviceRow>> = [
    {
      id: "device", header: "Device", cell: (device) => (
        <span className="storage-device" style={{ "--storage-depth": device.depth } as CSSProperties}>
          <code className="storage-name__main">{device.path}</code>
          {device.model && <span className="storage-name__sub">{device.model}</span>}
          {device.removable && <Tag>removable</Tag>}
          {device.protected && <Tag title={device.protectedReason ?? undefined}>{device.protectedReason === "system disk" ? "system" : "protected"}</Tag>}
          {/* Why it is protected, on the row: the tag's tooltip never reaches a finger. */}
          {device.protected && device.protectedReason && device.protectedReason !== "system disk" && <span className="storage-name__sub storage-device__why">Protected: {device.protectedReason}</span>}
        </span>
      ),
    },
    { id: "size", header: "Size", numeric: true, cell: (device) => gib(device.sizeBytes) },
    { id: "health", header: "Health", cell: (device) => (device.type === "disk" ? <HealthCell disk={healthOfDevice(device)} /> : null) },
    { id: "filesystem", header: "Filesystem", cell: (device) => <span className="storage-wrap">{filesystemOf(device)}</span> },
    {
      id: "mounted", header: "Mounted at", cell: (device) => (device.mountpoints.length
        ? <span className="storage-wrap">{device.mountpoints.map((point) => <code key={point}>{point}</code>)}</span>
        : device.mountedBelow.length ? <span className="storage-dim">holds {device.mountedBelow.join(", ")}</span> : <span className="storage-dim">—</span>),
    },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "storage-actions-cell", cell: (device) => {
        const point = dataMountpoint(device);
        return (
          <span className="storage-actions">
            {may("storage.mount") && canMount(device) && <Button risk={riskOf("storage.mount")} aria-label={`Mount ${device.path}`} onClick={() => openMount(device)}>Mount…</Button>}
            {may("samba.apply") && !device.protected && point && (
              <Button variant="ghost" aria-label={`Share ${point} on the network`} onClick={() => onShareFolder({ name: slug(device.label || point.split("/").filter(Boolean).pop() || "share"), path: point })}>Share…</Button>
            )}
            {may("storage.format") && canFormat(device) && <Button risk={riskOf("storage.format")} aria-label={`Erase and format ${device.path}`} onClick={() => format(device)}>Format</Button>}
          </span>
        );
      },
    },
  ];

  return (
    <>
      {dialog}
      {growable.map(({ group, volume }) => (
        <Notice
          key={volume.path}
          tone="info"
          title={`${gib(group.freeBytes)} of ${group.name ?? "the volume group"} is not in use`}
          action={may("storage.lvm.extend") ? (
            <Button risk={riskOf("storage.lvm.extend")} variant="primary" onClick={() => start({
              operationId: "storage.lvm.extend",
              title: `Grow ${volume.mountpoints[0]} by ${gib(group.freeBytes - snapshotReserveBytes)}`,
              parameters: { path: volume.path },
              preview: <span>Grows the logical volume into the free space of {group.name ?? "its group"} and resizes the {volume.fstype} filesystem while mounted (<code>lvextend -r</code>), keeping <strong>32 GiB</strong> unallocated for snapshots. Existing data is untouched.</span>,
            })}>Use the rest of the disk</Button>
          ) : undefined}
        >
          The volume at <code>{volume.mountpoints[0]}</code> has {gib(volume.sizeBytes)} of the {gib(group.sizeBytes)} group on {group.physicalVolumes.join(", ")}. Claiming the rest is done online: no reboot, nothing erased.
        </Notice>
      ))}

      {failing.map((disk) => {
        const mounts = mountsOfDisk(disk.device);
        const sectors = badSectorWords(disk);
        return (
          <Notice
            key={`failing-${disk.device}`}
            tone="danger"
            title={`${disk.device.replace(/^\/dev\//, "")}${mounts.length ? ` (${mounts.join(", ")})` : ""} is failing`}
            action={may("storage.smart.selftest") ? (
              <Button risk={riskOf("storage.smart.selftest")} onClick={() => start({
                operationId: "storage.smart.selftest",
                title: `Run a short self-test on ${disk.device}`,
                parameters: { device: disk.device, kind: "short" },
                preview: <span>{disk.device} reads a sample of itself in its own firmware, for about two minutes. It keeps working meanwhile, and nothing on it is changed. The result shows under Drive health after the next health check.</span>,
              })}>Run a short self-test</Button>
            ) : undefined}
          >
            {sectors ? `${sectors}` : "Its SMART health says it is failing"}{disk.reason === "asleep" ? ", as read the last time it was awake" : ""}. Copy what you want to keep to another drive now, and plan its replacement: each power cycle is a risk for a disk in this state. Before you switch it off or unplug it, use Safely remove under BoxPilot's drives.
          </Notice>
        );
      })}

      {notMounted.map(({ target, name }) => (
        <Notice
          key={`not-mounted-${target}`}
          tone="info"
          title={`${target} is not mounted`}
          action={may("storage.remount") ? <Button risk={riskOf("storage.remount")} onClick={() => mountAgain(name, target)}>Mount again</Button> : undefined}
        >
          BoxPilot keeps its entry, so it mounts at the next start. If you safely removed it or switched it off, switch it on or plug it in, then mount it again.
        </Notice>
      ))}

      <Panel
        title="BoxPilot's drives"
        count={report ? drives.length : undefined}
        meta={report ? <>mounted by BoxPilot · <b>{drives.filter(({ name }) => autoReconnect.status?.drives[name]).length}</b> reconnect by themselves</> : undefined}
        footer={autoReconnect.status && armable ? <span className="storage-rule">{autoReconnectRule(autoReconnect.status.limits)}</span> : undefined}
      >
        <Table
          caption="Drives BoxPilot mounted"
          columns={driveColumns}
          rows={drives}
          rowKey={({ mount }) => mount.target}
          rowStatus={({ mount }) => ((percentUsed(mount.usedBytes, mount.sizeBytes) ?? 0) >= 90 ? "danger" : healthRowStatus(healthOfMount(mount)))}
          empty={!report
            ? (loading ? "Reading the drives…" : "The drives could not be read.")
            : <EmptyState title="No drive mounted by BoxPilot">Mount one from the disks below: it is checked first and mounts again at every boot, and a missing drive never stops the server starting.</EmptyState>}
        />
      </Panel>

      <WeeklyWakePanel csrfToken={csrfToken} role={role} />

      <SelfTestPanel csrfToken={csrfToken} role={role} disks={driveHealth} onRun={(kind) => start({
        operationId: "storage.smart.selftest",
        title: `Run a ${kind} self-test on every disk`,
        parameters: { device: "all", kind },
        preview: <span>{kind === "short" ? "Each disk reads a sample of itself in its own firmware, for about two minutes." : "Each disk reads the whole of itself in its own firmware, which can take hours on a large disk."} The disks keep working meanwhile, a little slower, and nothing on them is changed. The result shows here after the next health check.</span>,
      })} />

      <Panel
        title="Disks and partitions"
        count={report ? devices.filter((device) => device.type === "disk").length : undefined}
        meta={report ? <><b>{devices.filter((device) => device.type === "disk" && device.removable).length}</b> removable · the system disk is never offered</> : undefined}
      >
        <Table
          caption="Disks, partitions and volumes"
          columns={deviceColumns}
          rows={devices}
          rowKey={(device) => device.path ?? `${device.type}-${device.uuid}`}
          rowStatus={(device) => healthRowStatus(healthOfDevice(device))}
          empty={!report ? (loading ? "Reading block devices…" : "The block devices could not be read.") : "No block devices were listed."}
        />
      </Panel>

      <DriveHealthPanel health={driveHealth} mountsOf={mountsOfDisk} />

      <DriveLossPanel report={report} mapApps={mapApps} sambaShares={sambaShares} />

      {form && (
        <Sheet
          className="storage-sheet"
          kicker="Mount a drive"
          title={form.device.path ?? "Drive"}
          onClose={() => setForm(null)}
          footer={<>
            <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
            <Button variant="primary" risk={riskOf("storage.mount")} disabled={!nameValid(form.name)} onClick={submitMount}>Mount</Button>
          </>}
        >
          <KeyValue items={[
            { id: "fs", label: "Filesystem", value: form.device.fstype ?? "auto", mono: true },
            { id: "size", label: "Size", value: gib(form.device.sizeBytes), mono: true },
            ...(form.device.label ? [{ id: "label", label: "Label", value: form.device.label, mono: true }] : []),
            ...(form.device.model ? [{ id: "model", label: "Model", value: form.device.model }] : []),
          ]} />
          <Field
            label="Mount name"
            // The same shortcut Shares has: Backups' Off-box tab sends the owner here to mount "a NAS or
            // a second drive" for its backups, and only the share's sheet offered the one exact name.
            hint={form.name === BACKUP_MOUNT_NAME
              ? <>Mounts at <code>{BACKUP_MOUNTPOINT}</code>: BoxPilot copies its backups there. A missing drive never blocks boot.</>
              : <>Mounts at <code>{nameValid(form.name) ? mountpointFor(form.name) : "/mnt/<name>"}</code> and again at every boot; a missing drive never blocks it. <Button variant="ghost" className="storage-inline" onClick={() => setForm({ ...form, name: BACKUP_MOUNT_NAME })}>Use this for BoxPilot's backups</Button></>}
            error={form.name && !nameValid(form.name) ? (form.name === "boxpilot" ? "boxpilot is the backup destination's folder." : "Lower case letters, digits and dashes, starting with a letter or digit.") : undefined}
          >
            <TextInput mono placeholder="data" autoComplete="off" value={form.name} onValueChange={(value) => setForm({ ...form, name: value.toLowerCase() })} />
          </Field>
          <Checkbox label="Read-only" checked={form.readOnly} onChange={(checked) => setForm({ ...form, readOnly: checked, appWritable: checked ? false : form.appWritable })} />
          <Checkbox
            label="Writable by my apps"
            description="Hands the drive to your apps' user (1000) so containers and network shares can write to it. Without it an exFAT or NTFS drive is read-only for apps."
            checked={form.appWritable}
            disabled={form.readOnly}
            onChange={(checked) => setForm({ ...form, appWritable: checked })}
          />
        </Sheet>
      )}
    </>
  );
}
