import { useCallback, useEffect, useState } from "react";
import { onPageRefresh } from "../../shell/refresh";
import { behindBackupSchedules, judgeProtection, rebuildVerdict, type AppProtection, type ProtectionVerdict, type ScheduleLike } from "../../backupProtection";
import type { ViewName } from "../../data";
import { readJson } from "../../http";
import { mirrorOperations, offBoxVerdict, offBoxWarning, type OffBoxInputs } from "../../offBox";
import { inspectOperation } from "../../operations";
import { useTailnetHosts } from "../../tailnetHosts";
import { Button, Notice, PageHeader, Tabs, useUrlParam, type Status, type TabItem } from "../../ui";
import AppsTab from "./AppsTab";
import OffBoxTab, { type OffBoxSummary } from "./OffBoxTab";
import PolicyTab from "./PolicyTab";
import { backupPolicy } from "./policy";
import RestoreTab from "./RestoreTab";
import ServerTab from "./ServerTab";
import { ago, nightlySlot, syncedAt, type PendingSettings, type BackupRecord, type CloudSettings, type CloudState, type MachineSnapshotState, type ProtectionState, type RemoteMirrorState, type RemoteSettings, type RestoreReview, type RetentionStatus } from "./types";
import "./backups.css";

/*
 * Backups (M33.9), rebuilt on the kit in the console's look with every feature the Classic page
 * had. Facts first: whether anything is unprotected, a backup has stopped or nothing is copied off
 * this server, then the counts in mono, then the tabs by what the owner does: each app's data
 * (Apps), BoxPilot's database and machine snapshots (This server), copies kept elsewhere (Off-box),
 * and restoring from a snapshot (Restore). Setting a destination is a sheet.
 */

export interface BackupsPageProps {
  csrfToken: string;
  /** Who is signed in: the actions a role cannot start are left out (docs/UI-PAGES.md). */
  role?: string;
  onNavigate?: (view: ViewName) => void;
}

type TabId = "apps" | "server" | "offbox" | "policy" | "restore";
const tabIds: readonly TabId[] = ["apps", "server", "offbox", "policy", "restore"];

const requestJson = async <T,>(url: string, options?: RequestInit): Promise<T> => readJson<T>(await fetch(url, options));
const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The machine-snapshot state, or null unless it has the sync block the page reads. */
function asMachine(value: unknown): MachineSnapshotState | null {
  if (!isObject(value) || !isObject(value.sync) || !isObject(value.sync.mount)) return null;
  const state = value as unknown as MachineSnapshotState;
  return { ...state, snapshots: Array.isArray(state.snapshots) ? state.snapshots : [] };
}

