import { useCallback, useEffect, useRef, useState } from "react";
import { openActivity, openNotificationsEvent } from "../activityEvents";
import type { ViewName } from "../data";
import { alertDestination } from "../home/alertDestination";
import { relativeTime } from "../home/format";
import { readJson } from "../http";
import { Button, EmptyState, Facts, Notice, Segmented, Sheet, StatusChip, Tag, type Status } from "../ui";
import { BellIcon } from "./areaIcons";
import { PushPanel } from "./PushPanel";
import "./look.css";
import "./bar.css";
import "./notifications.css";

/*
 * The notification centre (M36): the bell in the top bar and what BoxPilot told the owner lately -
 * conditions raised and whether they have cleared, news, failed jobs pushed - with when, whether the
 * notification target took it, and a way to the page it is about. Read-only apart from "Mark all
 * seen", which moves this account's own marker. The server keeps the record
 * (server/notification-history.mjs) and cuts another account's entries back to their kind. Drawn
 * with the kit's Sheet, in the console's look wherever it opens (M33.13).
 *
 * Most of what is said is routine (a backup ran, a release is out), and the owner's server had 97
 * unread: the list opens on "Needs a look" when anything does - a condition still going, a
 * notification that failed to send, a failed job - with "Everything" beside it, and entries that
 * say the same thing one after another fold into one row with a count that opens to each.
 */

export interface NotificationEntry {
  id: string;
  kind: "alert" | "notice" | "job" | "approval";
  key: string;
  family: string;
  title: string;
  message: string | null;
  at: string;
  delivered: boolean;
  reason: "no-target" | "failed" | "held" | "muted" | null;
  deliveredAt: string | null;
  resolvedAt: string | null;
  live: boolean;
  /** A failed or cut-off job's entry: true once the job was dismissed or ran again (M88). */
  settled?: boolean;
}

export interface NotificationList { entries: NotificationEntry[]; seenAt: string | null; unseen: number; targetConfigured: boolean }

/** Where an entry leads: a job opens in Activity, everything else on the page that has its detail. */
export function destinationOf(entry: NotificationEntry): { kind: "activity"; jobId: string | null; label: string } | { kind: "view"; view: ViewName; label: string; tab?: string } {
  const [, subject] = entry.key.split(/:(.*)/s);
  if (entry.family === "job.failed" || entry.family === "approval.lapsed") return { kind: "activity", jobId: subject && entry.key !== entry.family ? subject : null, label: "Open in Activity" };
  // An approval pushed to a phone (M25.2): the job, where it can be reviewed; several at once, Today.
  if (entry.family === "approval.waiting") return subject && entry.key !== entry.family ? { kind: "activity", jobId: subject, label: "Open in Activity" } : { kind: "view", view: "today", label: "Open Today" };
  if (entry.family === "job.interrupted" || entry.family === "record.failed" || entry.family === "joblog.unreadable") return { kind: "activity", jobId: null, label: "Open Activity" };
  // Every condition and piece of news goes where Home's row for it goes, and where its message says (M88).
  const { view, tab, label } = alertDestination(entry.family);
  return { kind: "view", view, label, ...(tab ? { tab } : {}) };
}

/** Whether it arrived, in words, with the status that goes with them. */
export function deliveryOf(entry: NotificationEntry): { status: Status; words: string } {
  if (entry.delivered) return { status: "good", words: "Sent" };
  if (entry.reason === "no-target") return { status: "neutral", words: "Not sent: no target set" };
  if (entry.reason === "held") return { status: "neutral", words: "Held for quiet hours" };
  if (entry.reason === "muted") return { status: "neutral", words: "Not pushed: snoozed or switched off" };
  return { status: "warning", words: "Sending failed" };
}

/**
 * Whether an entry wants a person: a condition still going, a notification that failed to send, a
 * job that failed and has not been dealt with since. The server marks a failed job's entry
 * `settled` once the job was dismissed or ran again (M88); without that mark, "Needs a look" held
 * every failure for thirty days and never reached zero.
 */
export function needsALook(entry: NotificationEntry): boolean {
  if (entry.kind === "alert" && entry.live && !entry.resolvedAt) return true;
  if (!entry.delivered && entry.reason !== "no-target" && entry.reason !== "held" && entry.reason !== "muted") return true;
  return (entry.family === "job.failed" || entry.family === "job.interrupted") && entry.settled !== true;
}

/** Entries in the order given, those next to each other with the same family and title as one run. */
export function foldEntries(entries: NotificationEntry[]): NotificationEntry[][] {
  const runs: NotificationEntry[][] = [];
  for (const entry of entries) {
    const last = runs[runs.length - 1];
    if (last && last[0].family === entry.family && last[0].title === entry.title) last.push(entry);
    else runs.push([entry]);
  }
  return runs;
}

