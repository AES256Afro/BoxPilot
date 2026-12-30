import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openView } from "../../activityEvents";
import { countOf } from "../../data";
import { formatBytes } from "../../formatBytes";
import { runReadOperation } from "../../operations";
import { useOperation, type PendingOperation } from "../../shell/ApproveDialog";
import { onPageRefresh } from "../../shell/refresh";
import { Button, Checkbox, EmptyState, Notice, Panel, RelativeTime, Segmented, Table, Tag, mayStart, riskOf, type TableColumn } from "../../ui";
import { FolderIcon } from "../../ui/icons";
import { UsageMeter } from "./parts";

/*
 * The files on a drive BoxPilot mounts (ADR-027): its folders, how much room each item takes, and
 * deleting the ones ticked. Deleting moves them to a trash folder on the same drive; the Trash view
 * puts them back or deletes them for good, which is what frees the room. The server says which items
 * stay and why, and decides again when a job runs.
 */

/** Where the view is: a drive by its managed name (`media`, `share-nas`), a folder on it, or its trash. */
export interface FilePlace { drive: string; folder: string; trash: boolean }
type Kind = "folder" | "file" | "link" | "other";
interface Blocked { by: string; words: string }
interface Entry { name: string; kind: Kind; bytes: number | null; modifiedAt: string | null; blocked: Blocked | null }
interface Room { sizeBytes: number | null; freeBytes: number | null }
interface Listing {
  drive: Room & { name: string; mountpoint: string; readOnly: boolean };
  folder: string; entries: Entry[]; left: number; more: boolean; finished: boolean; blocked: Blocked | null; usesUnknown: string | null;
}
interface Size { bytes: number | null; files: number | null; finished: boolean; copyOf: string | null }
interface Measured extends Size { name: string; kind: Kind | null; blocked: Blocked | null }
interface TrashItem { id: string; name: string; from: string | null; deletedAt: string | null; kind: Kind | null; bytes: number | null; files: number | null; finished: boolean; partly: boolean }
interface Trash extends Room { items: TrashItem[]; left: number; readOnly: boolean }

const drivePattern = /^(?:share-)?[a-z0-9][a-z0-9-]{0,31}$/;
const placeParams = ["files", "folder", "trash"] as const;
/** The most items one deletion takes, and the most of the trash one emptying does (server/drive-files.mjs). */
const mostAtOnce = 200;
const quickSeconds = 20;
const longSeconds = 110;

function placeInAddress(): FilePlace | null {
  const params = new URLSearchParams(window.location.search);
  const drive = params.get("files") ?? "";
  return drivePattern.test(drive) ? { drive, folder: params.get("folder") ?? "", trash: params.has("trash") } : null;
}

/** The place in the address, so a reload keeps it and the browser's Back button goes up a folder. */
export function useFilePlace(): [FilePlace | null, (next: FilePlace | null) => void] {
  const [place, setPlace] = useState<FilePlace | null>(placeInAddress);
  useEffect(() => {
    const listener = () => setPlace(placeInAddress());
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  }, []);
  const open = useCallback((next: FilePlace | null) => {
    const url = new URL(window.location.href);
    for (const name of placeParams) url.searchParams.delete(name);
    if (next) {
      // The tab is left out: a link to one of Storage's tabs opens it only when the address names another.
      url.searchParams.delete("tab");
      url.searchParams.set("files", next.drive);
      if (next.folder) url.searchParams.set("folder", next.folder);
      if (next.trash) url.searchParams.set("trash", "1");
    }
    window.history.pushState(null, "", url);
    setPlace(next);
  }, []);
  return [place, open];
}

const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const below = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);
const dateOf = (iso: string) => new Date(iso).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
const labelOf = (drive: string) => drive.replace(/^share-/, "");
/** A size in words, with what is not known about it. */
const sizeWords = ({ bytes, finished }: Pick<Size, "bytes" | "finished">) => (finished ? formatBytes(bytes ?? 0) : bytes ? `more than ${formatBytes(bytes)}` : "size not known");
const totalWords = (items: Array<Pick<Size, "bytes" | "finished">>) => sizeWords({ bytes: items.reduce((sum, item) => sum + (item.bytes ?? 0), 0), finished: items.every((item) => item.finished) });

