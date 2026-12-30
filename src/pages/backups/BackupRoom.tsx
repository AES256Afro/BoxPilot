import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { countOf } from "../../data";
import { formatBytes } from "../../formatBytes";
import { inspectOperation, runReadOperation } from "../../operations";
import { useOperation, type PendingOperation } from "../../shell/ApproveDialog";
import { Button, Field, Notice, Panel, Segmented, Sheet, StatusChip, Table, TextInput, mayStart, riskOf, type TableColumn } from "../../ui";

/*
 * The room each app's backups take, on this server and on the backup drive, and what is done about it
 * (ADR-026): how many are kept, for all apps or one, a size above which an app is marked, and deleting
 * an app's oldest. The size only marks. Both sheets read what would go before anything can be started,
 * and the server decides again when the job runs.
 */

type Place = "server" | "drive";
interface Held { copies: number; beforeChange: number; bytes: number; over: boolean }
interface Limits { server: number; drive: number; warnGib: number }
export interface AppRoom { id: string; limits: Limits & { own: boolean }; server: Held | null; drive: Held | null }
interface PlaceState { answered: boolean; reason: string | null; freeBytes: number | null; totalBytes: number | null; addedPerDayBytes?: number | null; fullInDays?: number | null }
export interface BackupUsage { measuredAt: string; all: Limits; ranges: { server: [number, number]; drive: [number, number]; warnGib: [number, number] }; alwaysKept: number; places: { server?: PlaceState; drive?: PlaceState }; apps: AppRoom[] }
interface Going { place: Place; id: string; copies: number; bytes: number; oldestAt: string; newestAt: string }
interface LimitsPreview { going: Going[]; copies: number; bytes: number; drive: { answered: boolean; reason: string | null } }
interface OldBackup { artifact: string; createdAt: string; sizeBytes: number; beforeChange: boolean; keptBecause: string | null }

const placeWords: Record<Place, string> = { server: "this server", drive: "the backup drive" };
const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const dateOf = (iso: string) => new Date(iso).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
const held = (app: AppRoom, place: Place) => (app[place] ? app[place].copies + app[place].beforeChange : 0);
/** A number typed: null when it is not one in the range; empty is 0, "no limit", where that is allowed. */
const numberIn = (text: string, [low, high]: [number, number], emptyIsNone: boolean): number | null => {
  const typed = text.trim();
  if (typed === "" && emptyIsNone) return 0;
  const value = Number(typed);
  return /^\d+$/.test(typed) && value >= low && value <= high ? value : null;
};

/** What goes, by app and place, as both sheets and the approval say it. */
function GoingList({ going, nameOf }: { going: Going[]; nameOf: (id: string) => string }) {
  return (
    <ul className="backups-going">
      {going.map((entry) => (
        <li key={`${entry.place}/${entry.id}`}>
          <strong>{nameOf(entry.id)}</strong> on {placeWords[entry.place]}: {countOf(entry.copies, "backup")}, {formatBytes(entry.bytes)}, from {dateOf(entry.oldestAt)} to {dateOf(entry.newestAt)}
        </li>
      ))}
    </ul>
  );
}

