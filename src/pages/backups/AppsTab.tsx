import { useEffect, useState } from "react";
import { openView } from "../../activityEvents";
import { useOperation } from "../../shell/ApproveDialog";
import type { ProtectionVerdict, ScheduleLike } from "../../backupProtection";
import type { ViewName } from "../../data";
import BackupRoom from "./BackupRoom";
import { inspectOperation } from "../../operations";
import { ago } from "./types";
import { Button, EmptyState, Notice, Panel, StatusChip, Table, mayStart, riskOf, type TableColumn } from "../../ui";

/*
 * Apps (M33.9): what each app's data is protected by. A backup that exists is not the same as one
 * that keeps being made, so each app says both: when it was last backed up, and whether a nightly
 * backup keeps happening. An app is backed up from its own row, through the approval dialog.
 */

export interface AppsTabProps {
  csrfToken: string;
  role: string;
  /** null while it is read; `available: false` when the backup folder could not be read. */
  protection: { available: boolean; verdicts: ProtectionVerdict[] } | null;
  protectionError: string | null;
  /** Backup schedules that have slipped a whole cycle. */
  behind: ScheduleLike[];
  /** What scheduling nightly backups did, while and after it runs. */
  scheduling: { busy: boolean; message: string; failed: boolean } | null;
  onSchedule: (targets: ProtectionVerdict[]) => void;
  onChanged: () => void;
  onNavigate?: (view: ViewName) => void;
}

/** An app that is not installed (after Delete data, say) whose backups are kept (M91). */
interface KeptBackups { id: string; name: string; backups: number; newestAt: string | null }

/**
 * The apps whose backups are kept though the app is not installed: the purge promises to keep them,
 * and a restore needs no install, but the list below is of installed apps only. Read on its own, so
 * the protection verdict above is untouched; a list that cannot be read is simply not shown.
 */
function useKeptBackups(onChange: unknown): KeptBackups[] {
  const [kept, setKept] = useState<KeptBackups[]>([]);
  useEffect(() => {
    let gone = false;
    inspectOperation<{ notInstalled?: KeptBackups[] }>("app.backups.counts")
      .then(({ result }) => { if (!gone) setKept(Array.isArray(result?.notInstalled) ? result.notInstalled : []); })
      .catch(() => { /* nothing to add */ });
    return () => { gone = true; };
  }, [onChange]);
  return kept;
}