/** Each item that goes, with its size, as the approval shows it. */
function GoingList({ items }: { items: Array<Pick<Measured, "name" | "kind" | "files" | "bytes" | "finished"> & { key: string; note?: ReactNode }> }) {
  return (
    <ul className="storage-going">
      {items.map((item) => (
        <li key={item.key}>
          <strong>{item.name}</strong>: {item.kind === "link" ? "a link, what it points to stays" : <>{item.kind === "folder" && <>folder{item.files !== null && item.finished ? ` with ${item.files.toLocaleString()} ${item.files === 1 ? "file" : "files"}` : ""}, </>}{sizeWords(item)}</>}{item.note && <>. {item.note}</>}
        </li>
      ))}
    </ul>
  );
}

/** Where the person can do something about an item that stays. */
function WhereTo({ blocked }: { blocked: Blocked }) {
  if (blocked.by === "backups") return <Button variant="ghost" className="storage-inline" onClick={() => openView("backups")}>Open Backups</Button>;
  if (blocked.by === "snapshots") return <Button variant="ghost" className="storage-inline" onClick={() => openView("storage", { tab: "snapshots" })}>Open Snapshots</Button>;
  if (blocked.by === "share") return <Button variant="ghost" className="storage-inline" onClick={() => openView("storage", { tab: "sharing" })}>Open File sharing</Button>;
  return null;
}

export interface DriveFilesProps {
  csrfToken: string;
  role: string;
  place: FilePlace;
  onPlace: (next: FilePlace | null) => void;
  /** A job changed what is on the drive: the page's own figures are read again. */
  onChanged: () => void;
}

