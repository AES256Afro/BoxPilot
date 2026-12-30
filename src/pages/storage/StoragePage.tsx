import { useCallback, useEffect, useState } from "react";
import { onPageRefresh } from "../../shell/refresh";
import { useAutoReconnect } from "../../AutoReconnect";
import type { ViewName } from "../../data";
import { readJson } from "../../http";
import { appFolders, type MapApp, type MapSambaShare } from "../../storageMap";
import { useTailnetHosts } from "../../tailnetHosts";
import { Button, Notice, PageHeader, Tabs, useUrlParam, type Status, type TabItem } from "../../ui";
import DriveFiles, { useFilePlace } from "./DriveFiles";
import DrivesTab from "./DrivesTab";
import FileSharingTab from "./FileSharingTab";
import MountsTab from "./MountsTab";
import SharesTab from "./SharesTab";
import SnapshotsTab from "./SnapshotsTab";
import { driveHealthFrom, gib, healthVerdict, percentUsed, shareableFolders, type DriveHealth, type Forecast, type FsSnapshots, type LastMeasured, type StorageReport, type Usage } from "./types";
import { useNfs, useSamba } from "./useSharing";
import { StorageLead } from "../../looks/StorageLead";
import "./storage.css";

/*
 * Storage (M33.9), rebuilt on the kit in the console's look with every feature the Classic page
 * had. Facts first: whether anything is filling up, then the disks, mounts, shares and free LVM
 * space in mono, then the tabs by what the owner does: the drives BoxPilot mounted and every disk
 * (Drives), folders mounted from a NAS (Shares), this server's own file servers (File sharing),
 * restore points (Snapshots), and where the data lives and how full it is (Mounts). Long forms are
 * sheets; what the page is for is behind the header's info toggle. Opening a drive (ADR-027) puts its
 * files in place of the tabs.
 */

export interface StoragePageProps {
  csrfToken: string;
  /** Who is signed in: the actions a role cannot start are left out (docs/UI-PAGES.md). */
  role?: string;
  onNavigate?: (view: ViewName) => void;
}

/** The overview with every list the tabs read, empty where the answer left one out. */
function asReport(body: Partial<StorageReport> | null): StorageReport {
  const list = <T,>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);
  return {
    devices: list(body?.devices).map((device) => ({ ...device, mountpoints: list(device.mountpoints), mountedBelow: list(device.mountedBelow), holdsVolumeGroups: list(device.holdsVolumeGroups) })),
    mounts: list(body?.mounts),
    fstab: list(body?.fstab),
    volumeGroups: list(body?.volumeGroups).map((group) => ({ ...group, physicalVolumes: list(group.physicalVolumes), logicalVolumes: list(group.logicalVolumes).map((volume) => ({ ...volume, mountpoints: list(volume.mountpoints) })) })),
    snapshots: list(body?.snapshots),
    shares: list(body?.shares),
    tools: { cifs: false, nfs: false, smbclient: false, showmount: false, ...body?.tools },
  };
}

type TabId = "drives" | "shares" | "sharing" | "snapshots" | "mounts";
const tabIds: readonly TabId[] = ["drives", "shares", "sharing", "snapshots", "mounts"];