function LimitsSheet({ app, usage, nameOf, csrfToken, start, onClose }: { app: AppRoom | null; usage: BackupUsage; nameOf: (id: string) => string; csrfToken: string; start: (operation: PendingOperation) => void; onClose: () => void }) {
  const from = app ? app.limits : usage.all;
  const [server, setServer] = useState(String(from.server));
  const [drive, setDrive] = useState(from.drive ? String(from.drive) : "");
  const [warn, setWarn] = useState(from.warnGib ? String(from.warnGib) : "");
  const [preview, setPreview] = useState<{ key: string; result: LimitsPreview } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const { ranges } = usage;
  const values = { server: numberIn(server, ranges.server, false), drive: numberIn(drive, ranges.drive, true), warnGib: numberIn(warn, ranges.warnGib, true) };
  const valid = values.server !== null && values.drive !== null && values.warnGib !== null;
  const key = valid ? `${values.server}/${values.drive}/${values.warnGib}` : "";
  const id = app?.id;
  const parameters = useMemo(() => {
    const [serverKeep, driveKeep, warnGib] = key.split("/").map(Number);
    return key ? { ...(id ? { id } : {}), server: serverKeep, drive: driveKeep, warnGib } : null;
  }, [key, id]);

  // What these numbers delete now, asked again a moment after the typing stops.
  useEffect(() => {
    if (!parameters) return undefined;
    let gone = false;
    const timer = window.setTimeout(() => {
      setProblem(null);
      runReadOperation<LimitsPreview>("app.backups.limits.preview", parameters, csrfToken).then(
        ({ result }) => { if (gone) return; if (Array.isArray(result?.going)) setPreview({ key, result }); else setProblem("BoxPilot sent a list the page could not read"); },
        (error: unknown) => { if (!gone) setProblem(messageOf(error, "What these limits delete could not be read")); });
    }, 400);
    return () => { gone = true; window.clearTimeout(timer); };
  }, [parameters, key, csrfToken, asked]);

  const answer = preview && preview.key === key ? preview.result : null;
  const who = app ? nameOf(app.id) : "every app";
  const summary: ReactNode = answer && (answer.copies
    ? <><p>Deletes {countOf(answer.copies, "old backup")} now and frees {formatBytes(answer.bytes)}. Deleted backups cannot be brought back.</p><GoingList going={answer.going} nameOf={nameOf} /></>
    : <p>Deletes nothing now.</p>);
  const save = (limits: Record<string, unknown>, title: string, body: ReactNode) => { onClose(); start({ operationId: "app.backups.limits.set", title, parameters: limits, preview: <div className="backups-preview">{body}</div> }); };

  return (
    <Sheet side="center" kicker="Backup limits" title={app ? nameOf(app.id) : "All apps"} onClose={onClose}
      onSubmit={() => { if (answer && parameters) save(parameters, `Limit the backups of ${who}`, <>{summary}<p>From then on, the oldest are deleted after each backup and each copy to the backup drive.</p></>); }}
      footer={<>
        {app?.limits.own && <Button risk={riskOf("app.backups.limits.set")} variant="ghost" onClick={() => save({ id: app.id }, `Use the limits for all apps for ${nameOf(app.id)}`, <p>{nameOf(app.id)} follows the limits for all apps again: {usage.all.server} on this server, {usage.all.drive ? `${usage.all.drive} on the backup drive` : "all of them on the backup drive"}. Backups over them are deleted now.</p>)}>Use the limits for all apps</Button>}
        <Button type="submit" variant="primary" risk={riskOf("app.backups.limits.set")} disabled={!answer}>Save limits…</Button>
      </>}>
      <div className="backups-form">
        <Field label="Backups kept on the backup drive" hint="Leave empty to keep all of them." error={values.drive === null ? `${ranges.drive[0]} to ${ranges.drive[1]}, or empty` : undefined}>
          <TextInput mono type="number" inputMode="numeric" min={ranges.drive[0]} max={ranges.drive[1]} value={drive} onValueChange={setDrive} />
        </Field>
        <Field label="Backups kept on this server" error={values.server === null ? `${ranges.server[0]} to ${ranges.server[1]}` : undefined}>
          <TextInput mono type="number" inputMode="numeric" min={ranges.server[0]} max={ranges.server[1]} value={server} onValueChange={setServer} />
        </Field>
        <Field label="Warn when an app's backups are over (GiB)" hint="Counted for each place. It only warns and deletes nothing. Leave empty for no warning." error={values.warnGib === null ? `${ranges.warnGib[0]} to ${ranges.warnGib[1]}, or empty` : undefined}>
          <TextInput mono type="number" inputMode="numeric" min={ranges.warnGib[0]} max={ranges.warnGib[1]} value={warn} onValueChange={setWarn} />
        </Field>
        <p className="backups-note">The newest {usage.alwaysKept} always stay, and so does a backup that a recent machine snapshot restores from. Backups taken before an update or a change are counted apart. {app ? "" : "An app with limits of its own keeps them."}</p>
        {problem
          ? <Notice tone="danger" live title="What these limits delete could not be read" action={<Button onClick={() => setAsked((count) => count + 1)}>Try again</Button>}>{problem}</Notice>
          : <div role="status" className="backups-answer">{!valid ? "Choose numbers inside the limits." : !answer ? "Working out what is deleted…" : summary}</div>}
        {answer && !answer.drive.answered && <Notice tone="warning" title="The backup drive is not mounted">Its backups are not in this list. They are deleted after the next copy to it.</Notice>}
      </div>
    </Sheet>
  );
}