export default function AppsTab({ csrfToken, role, protection, protectionError, behind, scheduling, onSchedule, onChanged, onNavigate }: AppsTabProps) {
  const { start, dialog } = useOperation(csrfToken, () => onChanged());
  const canBackUp = mayStart(role, "app.backup");
  const kept = useKeptBackups(protection);
  const canRestore = role === "owner" || role === "operator";
  const names = new Map([...(protection?.verdicts ?? []), ...kept].map((app) => [app.id, app.name]));
  const verdicts = [...(protection?.verdicts ?? [])].sort((left, right) => Number(left.state === "ok") - Number(right.state === "ok") || left.name.localeCompare(right.name));
  const unscheduled = verdicts.filter((verdict) => !verdict.scheduled);
  // Every app in one job, one at a time (app.backup.many takes up to forty).
  const all = verdicts.slice(0, 40);
  const backUpAll = () => start({
    operationId: "app.backup.many",
    title: all.length === verdicts.length ? `Back up all ${all.length} apps now` : `Back up ${all.length} apps now`,
    parameters: { ids: all.map((verdict) => verdict.id) },
    preview: <span>Backs up {all.map((verdict) => verdict.name).join(", ")} in one job, one at a time. Each stops briefly while its data and configuration are archived, then starts again; only one is stopped at any moment. The newest copies of each are kept, as many as its limit says.{all.length < verdicts.length ? ` ${verdicts.length - all.length} more are left for a second run: one job takes forty.` : ""}</span>,
  });

  const columns: Array<TableColumn<ProtectionVerdict>> = [
    { id: "app", header: "App", sortValue: (verdict) => verdict.name, cell: (verdict) => <strong className="backups-name">{verdict.name}</strong> },
    {
      id: "last", header: "Last backup", sortValue: (verdict) => verdict.ageDays ?? Number.MAX_SAFE_INTEGER, cell: (verdict) => (verdict.state === "never"
        ? <StatusChip status="warning">never</StatusChip>
        : <StatusChip status={verdict.state === "ok" ? "good" : "warning"}>{verdict.ageDays === 0 ? "today" : `${verdict.ageDays}d ago`}</StatusChip>),
    },
    { id: "backups", header: "Kept", numeric: true, hideOnPhone: true, sortValue: (verdict) => verdict.backups, cell: (verdict) => verdict.backups },
    {
      id: "keeps", header: "Keeps happening", sortValue: (verdict) => Number(verdict.scheduled), cell: (verdict) => (verdict.scheduled
        ? <span className="backups-mono">nightly</span>
        : canBackUp ? <Button variant="ghost" disabled={scheduling?.busy} aria-label={`Schedule it: back up ${verdict.name} nightly`} onClick={() => onSchedule([verdict])}>Schedule it</Button> : <span className="backups-dim">not scheduled</span>),
    },
    {
      id: "actions", header: <span className="ui-visually-hidden">Back up now</span>, label: "Back up now", className: "backups-actions-cell", cell: (verdict) => (
        <span className="backups-actions">
          {canBackUp && (
            <Button risk={riskOf("app.backup")} variant={verdict.state === "ok" ? "ghost" : "secondary"} aria-label={`Back up now: ${verdict.name}`}
              onClick={() => start({ operationId: "app.backup", title: `Back up ${verdict.name}`, parameters: { id: verdict.id }, preview: <span>Stops {verdict.name} briefly, archives its data and configuration, restarts it, and keeps the newest copies, as many as its limit says.</span> })}>Back up now</Button>
          )}
          {/* One app, or one file from it, is restored from the app's own Backups tab. */}
          {verdict.backups > 0 && <Button variant="ghost" aria-label={`Restore ${verdict.name}: open its backups`} onClick={() => openView("catalog", { app: verdict.id, sheet: "backups" })}>Restore…</Button>}
        </span>
      ),
    },
  ];

  return (
    <>
      {dialog}
      {behind.length > 0 && (
        <Notice tone="danger" title="A scheduled backup has stopped running" action={onNavigate ? <Button onClick={() => onNavigate("automations")}>Open Automations</Button> : undefined}>
          {behind.map((schedule) => schedule.title ?? schedule.operationId).join(", ")} {behind.length === 1 ? "is" : "are"} overdue by more than a full cycle: the server may have been off, or the task may be failing every time.
        </Notice>
      )}
      {scheduling && <Notice tone={scheduling.busy ? "info" : scheduling.failed ? "warning" : "success"} live title={scheduling.message} />}
      {protectionError && <Notice tone="danger" live title="App protection could not be read" action={<Button onClick={onChanged}>Try again</Button>}>{protectionError}</Notice>}

      <Panel
        title="Apps' data"
        count={protection?.available ? verdicts.length : undefined}
        meta={protection?.available ? <><b>{verdicts.filter((verdict) => verdict.state === "never").length}</b> never · <b>{verdicts.filter((verdict) => verdict.state === "stale").length}</b> not recent · <b>{verdicts.filter((verdict) => verdict.scheduled).length}</b> nightly</> : undefined}
        actions={canBackUp && protection?.available && verdicts.length > 0
          ? <>
              {verdicts.length > 1 && <Button risk={riskOf("app.backup.many")} onClick={backUpAll}>Back up all now</Button>}
              {unscheduled.length > 0 && <Button variant="primary" disabled={scheduling?.busy} onClick={() => onSchedule(unscheduled)}>Back up all nightly</Button>}
            </>
          : undefined}
        footer={<span className="backups-foot backups-foot--row">
          <span className="backups-foot__text">Caches and re-downloadable models are left out. Each app also backs up from its Backups tab in Apps; VMs are protected on Virtual Machines.</span>
          {onNavigate && <span className="backups-links">
            <Button variant="ghost" className="backups-inline" onClick={() => onNavigate("catalog")}>Apps</Button>
            <Button variant="ghost" className="backups-inline" onClick={() => onNavigate("virtualization")}>Virtual Machines</Button>
          </span>}
        </span>}
      >
        {protection && !protection.available
          ? <Notice tone="warning" className="backups-inset" title="The backup folder could not be read">So whether each app is protected is not known. Nothing is assumed either way.</Notice>
          : (
            <Table
              caption="What each app's data is protected by"
              columns={columns}
              rows={verdicts}
              rowKey={(verdict) => verdict.id}
              rowStatus={(verdict) => (verdict.state === "ok" ? undefined : "warning")}
              empty={!protection
                ? "Reading what protects each app…"
                : <EmptyState title="No installed app holds data that needs backing up yet" action={<Button onClick={() => openView("catalog")}>Open Apps</Button>}>Install an app that keeps data and it is listed here, with what protects it.</EmptyState>}
            />
          )}
      </Panel>

      {canRestore && protection?.available && <BackupRoom csrfToken={csrfToken} role={role} names={names} reload={protection} onChanged={onChanged} />}

      {kept.length > 0 && (
        <Panel title="Kept backups of apps that are not installed" count={kept.length} meta="their data was deleted or the app removed; the backups are kept and can be restored">
          <Table
            caption="Backups of apps that are not installed"
            rows={kept}
            rowKey={(app) => app.id}
            columns={[
              { id: "app", header: "App", sortValue: (app) => app.name, cell: (app) => <strong className="backups-name">{app.name}</strong> },
              { id: "last", header: "Newest backup", cell: (app) => ago(app.newestAt) ?? "—" },
              { id: "backups", header: "Kept", numeric: true, cell: (app) => app.backups },
              {
                id: "actions", header: <span className="ui-visually-hidden">Restore</span>, label: "Restore", className: "backups-actions-cell", cell: (app) => (
                  canRestore ? <Button variant="ghost" aria-label={`Restore ${app.name}: open its backups`} onClick={() => openView("catalog", { app: app.id, sheet: "backups" })}>Restore…</Button> : null
                ),
              },
            ]}
          />
        </Panel>
      )}
    </>
  );
}