type Scope = "needs" | "all";

const pollMs = 60_000;
/** The most the server keeps (server/notification-history.mjs): a full list is the last hundred, not thirty days. */
const keptEntries = 100;
/** Open this long, the sheet has been read: closing it marks what it showed as seen (M88). */
const readForMs = 2_000;

export function NotificationCentre({ csrfToken, role = "owner", onNavigate }: { csrfToken: string; role?: string; onNavigate: (view: ViewName, options?: { tab?: string }) => void }) {
  const [list, setList] = useState<NotificationList | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // Which entries: the person's choice while the sheet is open; until they choose, "Needs a look" when anything does.
  const [scope, setScope] = useState<Scope | null>(null);
  // The folded runs a person opened, by their newest entry.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  // When the sheet opened, to tell a read from a click that opened and closed it.
  const openedAt = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await readJson<NotificationList>(await fetch("/api/v1/notifications"));
      if (!Array.isArray(body?.entries)) throw new Error("BoxPilot sent a list the page could not read");
      setList(body);
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "The notifications could not be read");
    }
  }, []);

  // A read when the page opens, one a minute while it is visible, and one each time the bell opens.
  useEffect(() => {
    if (typeof fetch !== "function") return undefined;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load(); }, pollMs);
    return () => window.clearInterval(timer);
  }, [load]);
  useEffect(() => { if (open) void load(); else { setScope(null); setUnfolded(new Set()); } }, [open, load]);
  useEffect(() => {
    const onOpen = () => { openedAt.current ??= Date.now(); setOpen(true); };
    window.addEventListener(openNotificationsEvent, onOpen);
    return () => window.removeEventListener(openNotificationsEvent, onOpen);
  }, []);
  // Seen up to the newest entry the list showed (M88 review): one that arrived after the list was read
  // was never on screen, so closing the sheet must not mark it seen with the rest.
  const markSeen = useCallback(async (upTo: string | null) => {
    try {
      const request: RequestInit = upTo
        ? { method: "POST", headers: { "X-BoxPilot-CSRF": csrfToken, "Content-Type": "application/json" }, body: JSON.stringify({ upTo }) }
        : { method: "POST", headers: { "X-BoxPilot-CSRF": csrfToken } };
      const body = await readJson<{ seenAt: string }>(await fetch("/api/v1/notifications/seen", request));
      setList((current) => (current ? { ...current, seenAt: body.seenAt, unseen: 0 } : current));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not mark them seen");
    }
  }, [csrfToken]);
  const unseen = list?.unseen ?? 0;
  const newestShown = (list?.entries ?? []).reduce<string | null>((newest, entry) => (newest === null || entry.at > newest ? entry.at : newest), null);
  const show = () => { openedAt.current = Date.now(); setOpen(true); };
  // Reading the list is seeing it: closed after a moment open, what it showed is marked seen, so the
  // badge does not ask again each morning. "Mark all seen" stays for a list never opened for long.
  const close = () => {
    const since = openedAt.current;
    openedAt.current = null;
    setOpen(false);
    if (since !== null && unseen > 0 && Date.now() - since >= readForMs) void markSeen(newestShown);
  };

  const go = (entry: NotificationEntry) => {
    const destination = destinationOf(entry);
    close();
    if (destination.kind === "activity") openActivity(destination.jobId ?? undefined);
    else if (destination.tab) onNavigate(destination.view, { tab: destination.tab });
    else onNavigate(destination.view);
  };

  const now = Date.now();
  const capped = (list?.entries.length ?? 0) >= keptEntries;
  const isNew = (entry: NotificationEntry) => !list?.seenAt || entry.at > list.seenAt;
  const needing = (list?.entries ?? []).filter(needsALook);
  const shownScope: Scope = scope ?? (needing.length ? "needs" : "all");
  const runs = foldEntries(shownScope === "needs" ? needing : list?.entries ?? []);
  const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

  const row = (entry: NotificationEntry) => {
    const delivery = deliveryOf(entry);
    const destination = destinationOf(entry);
    const fresh = isNew(entry);
    return (
      <li key={entry.id} className="notifications-entry" data-new={fresh || undefined}>
        <div className="notifications-entry__head">
          <strong>{entry.title}</strong>
          {fresh && <Tag tone="accent">New</Tag>}
        </div>
        {entry.message && <p className="notifications-entry__message">{entry.message}</p>}
        <div className="notifications-entry__meta">
          <time dateTime={entry.at} title={new Date(entry.at).toLocaleString()}>{relativeTime(entry.at, now)}</time>
          <StatusChip status={delivery.status}>{delivery.words}</StatusChip>
          {entry.kind === "alert" && (entry.resolvedAt
            ? <StatusChip status="good">Cleared {relativeTime(entry.resolvedAt, now)}</StatusChip>
            : entry.live ? <StatusChip status="warning">Still going</StatusChip> : null)}
          <Button variant="ghost" className="notifications-entry__go" onClick={() => go(entry)}>{destination.label}</Button>
        </div>
      </li>
    );
  };

  return (
    <>
      <button className="bar-button bar-bell" data-live={unseen > 0 || undefined} type="button" aria-expanded={open} aria-haspopup="dialog" aria-label={unseen ? `Notifications, ${unseen} new` : "Notifications"} onClick={() => (open ? close() : show())}>
        <BellIcon aria-hidden="true" />
        {unseen > 0 && <span className="bar-badge" aria-hidden="true">{unseen > 99 ? "99+" : unseen}</span>}
      </button>
      {open && (
        <Sheet title="Notifications" kicker={unseen ? `${unseen} new` : capped ? `The last ${keptEntries}` : "The last thirty days"} side="right" className="look-console notifications-sheet" focusFirstField={false} onClose={close}>
          {(list || unseen > 0) && (
            <div className="notifications-head">
              {list && <Facts><b>{list.entries.length}</b> {list.entries.length === 1 ? "entry" : "entries"}{capped ? " (the most kept)" : ""} · <b>{unseen}</b> new · target <b>{list.targetConfigured ? "set" : "not set"}</b></Facts>}
              {unseen > 0 && <Button variant="ghost" onClick={() => void markSeen(newestShown)}>Mark all seen</Button>}
            </div>
          )}
          {problem && <Notice tone="danger" live title="The notifications could not be read">{problem}</Notice>}
          {list && !list.targetConfigured && (
            <Notice tone="warning" action={<Button onClick={() => { close(); onNavigate("settings", { tab: "notifications" }); }}>Set one in Settings</Button>}>
              No notification target is set, so none of this reached your phone.
            </Notice>
          )}
          {!list && !problem && <p className="notifications-quiet">Reading…</p>}
          {list && list.entries.length === 0 && <EmptyState title="Nothing in the last thirty days">Disk space, drive health, failed backups and new releases show up here.</EmptyState>}
          {list && list.entries.length > 0 && (
            <Segmented<Scope> label="Which notifications" className="notifications-scope" value={shownScope} onChange={setScope}
              options={[{ value: "needs", label: "Needs a look", count: needing.length }, { value: "all", label: "Everything", count: list.entries.length }]} />
          )}
          {list && list.entries.length > 0 && runs.length === 0 && (
            <EmptyState title="Nothing needs a look" action={<Button onClick={() => setScope("all")}>Show everything</Button>}>
              {capped ? `Among the last ${keptEntries} notifications, no condition is still going, every one was sent` : "No condition is still going, every notification was sent"}, and no failed job is waiting on you.
            </EmptyState>
          )}
          {list && runs.length > 0 && (
            <ul className="notifications-list" aria-label="What BoxPilot told you">
              {runs.map((run) => {
                if (run.length === 1) return row(run[0]);
                // The same thing said several times running: one row, newest first, that opens to each.
                const [newest] = run;
                const shown = unfolded.has(newest.id);
                const fresh = run.filter(isNew).length;
                const toggle = () => setUnfolded((current) => { const next = new Set(current); if (next.has(newest.id)) next.delete(newest.id); else next.add(newest.id); return next; });
                return (
                  <li key={`run-${newest.id}`} className="notifications-run" data-new={fresh > 0 || undefined}>
                    <div className="notifications-entry__head">
                      <strong>{newest.title}</strong>
                      {fresh > 0 && <Tag tone="accent">{fresh === run.length ? "New" : `${fresh} new`}</Tag>}
                    </div>
                    <div className="notifications-entry__meta">
                      <span>{run.length} times, latest <time dateTime={newest.at} title={new Date(newest.at).toLocaleString()}>{relativeTime(newest.at, now)} at {clock(newest.at)}</time></span>
                      <Button variant="ghost" className="notifications-entry__go" aria-expanded={shown} onClick={toggle}>{shown ? "Hide them" : `Show all ${run.length}`}</Button>
                      <Button variant="ghost" onClick={() => go(newest)}>{destinationOf(newest).label}</Button>
                    </div>
                    {shown && <ul className="notifications-run__entries" aria-label={`${newest.title}, each time`}>{run.map(row)}</ul>}
                  </li>
                );
              })}
            </ul>
          )}
          {/* Approvals pushed to a phone (M25.2), folded under what happened (M50): the bell opened on the set-up, and the list was a scroll away. */}
          {role !== "viewer" && <details className="notifications-push"><summary>Approvals on your phone</summary><PushPanel csrfToken={csrfToken} role={role} /></details>}
        </Sheet>
      )}
    </>
  );
}

export default NotificationCentre;