export default function BackupsPage({ csrfToken, role = "owner", onNavigate }: BackupsPageProps) {
  const [tab, setTab] = useUrlParam<TabId>("tab", tabIds, "apps");
  const tailnetHosts = useTailnetHosts();
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backups, setBackups] = useState<BackupRecord[] | null>(null);
  const [newestLocalAt, setNewestLocalAt] = useState<string | null>(null);
  const [protection, setProtection] = useState<ProtectionState | null>(null);
  const [retention, setRetention] = useState<RetentionStatus | null>(null);
  const [machine, setMachine] = useState<MachineSnapshotState | null>(null);
  const [remote, setRemote] = useState<RemoteMirrorState | null>(null);
  const [remoteSettings, setRemoteSettings] = useState<RemoteSettings | null>(null);
  const [cloud, setCloud] = useState<CloudState | null>(null);
  const [cloudSettings, setCloudSettings] = useState<CloudSettings | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [appProtection, setAppProtection] = useState<{ available: boolean; verdicts: ProtectionVerdict[]; installed: string[]; keepPerApp: number | null } | null>(null);
  const [appProtectionError, setAppProtectionError] = useState<string | null>(null);
  const [schedules, setSchedules] = useState<ScheduleLike[]>([]);
  // The policy says "not scheduled" only about schedules it read.
  const [schedulesRead, setSchedulesRead] = useState(false);
  const [restores, setRestores] = useState<RestoreReview[] | null>(null);
  const [pendingSettings, setPendingSettings] = useState<PendingSettings | null>(null);
  const [scheduling, setScheduling] = useState<{ busy: boolean; message: string; failed: boolean } | null>(null);

  // Every read is checked for its shape as well as its status: an answer in an unexpected shape is
  // "not read", said as such, never a crash and never an all-clear.
  const refresh = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    // A quiet read (a job ended somewhere) changes nothing but the facts: Check again does not spin,
    // and what is on screen, an error included, stays until the answer is in.
    if (!quiet) setLoading(true);
    try {
      const [list, protectionState, retentionState, machineState, remoteState, remoteConfig, cloudState, cloudConfig, apps, scheduleList, reviews] = await Promise.all([
        requestJson<{ backups?: BackupRecord[] }>("/api/v1/backups").then(
          (body) => (Array.isArray(body?.backups) ? { ok: true as const, backups: body.backups } : { ok: false as const, error: "The answer held no list of backups." }),
          (requestError: unknown) => ({ ok: false as const, error: messageOf(requestError, "The backups could not be read") })),
        requestJson<ProtectionState>("/api/v1/controller-backup-protection").then((body) => (isObject(body) ? body : null)).catch(() => null),
        requestJson<RetentionStatus>("/api/v1/controller-backup-retention").then((body) => (isObject(body) ? body : null)).catch(() => null),
        inspectOperation<MachineSnapshotState>("host.snapshot.inspect").then((body) => asMachine(body?.result)).catch(() => null),
        inspectOperation<RemoteMirrorState>("backup.remote.inspect").then((body) => (isObject(body?.result) ? body.result : null)).catch(() => null),
        requestJson<RemoteSettings>("/api/v1/settings/backup-destination").then((body) => (isObject(body) ? body : null)).catch(() => null),
        inspectOperation<CloudState>("backup.cloud.inspect").then(
          (body) => (isObject(body?.result) ? { ok: true as const, cloud: body.result } : { ok: false as const, error: "The answer held no cloud state." }),
          (requestError: unknown) => ({ ok: false as const, error: messageOf(requestError, "The cloud destination could not be read") })),
        requestJson<CloudSettings>("/api/v1/settings/cloud-destination").then((body) => (isObject(body) ? body : null)).catch(() => null),
        inspectOperation<{ available: boolean; apps: AppProtection[]; keepPerApp?: number }>("app.backup.protection").then(
          (body) => (isObject(body?.result) && Array.isArray(body.result.apps) ? { ok: true as const, available: Boolean(body.result.available), apps: body.result.apps, keepPerApp: typeof body.result.keepPerApp === "number" ? body.result.keepPerApp : null } : { ok: false as const, error: "The answer held no list of apps." }),
          (requestError: unknown) => ({ ok: false as const, error: messageOf(requestError, "App protection could not be read") })),
        requestJson<{ schedules?: ScheduleLike[] }>("/api/v1/schedules").then((body) => (Array.isArray(body?.schedules) ? body.schedules : null)).catch(() => null),
        inspectOperation<{ restores?: RestoreReview[]; pending?: PendingSettings | null }>("host.snapshot.restores").then((body) => (Array.isArray(body?.result?.restores) ? { restores: body.result.restores, pending: isObject(body.result.pending) ? body.result.pending : null } : null)).catch(() => null),
      ]);
      if (list.ok) {
        setBackups(list.backups.filter((backup) => backup.applicationId === "boxpilot-controller"));
        setNewestLocalAt(list.backups.reduce<string | null>((newest, backup) => (newest === null || backup.createdAt > newest ? backup.createdAt : newest), null));
        setError(null);
      } else {
        setError(list.error);
      }
      setProtection(protectionState);
      setRetention(retentionState);
      setMachine(machineState);
      setRemote(remoteState);
      setRemoteSettings(remoteConfig);
      if (cloudState.ok) { setCloud(cloudState.cloud); setCloudError(null); } else { setCloudError(cloudState.error); }
      setCloudSettings(cloudConfig);
      if (apps.ok) { setAppProtection({ available: apps.available, verdicts: judgeProtection(apps.apps, scheduleList ?? []), installed: apps.apps.map((app) => app.id), keepPerApp: apps.keepPerApp }); setAppProtectionError(null); } else { setAppProtection(null); setAppProtectionError(apps.error); }
      setSchedules(scheduleList ?? []);
      setSchedulesRead(scheduleList !== null);
      setRestores(reviews?.restores ?? null);
      setPendingSettings(reviews?.pending ?? null);
    } finally {
      if (!quiet) setLoading(false);
      setLoaded(true);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  // The bar's Refresh is Check again; a job ending anywhere (Activity, the command bar, a schedule) reads it again quietly.
  useEffect(() => onPageRefresh({ asked: () => refresh(), job: () => refresh({ quiet: true }) }), [refresh]);

  /**
   * Schedule each operation daily, one request each, so a refusal on one does not cost the others;
   * what succeeded is reported rather than assumed.
   */
  const schedule = async (entries: Array<{ label: string; body: Record<string, unknown> }>, done: (created: number) => string) => {
    let created = 0;
    const failures: string[] = [];
    for (const entry of entries) {
      try {
        const response = await fetch("/api/v1/schedules", { method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify(entry.body) });
        if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error ?? "refused");
        created += 1;
      } catch (requestError) {
        failures.push(`${entry.label}: ${messageOf(requestError, "failed")}`);
      }
    }
    setScheduling(failures.length
      ? { busy: false, failed: true, message: `Scheduled ${created} of ${entries.length}. ${failures.join("; ")}` }
      : { busy: false, failed: false, message: done(created) });
    await refresh();
  };
  // Nightly backups in a fixed 02:00-03:59 window, spaced so a dozen apps do not all stop at once.
  const protectNightly = (targets: ProtectionVerdict[]) => {
    setScheduling({ busy: true, failed: false, message: "Setting up nightly backups…" });
    void schedule(
      targets.map((target, index) => ({ label: target.name, body: { operationId: "app.backup", parameters: { id: target.id }, frequency: "daily", ...nightlySlot(index, targets.length) } })),
      (created) => `Scheduled nightly backups for ${created} app${created === 1 ? "" : "s"}. The first runs tonight.`,
    );
  };
  // The second copy from 04:15, after the app backups above have finished writing.
  const mirrorNightly = (operations: string[]) => {
    setScheduling({ busy: true, failed: false, message: "Scheduling the nightly second copy…" });
    void schedule(
      operations.map((operationId, index) => ({ label: operationId, body: { operationId, parameters: {}, frequency: "daily", minute: 15, hour: (4 + index) % 24 } })),
      () => "Nightly second copy scheduled. The first runs tonight.",
    );
  };

  const inputs: OffBoxInputs = {
    cloud: { configured: Boolean(cloudSettings?.destination), lastSyncAt: syncedAt(cloudSettings?.lastSync) },
    ssh: { configured: Boolean(remoteSettings?.destination), lastSyncAt: syncedAt(remoteSettings?.lastSync) },
    drive: { configured: machine?.sync.mount.mounted ?? false, lastSyncAt: machine?.sync.lastSync?.completedAt ?? null, skipped: machine?.sync.lastSync?.skippedCount ?? 0 },
  };
  const wanted = mirrorOperations(inputs);
  const offVerdict = offBoxVerdict(inputs, { newestLocalBackupAt: newestLocalAt });
  // "Only on this server" is a claim about all three destinations: with one of them unread and none
  // of the others set up, it is not known, and is said as not known.
  const offBoxUnknown = loaded && wanted.length === 0 && (machine === null || cloudSettings === null || remoteSettings === null);
  const summary: OffBoxSummary | null = loaded && !offBoxUnknown ? {
    verdict: offVerdict,
    warning: offBoxWarning(offVerdict),
    wanted,
    scheduled: wanted.length > 0 && wanted.every((operationId) => schedules.some((entry) => entry.operationId === operationId && entry.enabled !== false)),
  } : null;
  const behind = behindBackupSchedules(schedules);
  const verdicts = appProtection?.verdicts ?? [];
  const never = verdicts.filter((verdict) => verdict.state === "never");
  const stale = verdicts.filter((verdict) => verdict.state === "stale");
  // What a rebuild starts from: a machine snapshot that holds every installed app, and a database backup.
  const rebuild = rebuildVerdict({
    snapshots: machine?.snapshots ?? null,
    installedAppIds: appProtection?.available ? appProtection.installed : null,
    databaseBackupsAt: backups ? backups.map((entry) => entry.createdAt) : null,
  });

  // Never green about something unread (M28.5): unknown protection is said as unknown.
  const verdict: { status: Status; label: string } = !loaded ? { status: "unknown", label: "Reading…" }
    : behind.length ? { status: "danger", label: `${behind.length} backup${behind.length === 1 ? "" : "s"} stopped running` }
      : never.length ? { status: "warning", label: `${never.length} ${never.length === 1 ? "app" : "apps"} never backed up` }
        : rebuild.state === "no-snapshot" ? { status: "warning", label: rebuild.label ?? "No machine snapshot" }
        : summary?.warning ? { status: "warning", label: offVerdict.state === "none" ? "Only on this server" : offVerdict.state === "never" ? "Never copied off" : offVerdict.state === "ok" && offVerdict.skipped ? "Copy off this server incomplete" : "Copy off this server behind" }
          : rebuild.label ? { status: "warning", label: rebuild.label }
          : stale.length ? { status: "warning", label: `${stale.length} not backed up recently` }
            : !appProtection?.available || rebuild.state === "unknown" ? { status: "unknown", label: "Not read" }
              : { status: "good", label: "Protected" };

  const offAge = offVerdict.lastSyncAt ? ago(offVerdict.lastSyncAt) : null;
  const tabs: Array<TabItem<TabId>> = [
    { id: "apps", label: "Apps", count: appProtection?.available ? verdicts.length : undefined, status: behind.length ? "danger" : never.length || stale.length ? "warning" : undefined, statusLabel: behind.length ? "a backup stopped running" : never.length || stale.length ? `${never.length + stale.length} need a backup` : undefined },
    { id: "server", label: "This server", count: backups ? backups.length + (machine?.snapshots.length ?? 0) : undefined, status: rebuild.warning ? "warning" : undefined, statusLabel: rebuild.warning ? rebuild.label ?? undefined : undefined },
    { id: "offbox", label: "Off this server", status: summary?.warning ? "warning" : offBoxUnknown ? "unknown" : undefined, statusLabel: summary?.warning ?? (offBoxUnknown ? "not read" : undefined) },
    { id: "policy", label: "Policy" },
    { id: "restore", label: "Restore", count: restores?.length ? restores.length : undefined, status: restores?.length ? "neutral" : undefined, statusLabel: restores?.length ? `${restores.length} left to review` : undefined },
  ];

  return (
    <div className="backups-page">
      <PageHeader
        title="Backups"
        status={verdict}
        meta={loaded ? <>
          {appProtection?.available ? <><b>{verdicts.length}</b> apps with data · <b>{verdicts.filter((entry) => entry.scheduled).length}</b> nightly · </> : null}
          <b>{backups?.length ?? "—"}</b> database backups · <b>{machine?.snapshots.length ?? "—"}</b> machine snapshots · off this server <b>{offAge ?? "never"}</b>
        </> : undefined}
        actions={<Button variant="ghost" busy={loading && loaded} onClick={() => void refresh()}>Check again</Button>}
        about={<>
          <p>What protects this server's data: each app's backups and whether something keeps making them, BoxPilot's own database, machine snapshots, the copies kept somewhere else, and restoring from a snapshot.</p>
          <p>A database backup is taken with no downtime and restore-drilled before it is recorded; Protect keeps an encrypted second copy. A machine snapshot is one archive to redeploy this server: the database, every app's settings and secrets, network and firewall config, and each VM's definition. The data stays in the per-app backups, so an app with no backup comes back installed and empty.</p>
          <p>Backups beside the data they protect survive a bad upgrade, not a failed disk: keep a copy on a backup drive, another machine over SSH or a cloud bucket. Recurring snapshots and syncs can be scheduled on the System page; VM protection is on the Virtual Machines page.</p>
        </>}
      />

      {error && <Notice tone="danger" live title="The backups could not be read" action={<Button onClick={() => void refresh()}>Try again</Button>}>{error}</Notice>}

      <Tabs<TabId> label="Backups" tabs={tabs} value={tab} onChange={setTab}>
        {(current) => {
          if (current === "server") return <ServerTab csrfToken={csrfToken} role={role} loading={loading} rebuildWarning={rebuild.warning} backups={backups} protection={protection} retention={retention} machine={machine} onChanged={() => void refresh()} />;
          if (current === "offbox") return <OffBoxTab csrfToken={csrfToken} role={role} tailnetHosts={tailnetHosts} machine={machine} remote={remote} remoteSettings={remoteSettings} cloud={cloud} cloudSettings={cloudSettings} cloudError={cloudError} summary={summary} summaryUnknown={offBoxUnknown} scheduling={scheduling} onMirrorNightly={mirrorNightly} onChanged={() => void refresh()} onNavigate={onNavigate} />;
          if (current === "policy") {
            return <PolicyTab loading={loading} rows={loaded ? backupPolicy({
              schedules: schedulesRead ? schedules : null, verdicts: appProtection?.available ? appProtection.verdicts : null, keepPerApp: appProtection?.keepPerApp ?? null,
              backups, retention, machine, remoteSettings, cloudSettings,
            }) : null} />;
          }
          if (current === "restore") return <RestoreTab csrfToken={csrfToken} role={role} restores={restores} pending={pendingSettings} onChanged={() => void refresh()} onOpenApps={() => setTab("apps")} />;
          return <AppsTab csrfToken={csrfToken} role={role} protection={appProtection} protectionError={appProtectionError} behind={behind} scheduling={scheduling} onSchedule={protectNightly} onChanged={() => void refresh()} onNavigate={onNavigate} />;
        }}
      </Tabs>
    </div>
  );
}
