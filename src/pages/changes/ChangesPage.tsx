import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { countOf, type ViewName } from "../../data";
import { onPageRefresh } from "../../shell/refresh";
import { Button, EmptyState, Notice, PageHeader, Panel, Switch } from "../../ui";
import { ChangeList, type ChangeEntry } from "./ChangeList";
import "./changes.css";

/*
 * Changes (M60): BoxPilot's audit trail as a log of what changed on this server, newest first and
 * a day a panel. A job shows once, when it ended, with its log a click away; sign-ins, notices and
 * a job's steps show only when asked for. The owner reads every account's changes, anyone else
 * their own (the trail is who did what).
 */

interface ChangesPageProps {
  onNavigate: (view: ViewName) => void;
  now?: () => number;
}

interface Page { entries: ChangeEntry[]; next: string | null; everyone: boolean }

const dayOf = (at: string) => new Date(at).toDateString();
function dayWords(at: string, now: number) {
  const day = new Date(at);
  const today = new Date(now);
  const yesterday = new Date(now - 24 * 60 * 60_000);
  if (day.toDateString() === today.toDateString()) return "Today";
  if (day.toDateString() === yesterday.toDateString()) return "Yesterday";
  return day.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: day.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

export default function ChangesPage({ onNavigate, now = Date.now }: ChangesPageProps) {
  const [entries, setEntries] = useState<ChangeEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [everyone, setEveryone] = useState(true);
  const [everything, setEverything] = useState(false);
  const [state, setState] = useState<"reading" | "ready" | "failed">("reading");
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(0);

  const read = useCallback(async (before: string | null) => {
    const ask = ++asked.current;
    const query = new URLSearchParams({ limit: "50", ...(everything ? { everything: "1" } : {}), ...(before ? { before } : {}) });
    if (before) setMore(true); else setState((current) => (current === "ready" ? current : "reading"));
    try {
      const response = await fetch(`/api/v1/changes?${query}`);
      const body = (await response.json().catch(() => ({}))) as Partial<Page> & { error?: string };
      if (!response.ok || !Array.isArray(body.entries)) throw new Error(body.error ?? "The changes could not be read");
      if (ask !== asked.current) return;
      setEntries((current) => (before ? [...current, ...body.entries!] : body.entries!));
      setNext(body.next ?? null);
      setEveryone(body.everyone !== false);
      setError(null);
      setState("ready");
    } catch (requestError) {
      if (ask !== asked.current) return;
      setError(requestError instanceof Error ? requestError.message : "The changes could not be read");
      if (!before) setState("failed");
    } finally {
      if (ask === asked.current) setMore(false);
    }
  }, [everything]);

  useEffect(() => { void read(null); }, [read]);
  useEffect(() => onPageRefresh({ asked: () => read(null), job: () => read(null) }), [read]);

  const days = useMemo(() => {
    const groups: Array<{ day: string; at: string; entries: ChangeEntry[] }> = [];
    for (const entry of entries) {
      const day = dayOf(entry.at);
      const last = groups.at(-1);
      if (last?.day === day) last.entries.push(entry); else groups.push({ day, at: entry.at, entries: [entry] });
    }
    return groups;
  }, [entries]);

  const dayAgo = now() - 24 * 60 * 60_000;
  const failedToday = entries.filter((entry) => entry.failed && Date.parse(entry.at) >= dayAgo).length;
  const verdict = state === "failed" ? { status: "danger" as const, label: "Not read" }
    : state === "reading" ? { status: "unknown" as const, label: "Reading…" }
      : failedToday ? { status: "warning" as const, label: `${countOf(failedToday, "job")} failed in a day` }
        : { status: "good" as const, label: entries.length ? "Nothing failed in a day" : "Nothing yet" };

  return (
    <div className="changes-page">
      <PageHeader
        title="Changes"
        status={verdict}
        meta={state === "ready" ? <>{everyone ? "Every account's changes" : "Your own changes"} · <b>{entries.length}</b> shown{everything ? " · sign-ins and job steps included" : ""}</> : undefined}
        actions={<Button variant="ghost" onClick={() => void read(null)} busy={state === "reading" && entries.length > 0}>Check again</Button>}
        about={<>
          <p>What changed on this server and who changed it, newest first, from BoxPilot's audit trail: each job when it ended, and each schedule, automation, setting and person added or changed.</p>
          <p>Sign-ins, notices and the steps of a job (queued, approved) are left out unless you ask for them. The owner reads every account's changes; anyone else reads their own.</p>
        </>}
      />

      <div className="changes-toolbar">
        <Switch checked={everything} onChange={setEverything} label="Sign-ins and job steps too" />
      </div>

      {state === "failed" && <Notice tone="danger" title="The changes could not be read" action={<Button onClick={() => void read(null)}>Try again</Button>}>{error}</Notice>}
      {state === "ready" && entries.length === 0 && (
        <EmptyState title="No changes yet">{everyone ? "Jobs, schedules, settings and people show here as they change." : "What you change on this server shows here."}</EmptyState>
      )}

      {days.map((group) => (
        <Panel key={group.day} className="changes-day" title={dayWords(group.at, now())} count={{ status: group.entries.some((entry) => entry.failed) ? "danger" : "neutral", label: String(group.entries.length) }}>
          <ChangeList entries={group.entries} onOpen={onNavigate} showWho={everyone} label={`Changes, ${dayWords(group.at, now())}`} />
        </Panel>
      ))}

      {state === "ready" && error && <Notice tone="warning" live title="Older changes could not be read" onDismiss={() => setError(null)}>{error}</Notice>}
      {next && <div className="changes-more"><Button onClick={() => void read(next)} busy={more}>Show older</Button></div>}
    </div>
  );
}