function OldestSheet({ app, name, csrfToken, start, onClose }: { app: AppRoom; name: string; csrfToken: string; start: (operation: PendingOperation) => void; onClose: () => void }) {
  const places = (["drive", "server"] as const).filter((place) => held(app, place) > 0);
  const [place, setPlace] = useState<Place>(places[0] ?? "drive");
  const [list, setList] = useState<{ place: Place; archives: OldBackup[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState("10");
  const read = useCallback(async (wanted: Place, stillWanted: () => boolean) => {
    setProblem(null); setList(null);
    try {
      const { result } = await runReadOperation<{ archives: OldBackup[] }>("app.backups.oldest", { id: app.id, place: wanted }, csrfToken);
      if (!Array.isArray(result?.archives)) throw new Error("BoxPilot sent a list the page could not read");
      if (stillWanted()) setList({ place: wanted, archives: result.archives });
    } catch (error) { if (stillWanted()) setProblem(messageOf(error, "The backups could not be listed")); }
  }, [app.id, csrfToken]);
  useEffect(() => { let gone = false; void read(place, () => !gone); return () => { gone = true; }; }, [place, read]);

  const archives = list?.archives ?? [];
  const deletable = archives.filter((archive) => archive.keptBecause === null);
  const count = /^\d+$/.test(text.trim()) ? Math.min(Number(text), deletable.length) : 0;
  const chosen = deletable.slice(0, count);
  const bytes = chosen.reduce((sum, archive) => sum + archive.sizeBytes, 0);
  const stays = archives.length - chosen.length;
  const words = chosen.length > 0 && <p>Deletes {countOf(chosen.length, "backup")} of {name} from {placeWords[place]}, from {dateOf(chosen[0]!.createdAt)} to {dateOf(chosen.at(-1)!.createdAt)}, and frees {formatBytes(bytes)}. {stays} {stays === 1 ? "stays" : "stay"} there.</p>;
  const remove = () => {
    if (!chosen.length) return;
    onClose();
    start({
      operationId: "app.backups.oldest.delete", title: `Delete the oldest ${countOf(chosen.length, "backup")} of ${name}`,
      parameters: { id: app.id, place, names: chosen.map((archive) => archive.artifact) },
      preview: <div className="backups-preview">{words}<p>This cannot be undone.</p></div>,
    });
  };

  return (
    <Sheet side="center" kicker="Delete the oldest backups" title={name} onClose={onClose} onSubmit={remove}
      footer={<Button type="submit" variant="primary" risk={riskOf("app.backups.oldest.delete")} disabled={!chosen.length}>{chosen.length ? `Delete ${countOf(chosen.length, "backup")}…` : "Nothing to delete"}</Button>}>
      <div className="backups-form">
        {places.length > 1 && <Segmented<Place> label="Where" value={place} onChange={setPlace} options={places.map((entry) => ({ value: entry, label: entry === "drive" ? "Backup drive" : "This server", count: held(app, entry) }))} />}
        {problem && <Notice tone="danger" live title="The backups could not be listed" action={<Button onClick={() => void read(place, () => true)}>Try again</Button>}>{problem}</Notice>}
        {!problem && !list && <p className="backups-dim" role="status">Reading the backups on {placeWords[place]}…</p>}
        {list && deletable.length === 0 && <p className="backups-note">None of the {countOf(archives.length, "backup")} there can be deleted here: the newest always stay, and so does one that a machine snapshot restores from{place === "drive" ? " or that is still on this server" : ""}.</p>}
        {list && deletable.length > 0 && (
          <>
            <Field label="How many of the oldest" hint={`${deletable.length} of ${archives.length} can be deleted.`}>
              <TextInput mono type="number" inputMode="numeric" min={1} max={deletable.length} value={text} onValueChange={setText} />
            </Field>
            <div className="backups-picks">
              {[10, 25, 50, 100].filter((step) => step < deletable.length).map((step) => <Button key={step} variant="ghost" onClick={() => setText(String(step))}>{step}</Button>)}
              <Button variant="ghost" onClick={() => setText(String(deletable.length))}>All {deletable.length}</Button>
            </div>
            <div role="status" className="backups-answer">{words || "Type how many to delete."}</div>
            {chosen.length > 0 && (
              <details className="backups-disclose">
                <summary>Show which</summary>
                <ul className="backups-going">{chosen.map((archive) => <li key={archive.artifact}>{new Date(archive.createdAt).toLocaleString()} · {formatBytes(archive.sizeBytes)}{archive.beforeChange ? " · before a change" : ""}</li>)}</ul>
              </details>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}

export default function BackupRoom({ csrfToken, role, names, reload, onChanged }: { csrfToken: string; role: string; names: Map<string, string>; /** Read again when this changes: a backup or a deletion ended. */ reload: unknown; onChanged: () => void }) {
  const [usage, setUsage] = useState<BackupUsage | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<{ kind: "limits" | "oldest"; app: AppRoom | null } | null>(null);
  const asked = useRef(0);
  const read = useCallback(async () => {
    const ticket = ++asked.current;
    try {
      const { result } = await inspectOperation<BackupUsage>("app.backups.usage");
      if (ticket !== asked.current) return;
      if (!Array.isArray(result?.apps) || !result.places || !result.all || !result.ranges) throw new Error("BoxPilot sent an answer the page could not read");
      setUsage(result); setProblem(null);
    } catch (error) { if (ticket === asked.current) setProblem(messageOf(error, "The room the backups take could not be read")); }
  }, []);
  useEffect(() => { void read(); }, [read, reload]);
  const { start, dialog } = useOperation(csrfToken, () => { void read(); onChanged(); });

  const nameOf = (id: string) => names.get(id) ?? id;
  const mayLimit = mayStart(role, "app.backups.limits.set");
  const mayDelete = mayStart(role, "app.backups.oldest.delete");
  const drive = usage?.places.drive;
  const days = drive?.answered ? drive.fullInDays ?? null : null;
  const soon = days !== null && days <= 30;
  const cell = (app: AppRoom, place: Place) => {
    const at = app[place];
    if (!at) return <span className="backups-dim">none</span>;
    return <span className="backups-cell"><span className="backups-mono">{formatBytes(at.bytes)}</span><span className="backups-dim">{countOf(held(app, place), "backup")}</span>{at.over && <StatusChip status="warning">over {app.limits.warnGib} GiB</StatusChip>}</span>;
  };
  const columns: Array<TableColumn<AppRoom>> = [
    { id: "app", header: "App", sortValue: (app) => nameOf(app.id), cell: (app) => <strong className="backups-name">{nameOf(app.id)}</strong> },
    { id: "drive", header: "Backup drive", sortValue: (app) => app.drive?.bytes ?? 0, cell: (app) => (drive?.answered ? cell(app, "drive") : <span className="backups-dim">not read</span>) },
    { id: "server", header: "This server", sortValue: (app) => app.server?.bytes ?? 0, cell: (app) => cell(app, "server") },
    { id: "limit", header: "Kept", cell: (app) => <span className="backups-cell"><span>{app.limits.drive ? `${app.limits.drive} on the drive` : "all on the drive"}, {app.limits.server} here</span>{app.limits.own && <span className="backups-dim">its own limits</span>}</span> },
    {
      id: "actions", header: <span className="ui-visually-hidden">Limits and deleting</span>, label: "Limits and deleting", className: "backups-actions-cell", cell: (app) => (
        <span className="backups-actions">
          {mayDelete && <Button variant="ghost" aria-label={`Delete the oldest backups of ${nameOf(app.id)}`} onClick={() => setOpen({ kind: "oldest", app })}>Delete oldest…</Button>}
          {mayLimit && <Button variant="ghost" aria-label={`Limits for ${nameOf(app.id)}`} onClick={() => setOpen({ kind: "limits", app })}>Limits…</Button>}
        </span>
      ),
    },
  ];
  const setLimits = mayLimit && usage ? <Button variant="primary" onClick={() => setOpen({ kind: "limits", app: null })}>Set limits for all apps…</Button> : undefined;

  return (
    <>
      {dialog}
      {open?.kind === "limits" && usage && <LimitsSheet app={open.app} usage={usage} nameOf={nameOf} csrfToken={csrfToken} start={start} onClose={() => setOpen(null)} />}
      {open?.kind === "oldest" && open.app && <OldestSheet app={open.app} name={nameOf(open.app.id)} csrfToken={csrfToken} start={start} onClose={() => setOpen(null)} />}
      <Panel title="Room the backups take" count={usage ? usage.apps.length : undefined} actions={soon ? undefined : setLimits}
        meta={usage ? <>{drive?.answered ? <><b>{formatBytes(drive.freeBytes)}</b> free on the backup drive</> : "the backup drive is not mounted"}{usage.places.server?.answered ? <> · <b>{formatBytes(usage.places.server.freeBytes)}</b> free here</> : null}</> : undefined}>
        {problem && <Notice tone="danger" live className="backups-inset" title="The room the backups take could not be read" action={<Button onClick={() => void read()}>Try again</Button>}>{problem}</Notice>}
        {soon && (
          <Notice tone="warning" className="backups-inset" title={days < 1 ? "The backup drive is almost full" : `The backup drive is full in about ${countOf(days, "day")}`} action={setLimits}>
            Backups add about {formatBytes(drive?.addedPerDayBytes)} a day. When the drive is full, new ones are no longer copied to it.
          </Notice>
        )}
        {(usage || !problem) && <Table caption="The room each app's backups take" columns={columns} rows={usage?.apps ?? []} rowKey={(app) => app.id}
          rowStatus={(app) => (app.drive?.over || app.server?.over ? "warning" : undefined)} empty={usage ? "No app has a backup yet." : "Measuring the backups on this server and on the backup drive…"} />}
      </Panel>
    </>
  );
}