export default function StoragePage({ csrfToken, role = "owner", onNavigate }: StoragePageProps) {
  const [tab, setTab] = useUrlParam<TabId>("tab", tabIds, "drives");
  const [place, setPlace] = useFilePlace();
  const [report, setReport] = useState<StorageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forecasts, setForecasts] = useState<Forecast[]>([]);
  const [usage, setUsage] = useState<Usage[]>([]);
  const [lastMeasured, setLastMeasured] = useState<LastMeasured | null>(null);
  const [mapApps, setMapApps] = useState<MapApp[]>([]);
  const [fsSnapshots, setFsSnapshots] = useState<FsSnapshots | null>(null);
  const [driveHealth, setDriveHealth] = useState<DriveHealth[]>([]);
  const [sharePrefill, setSharePrefill] = useState<{ name: string; path: string; key: number } | null>(null);
  const tailnetHosts = useTailnetHosts();
  const samba = useSamba(csrfToken);
  const nfs = useNfs();
  const autoReconnect = useAutoReconnect(csrfToken);

  const readOverview = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    // A quiet read (the Drives tab's every fifteen seconds, the tab coming back into view) does not
    // put Check again into its busy state.
    if (!quiet) setLoading(true);
    try {
      const body = await readJson<Partial<StorageReport>>(await fetch("/api/v1/storage/overview"));
      // An answer without the drives and the mounts is not a reading: never an empty, healthy page.
      if (!Array.isArray(body?.devices) || !Array.isArray(body?.mounts)) throw new Error("The storage state came back without its drives and mounts");
      setReport(asReport(body));
      setError(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "The storage state could not be read");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);
  const rereadQuietly = useCallback(() => { void readOverview({ quiet: true }); }, [readOverview]);
  // A drive plugged in while the tab was in the background is there when it comes back.
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") rereadQuietly(); };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [rereadQuietly]);
  // What the map and the forecasts add; each on its own, so one that fails costs only itself.
  const readExtras = useCallback(() => {
    fetch("/api/v1/storage/forecast").then((response) => (response.ok ? response.json() : {})).then((body: { forecasts?: Forecast[]; usage?: Usage[]; lastMeasured?: LastMeasured | null } | null) => {
      setForecasts(Array.isArray(body?.forecasts) ? body.forecasts : []);
      setUsage(Array.isArray(body?.usage) ? body.usage : []);
      setLastMeasured(body?.lastMeasured ?? null);
    }).catch(() => {});
    fetch("/api/v1/catalog?view=summary").then((response) => (response.ok ? response.json() : null)).then((body: { applications?: Parameters<typeof appFolders>[0] } | null) => setMapApps(Array.isArray(body?.applications) ? appFolders(body.applications) : [])).catch(() => {});
    // Each drive's SMART health as the storage scan last read it: the chips on the drives, and a
    // failing drive as the page's verdict however much room it has.
    fetch("/api/v1/inventory").then((response) => (response.ok ? response.json() : null)).then((body: unknown) => setDriveHealth(driveHealthFrom(body))).catch(() => {});
    fetch("/api/v1/operations/storage.fs-snapshots.inspect/inspect").then((response) => (response.ok ? response.json() : null)).then((body: { result?: FsSnapshots } | null) => {
      const result = body?.result;
      setFsSnapshots(result?.supported ? {
        supported: true,
        btrfs: { filesystems: (Array.isArray(result.btrfs?.filesystems) ? result.btrfs.filesystems : []).map((entry) => ({ ...entry, snapshots: Array.isArray(entry.snapshots) ? entry.snapshots : [] })) },
        zfs: { datasets: (Array.isArray(result.zfs?.datasets) ? result.zfs.datasets : []).map((entry) => ({ ...entry, snapshots: Array.isArray(entry.snapshots) ? entry.snapshots : [] })) },
      } : null);
    }).catch(() => {});
  }, []);
  useEffect(() => { void readOverview(); readExtras(); }, [readOverview, readExtras]);

  const { refresh: refreshSamba } = samba;
  const { refresh: refreshNfs } = nfs;
  const { refresh: refreshReconnect } = autoReconnect;
  const readAll = useCallback(({ quiet = false }: { quiet?: boolean } = {}) => {
    readExtras();
    void refreshSamba();
    void refreshNfs();
    void refreshReconnect();
    return readOverview({ quiet });
  }, [readOverview, readExtras, refreshSamba, refreshNfs, refreshReconnect]);
  const refreshAll = useCallback(() => { void readAll(); }, [readAll]);
  // The bar's Refresh is Check again; a job ending anywhere reads the same again, quietly.
  useEffect(() => onPageRefresh({ asked: () => readAll(), job: () => readAll({ quiet: true }) }), [readAll]);

  const mapShares: MapSambaShare[] = samba.state?.config?.shares ?? [];
  const shareHost = samba.state ? (samba.state.config?.scope === "lan" ? samba.state.lanAddress ?? samba.state.tailscaleDnsName : samba.state.tailscaleDnsName ?? samba.state.lanAddress) ?? null : null;

  const disks = (report?.devices ?? []).filter((device) => device.type === "disk");
  const mounts = report?.mounts ?? [];
  const shares = report?.shares ?? [];
  const full = mounts.filter((mount) => (percentUsed(mount.usedBytes, mount.sizeBytes) ?? 0) >= 90);
  const soon = forecasts.filter((forecast) => forecast.daysToFull <= 14).sort((left, right) => left.daysToFull - right.daysToFull);
  const dropped = shares.filter((entry) => !entry.mounted && !entry.automount);
  const unallocated = (report?.volumeGroups ?? []).reduce((sum, group) => sum + group.freeBytes, 0);
  const lvmSnapshots = report?.snapshots?.length ?? 0;
  const fsSnapshotCount = fsSnapshots?.supported ? (fsSnapshots.btrfs?.filesystems ?? []).reduce((sum, entry) => sum + entry.snapshots.length, 0) + (fsSnapshots.zfs?.datasets ?? []).reduce((sum, entry) => sum + entry.snapshots.length, 0) : 0;

  const health = healthVerdict(driveHealth);

  // Never green about something unread (M28.5): no report, no verdict. A drive that is failing comes
  // first: room to spare on a dying disk is not good news.
  const verdict: { status: Status; label: string } = error && !report ? { status: "unknown", label: "Not read" }
    : !report ? { status: "unknown", label: "Reading…" }
      : health?.status === "danger" ? health
        : full.length ? { status: "danger", label: `${full.length} nearly full` }
          : health ? health
            : soon.length ? { status: "warning", label: soon[0].daysToFull <= 0 ? "Full very soon" : `Fills in ~${soon[0].daysToFull} days` }
              : dropped.length ? { status: "warning", label: `${dropped.length} share${dropped.length === 1 ? "" : "s"} not connected` }
                : { status: "good", label: "Room to spare" };

  const sambaStatus: Status | undefined = samba.state?.installed && samba.state.configured && samba.state.running === false ? "warning" : undefined;
  const tabs: Array<TabItem<TabId>> = [
    { id: "drives", label: "Drives", count: report ? disks.length : undefined, status: health?.status, statusLabel: health?.label },
    { id: "shares", label: "Shares", count: report ? shares.length : undefined, status: dropped.length ? "warning" : undefined, statusLabel: dropped.length ? `${dropped.length} not connected` : undefined },
    { id: "sharing", label: "File sharing", count: samba.state || nfs.state ? (samba.state?.config?.shares.length ?? 0) + (nfs.state?.config?.exports.length ?? 0) : undefined, status: sambaStatus, statusLabel: sambaStatus ? "Samba is stopped" : undefined },
    { id: "snapshots", label: "Snapshots", count: report ? lvmSnapshots + fsSnapshotCount : undefined },
    { id: "mounts", label: "Mounts", count: report ? mounts.length : undefined, status: full.length ? "danger" : soon.length ? "warning" : undefined, statusLabel: full.length ? `${full.length} nearly full` : soon.length ? "filling up" : undefined },
  ];

  // Every file name on a drive, whoever owns it: for operators and the owner, as the server has it.
  const mayOpen = role !== "viewer";
  const opened = mayOpen ? place : null;
  const openDrive = mayOpen ? (drive: string) => setPlace({ drive, folder: "", trash: false }) : undefined;
  // Back on the tabs, the address names the one showing again.
  const showPlace = (next: typeof place) => { setPlace(next); if (!next) setTab(tab); };

  const shareFolder = (prefill: { name: string; path: string }) => {
    setSharePrefill({ ...prefill, key: Date.now() });
    setTab("sharing");
  };

  return (
    <div className="storage-page">
      <PageHeader
        title="Storage"
        status={verdict}
        meta={report ? <>
          <b>{disks.length}</b> {disks.length === 1 ? "disk" : "disks"} · <b>{disks.filter((disk) => disk.removable).length}</b> removable · <b>{mounts.length}</b> mounted · <b>{shares.length}</b> {shares.length === 1 ? "network share" : "network shares"} (<b>{shares.filter((entry) => entry.mounted).length}</b> connected) · <b>{gib(unallocated)}</b> unallocated
        </> : undefined}
        actions={<Button variant="ghost" busy={loading && Boolean(report)} onClick={refreshAll}>Check again</Button>}
        about={<>
          <p>The disks in this server and what is mounted from them, folders mounted from a NAS, the folders this server shares with your other devices, and snapshots to roll back to.</p>
          <p>A drive is checked before it is mounted and mounts again at every boot; a missing drive or a NAS that is off never stops the server starting. Format erases everything on a drive, and the system disk is never offered. Mounting a share only connects out: nothing is opened to your LAN.</p>
          <p>To reach shares from your phone or laptop anywhere, install File Browser from Apps, point it at <code>/mnt</code>, and serve it on your tailnet: nothing is exposed on your LAN or the internet.</p>
        </>}
      />

      {error && <Notice tone="danger" live title="The storage state could not be read" action={<Button onClick={refreshAll}>Try again</Button>}>{error}</Notice>}

      {opened ? <DriveFiles csrfToken={csrfToken} role={role} place={opened} onPlace={showPlace} onChanged={refreshAll} /> : <>
      {/* What the look puts above the tabs (M41): the disks to scale, or a glance at the drives. */}
      <StorageLead csrfToken={csrfToken} role={role} report={report} loading={loading} forecasts={forecasts} fsSnapshots={fsSnapshots} sambaShares={mapShares} shareHost={shareHost} autoReconnect={autoReconnect} onTab={setTab} onNavigate={onNavigate} onChanged={refreshAll} />

      <Tabs<TabId> label="Storage" tabs={tabs} value={tab} onChange={setTab}>
        {(current) => {
          if (current === "shares") return <SharesTab csrfToken={csrfToken} role={role} report={report} loading={loading} tailnetHosts={tailnetHosts} onChanged={refreshAll} onOpenDrive={openDrive} />;
          if (current === "sharing") return <FileSharingTab csrfToken={csrfToken} role={role} samba={samba} nfs={nfs} folders={shareableFolders(report)} prefill={sharePrefill} onPrefillUsed={() => setSharePrefill(null)} onChanged={refreshAll} onNavigate={onNavigate} />;
          if (current === "snapshots") return <SnapshotsTab csrfToken={csrfToken} role={role} report={report} loading={loading} fsSnapshots={fsSnapshots} onChanged={refreshAll} />;
          if (current === "mounts") return <MountsTab report={report} loading={loading} forecasts={forecasts} usage={usage} lastMeasured={lastMeasured} mapApps={mapApps} mapShares={mapShares} shareHost={shareHost} />;
          return <DrivesTab csrfToken={csrfToken} role={role} report={report} loading={loading} autoReconnect={autoReconnect} mapApps={mapApps} sambaShares={mapShares} onChanged={refreshAll} onReread={rereadQuietly} onShareFolder={shareFolder} onOpenDrive={openDrive} driveHealth={driveHealth} />;
        }}
      </Tabs>
      </>}
    </div>
  );
}