export default function DriveFiles({ csrfToken, role, place, onPlace, onChanged }: DriveFilesProps) {
  const { drive, folder, trash: inTrash } = place;
  const label = labelOf(drive);
  const [listing, setListing] = useState<{ key: string; value: Listing } | null>(null);
  const [trash, setTrash] = useState<{ drive: string; value: Trash } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [trashProblem, setTrashProblem] = useState<string | null>(null);
  const [measureProblem, setMeasureProblem] = useState<string | null>(null);
  // By path on the drive, so a folder come back to has its sizes at once.
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const [measuring, setMeasuring] = useState<"quick" | "long" | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [preparing, setPreparing] = useState(false);
  const [asked, setAsked] = useState(0);
  const key = `${drive}/${folder}`;
  // The place on show now, for an answer that comes after the person has moved on.
  const shown = useRef(key);
  shown.current = key;

  // The folders measured once by themselves: a job that ends elsewhere reads the list again, and
  // must not set the drive counting for another twenty seconds each time.
  const measured = useRef(new Set<string>());
  const reread = useCallback(() => setAsked((count) => count + 1), []);
  const again = useCallback(() => { measured.current.clear(); setSizes({}); reread(); }, [reread]);
  useEffect(() => onPageRefresh({ asked: again, job: reread }), [again, reread]);
  const { start, dialog } = useOperation(csrfToken, () => { setTicked(new Set()); again(); onChanged(); });

  const measure = useCallback(async (names: string[] | null, seconds: number) => {
    const { result } = await runReadOperation<{ items: Measured[] }>("storage.files.measure", { drive, ...(folder ? { folder } : {}), ...(names ? { names } : {}), seconds }, csrfToken);
    if (!Array.isArray(result?.items)) throw new Error("BoxPilot sent sizes the page could not read");
    setSizes((current) => ({ ...current, ...Object.fromEntries(result.items.filter((item) => item.kind !== null).map(({ name, bytes, files, finished, copyOf }) => [below(folder, name), { bytes, files, finished, copyOf }])) }));
    return result.items;
  }, [drive, folder, csrfToken]);

  const known = useRef(sizes);
  known.current = sizes;
  useEffect(() => { setTicked(new Set()); }, [key, inTrash]);
  useEffect(() => {
    if (inTrash) return undefined;
    let gone = false;
    setProblem(null); setMeasureProblem(null); setMeasuring(null);
    (async () => {
      const { result } = await runReadOperation<Listing>("storage.files.list", { drive, ...(folder ? { folder } : {}) }, csrfToken);
      if (gone) return;
      if (!Array.isArray(result?.entries)) throw new Error("BoxPilot sent a list the page could not read");
      const here = `${drive}/${folder}`;
      setListing({ key: here, value: result });
      if (measured.current.has(here) || result.entries.every((entry) => entry.kind !== "folder" || known.current[below(folder, entry.name)]?.finished)) return;
      measured.current.add(here);
      setMeasuring("quick");
      await measure(null, quickSeconds).catch((error: unknown) => { if (!gone) setMeasureProblem(messageOf(error, "The folders could not be measured")); });
      if (!gone) setMeasuring(null);
    })().catch((error: unknown) => { if (!gone) { setProblem(messageOf(error, "The folder could not be opened")); setMeasuring(null); } });
    return () => { gone = true; };
  }, [drive, folder, inTrash, csrfToken, asked, measure]);
  useEffect(() => {
    let gone = false;
    setTrashProblem(null);
    runReadOperation<Trash>("storage.files.trash.list", { drive }, csrfToken).then(
      ({ result }) => { if (gone) return; if (Array.isArray(result?.items)) setTrash({ drive, value: result }); else setTrashProblem("BoxPilot sent a list the page could not read"); },
      (error: unknown) => { if (!gone) setTrashProblem(messageOf(error, "The trash could not be read")); });
    return () => { gone = true; };
  }, [drive, csrfToken, asked]);

  const list = listing?.key === key ? listing.value : null;
  const waiting = trash?.drive === drive ? trash.value : null;
  const mayDelete = mayStart(role, "storage.files.trash");
  const mountpoint = list?.drive.mountpoint ?? label;
  const readOnly = list?.drive.readOnly ?? waiting?.readOnly ?? false;
  const closed = !mayDelete || readOnly || Boolean(list?.usesUnknown) || Boolean(list?.blocked);
  const rows = useMemo(() => (list?.entries ?? []).map((entry) => ({ ...entry, size: entry.kind === "folder" ? sizes[below(folder, entry.name)] ?? null : entry.bytes !== null ? { bytes: entry.bytes, files: 1, finished: true, copyOf: null } : null })), [list, sizes, folder]);
  type Row = (typeof rows)[number];
  const largest = Math.max(1, ...rows.map((row) => row.size?.bytes ?? 0));
  const choosable = closed ? [] : rows.filter((row) => !row.blocked);
  const chosen = choosable.filter((row) => ticked.has(row.name));
  const unfinished = rows.filter((row) => row.kind === "folder" && !row.size?.finished);
  const tick = (name: string, on: boolean) => setTicked((current) => { const next = new Set(current); if (on) next.add(name); else next.delete(name); return next; });

  const measureLonger = async () => {
    const from = key;
    setMeasureProblem(null); setMeasuring("long");
    try { await measure(unfinished.slice(0, mostAtOnce).map((row) => row.name), longSeconds); } catch (error) { if (shown.current === from) setMeasureProblem(messageOf(error, "The folders could not be measured")); }
    if (shown.current === from) setMeasuring(null);
  };

  /** Measures the ticked items as they are now, then asks for the approval with those figures. */
  const remove = async () => {
    const from = key;
    setPreparing(true); setMeasureProblem(null);
    try {
      const items = await measure(chosen.map((row) => row.name), quickSeconds);
      if (shown.current !== from) return;
      const stays = items.find((item) => item.blocked);
      if (stays?.blocked) { setMeasureProblem(`${stays.name} is not deleted here. ${stays.blocked.words}`); return; }
      const title = items.length === 1 ? `Delete ${items[0]!.name}` : `Delete ${countOf(items.length, "item")} from ${label}`;
      start({
        operationId: "storage.files.trash", title, parameters: { drive, ...(folder ? { folder } : {}), names: items.map((item) => item.name) },
        preview: (
          <div className="storage-preview">
            <p>Moves {items.length === 1 ? "this item" : "these items"} from <code>{folder ? `${mountpoint}/${folder}` : mountpoint}</code> to the trash on the same drive:</p>
            <GoingList items={items.map((item) => ({ ...item, key: item.name, note: item.copyOf ? <em>BoxPilot copied the drive {item.copyOf} into this folder. Check that you still have the originals.</em> : undefined }))} />
            <p>Together they take <b>{totalWords(items)}</b>. The drive has that room again after you empty the trash. Until then you can put them back.</p>
          </div>
        ),
      });
    } catch (error) { if (shown.current === from) setMeasureProblem(messageOf(error, "The items could not be measured, so nothing was deleted")); } finally { setPreparing(false); }
  };

  const forGood = (items: TrashItem[], title: string): PendingOperation => ({
    operationId: "storage.files.trash.empty", title, confirmText: label, parameters: { drive, ids: items.map((item) => item.id) },
    preview: (
      <div className="storage-preview">
        <p>Deletes {items.length === 1 ? "this item" : `these ${items.length} items`} for good and frees <b>{totalWords(items)}</b>. This cannot be undone.</p>
        <GoingList items={items.map((item) => ({ ...item, key: item.id }))} />
      </div>
    ),
  });

  const fileColumns: Array<TableColumn<Row>> = [
    ...(mayDelete ? [{
      id: "pick", label: "Delete", className: "storage-pick", header: <Checkbox label={<span className="ui-visually-hidden">Select everything that can be deleted</span>} disabled={!choosable.length} checked={chosen.length > 0 && chosen.length === choosable.length} indeterminate={chosen.length > 0 && chosen.length < choosable.length} onChange={(on) => setTicked(new Set(on ? choosable.map((row) => row.name) : []))} />,
      cell: (row: Row) => <Checkbox label={<span className="ui-visually-hidden">Select {row.name}</span>} disabled={closed || Boolean(row.blocked)} checked={ticked.has(row.name) && !closed && !row.blocked} onChange={(on) => tick(row.name, on)} />,
    }] : []),
    {
      id: "name", header: "Name", sortValue: (row) => row.name, cell: (row) => (
        <span className="storage-name">
          <span className="storage-name__line">
            {row.kind === "folder" ? <button type="button" className="storage-open" aria-label={`Open the folder ${row.name}`} onClick={() => onPlace({ drive, folder: below(folder, row.name), trash: false })}><FolderIcon />{row.name}</button> : <span className="storage-name__main">{row.name}</span>}
            {row.kind === "link" && <Tag>link</Tag>}
            {row.size?.copyOf && <Tag>copy of {row.size.copyOf}</Tag>}
          </span>
          {row.blocked && !list?.blocked && <span className="storage-name__why">{row.blocked.words} <WhereTo blocked={row.blocked} /></span>}
        </span>
      ),
    },
    {
      id: "size", header: "Size", sortValue: (row) => row.size?.bytes ?? null, cell: (row) => {
        if (row.kind !== "folder" && !row.size) return <span className="storage-dim">—</span>;
        const { size } = row;
        if (!size?.finished && !size?.bytes) return <span className="storage-dim">{measuring ? "measuring…" : "not measured yet"}</span>;
        return (
          <span className="storage-size">
            <span className="storage-usage__bar" aria-hidden="true"><i style={{ width: `${Math.max(1, Math.round(((size.bytes ?? 0) / largest) * 100))}%` }} /></span>
            <span className="storage-size__text">{size.finished ? formatBytes(size.bytes) : <>more than {formatBytes(size.bytes)} <span className="storage-dim">{measuring ? "measuring…" : "not finished"}</span></>}</span>
          </span>
        );
      },
    },
    { id: "changed", header: "Changed", hideOnPhone: true, sortValue: (row) => row.modifiedAt, cell: (row) => (row.modifiedAt ? <span className="storage-dim">{dateOf(row.modifiedAt)}</span> : <span className="storage-dim">—</span>) },
  ];
  const trashColumns: Array<TableColumn<TrashItem>> = [
    { id: "name", header: "Item", sortValue: (item) => item.name, cell: (item) => (
      <span className="storage-name">
        <span className="storage-name__line"><span className="storage-name__main">{item.name}</span>{item.kind === "folder" && <Tag>folder</Tag>}</span>
        <span className="storage-name__sub">{item.partly ? "Partly deleted. It cannot be put back." : item.from === null ? "Its record is missing, so it cannot be put back." : item.from.includes("/") ? `From ${item.from.split("/").slice(0, -1).join("/")}` : "From the drive's top folder"}</span>
      </span>
    ) },
    { id: "size", header: "Size", sortValue: (item) => item.bytes, cell: (item) => <span className="storage-size__text">{item.partly ? "—" : sizeWords(item)}</span> },
    { id: "deleted", header: "Deleted", sortValue: (item) => item.deletedAt, cell: (item) => <RelativeTime at={item.deletedAt} now={Date.now()} fallback="—" /> },
    ...(mayDelete && !readOnly ? [{
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "storage-actions-cell", cell: (item: TrashItem) => (
        <span className="storage-actions">
          {item.from !== null && !item.partly && <Button risk={riskOf("storage.files.restore")} aria-label={`Put ${item.name} back`} onClick={() => start({ operationId: "storage.files.restore", title: `Put ${item.name} back`, parameters: { drive, ids: [item.id] }, preview: <span>Moves it back to <code>{item.from}</code> on {label}. If an item with that name is there now, nothing is moved.</span> })}>Put back</Button>}
          <Button risk={riskOf("storage.files.trash.empty")} aria-label={`Delete ${item.name} for good`} onClick={() => start(forGood([item], `Delete ${item.name} for good`))}>Delete for good…</Button>
        </span>
      ),
    }] : []),
  ];

  const steps = folder ? folder.split("/") : [];
  const room = inTrash ? waiting : list?.drive ?? waiting;
  const items = waiting?.items ?? [];

  return (
    <>
      {dialog}
      <div className="storage-files-head">
        <Button variant="ghost" onClick={() => onPlace(null)}>Back to Storage</Button>
        <Segmented<"files" | "trash"> label="Show" value={inTrash ? "trash" : "files"} onChange={(next) => onPlace({ drive, folder: next === "trash" ? "" : folder, trash: next === "trash" })} options={[{ value: "files", label: "Files" }, { value: "trash", label: "Trash", count: waiting ? items.length + waiting.left : undefined }]} />
        {room && room.sizeBytes !== null && room.freeBytes !== null && <span className="storage-files-head__room"><UsageMeter used={room.sizeBytes - room.freeBytes} size={room.sizeBytes} label={label} /></span>}
      </div>
      {readOnly && <Notice tone="warning" title="The drive is mounted read-only">Its files can be opened here and not deleted.</Notice>}

      {!inTrash && (
        <Panel
          title={`Files on ${label}`}
          count={list ? list.entries.length + list.left : undefined}
          meta={measuring ? <span role="status">{measuring === "long" ? "measuring for up to 2 minutes…" : "measuring…"}</span> : undefined}
          actions={!measuring && list && unfinished.length > 0 ? <Button onClick={() => void measureLonger()}>Measure for up to 2 minutes</Button> : undefined}
          footer={list && mayDelete && !closed ? (
            <span className="storage-chosen">
              <span role="status">{chosen.length ? <>{countOf(chosen.length, "item")} selected, <b>{totalWords(chosen.map((row) => row.size ?? { bytes: null, finished: row.kind !== "folder" }))}</b></> : "Tick the items to delete. They go to the trash on this drive first."}</span>
              {chosen.length > mostAtOnce && <span className="storage-dim">Up to {mostAtOnce} at once.</span>}
              <Button variant="primary" risk={riskOf("storage.files.trash")} busy={preparing} disabled={!chosen.length || chosen.length > mostAtOnce} onClick={() => void remove()}>{preparing ? "Measuring…" : "Delete…"}</Button>
            </span>
          ) : undefined}
        >
          <nav className="storage-path" aria-label="Folder">
            {[label, ...steps].map((step, index) => {
              const target = steps.slice(0, index).join("/");
              return index === steps.length
                ? <span key={target} aria-current="location">{step}</span>
                : <span key={target}><button type="button" className="storage-open" onClick={() => onPlace({ drive, folder: target, trash: false })}>{step}</button><i aria-hidden="true">/</i></span>;
            })}
          </nav>
          {problem && <Notice tone="danger" live className="storage-inset" title="The folder could not be opened" action={<Button onClick={again}>Try again</Button>}>{problem}</Notice>}
          {measureProblem && <Notice tone="warning" live className="storage-inset" onDismiss={() => setMeasureProblem(null)}>{measureProblem}</Notice>}
          {list?.usesUnknown && mayDelete && <Notice tone="warning" className="storage-inset" title="Nothing can be deleted now" action={<Button onClick={again}>Try again</Button>}>{list.usesUnknown}</Notice>}
          {list?.blocked && <Notice className="storage-inset" title="Files in this folder are not deleted here">{list.blocked.words} <WhereTo blocked={list.blocked} /></Notice>}
          {list && (list.more || list.left > 0 || !list.finished) && <Notice className="storage-inset">{list.finished ? `This folder holds ${list.more ? "more than " : ""}${list.entries.length + list.left} items. The page shows its folders and largest files, ${list.entries.length} in all.` : "The drive answered slowly, so some items have no size or date."}</Notice>}
          {!problem && (
            <Table
              key={key}
              caption={`What is in ${folder ? `${label}/${folder}` : label}`}
              columns={fileColumns}
              rows={rows}
              rowKey={(row) => row.name}
              defaultSort={{ column: "size", direction: "descending" }}
              empty={list ? "This folder is empty." : "Opening the folder…"}
            />
          )}
        </Panel>
      )}

      {inTrash && (
        <Panel
          title={`Trash on ${label}`}
          count={waiting ? items.length + waiting.left : undefined}
          meta={items.length ? <>takes <b>{totalWords(items)}</b></> : undefined}
          actions={mayDelete && !readOnly && items.length > 0 ? <Button variant="primary" risk={riskOf("storage.files.trash.empty")} onClick={() => start(forGood(items, `Empty the trash on ${label}`))}>Empty trash…</Button> : undefined}
          footer={items.length ? <span className="storage-rule">Items stay in the trash until you delete them for good. The drive has their room again after that.{waiting && waiting.left > 0 ? ` The newest ${items.length} are listed. Empty the trash again for the other ${waiting.left}.` : ""}</span> : undefined}
        >
          {trashProblem && <Notice tone="danger" live className="storage-inset" title="The trash could not be read" action={<Button onClick={again}>Try again</Button>}>{trashProblem}</Notice>}
          {!trashProblem && (
            <Table
              caption={`Deleted items on ${label}`}
              columns={trashColumns}
              rows={items}
              rowKey={(item) => item.id}
              defaultSort={{ column: "deleted", direction: "descending" }}
              empty={waiting ? <EmptyState title="The trash is empty">Items you delete from {label} are kept here until you empty the trash.</EmptyState> : "Reading the trash…"}
            />
          )}
        </Panel>
      )}
    </>
  );
}
