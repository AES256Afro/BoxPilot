import { useCallback, useEffect, useState } from "react";
import { openActivity, openView } from "../../activityEvents";
import { countOf } from "../../data";
import { Button, Checkbox, EmptyState, Field, Notice, Panel, RelativeTime, StatusChip, Switch, Table, TextInput, type Status, type TableColumn } from "../../ui";
import type { OverviewReport, OverviewRow, OverviewTarget } from "./everything";

/*
 * Updates, Schedule: the update window (server/update-window.mjs says what goes in, and
 * server/update-nights.mjs runs it). The hours and the kinds, what goes in by itself and what waits
 * for the owner with the reason, and what the last nights did. The owner sets it; everybody sees it.
 */

type Kind = "security" | "tools" | "apps" | "node" | "repositories";
interface NightItem { id: string; kind: Kind; name: string; where: string | null; from: string | null; to: string | null; count: number | null }
interface NightEntry extends NightItem { result: "updated" | "failed" | "not-started"; reason: string | null; jobId: string | null; at: string }
interface Night {
  key: string; openedAt: string; closedAt: string | null; running: (NightItem & { jobId: string | null; at: string }) | null; waitingFor: string | null;
  stopped: string | null; done: NightEntry[]; left: NightItem[];
}
interface WindowSettings { enabled: boolean; startsAt: string; endsAt: string; kinds: Kind[] }
export interface WindowStatus {
  settings: WindowSettings & { by: string | null };
  next: { startsAt: string; endsAt: string; open: boolean } | null;
  /** Why nothing may start in the name of who turned it on. */
  blocked: string | null;
  open: Night | null; nights: Night[]; zone: string; generatedAt: string;
}
export interface OwnSchedule { id: string; operationId: string; title: string; cadence: string; subject: string | null; enabled: boolean }

export interface UpdateWindow {
  status: WindowStatus | null; error: string | null; saving: boolean; saveError: string | null;
  read: () => Promise<void>;
  save: (patch: Partial<WindowSettings>) => Promise<boolean>;
}

/** The window's settings and nights, read once and again when asked. */
export function useUpdateWindow(csrfToken: string, onSaved: () => void): UpdateWindow {
  const [status, setStatus] = useState<WindowStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const read = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/updates/window");
      const body = (await response.json().catch(() => ({}))) as WindowStatus & { error?: string };
      if (!response.ok || !Array.isArray(body.nights)) throw new Error(body.error ?? "The update window could not be read");
      setStatus(body);
      setError(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "The update window could not be read");
    }
  }, []);
  useEffect(() => { void read(); }, [read]);
  const save = useCallback(async (patch: Partial<WindowSettings>) => {
    setSaving(true);
    setSaveError(null);
    try {
      const response = await fetch("/api/v1/updates/window", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify(patch) });
      const body = (await response.json().catch(() => ({}))) as WindowStatus & { error?: string };
      if (!response.ok || !Array.isArray(body.nights)) throw new Error(body.error ?? "The update window could not be saved");
      setStatus(body);
      onSaved();
      return true;
    } catch (requestError) {
      setSaveError(requestError instanceof Error ? requestError.message : "The update window could not be saved");
      return false;
    } finally {
      setSaving(false);
    }
  }, [csrfToken, onSaved]);
  return { status, error, saving, saveError, read, save };
}

const kinds: Array<{ id: Kind; label: string; description: string }> = [
  { id: "security", label: "Ubuntu's security updates", description: "PHP and Python from Ubuntu among them. Its other updates wait for you." },
  { id: "tools", label: "Command-line tools", description: "Patch releases of npm packages, Composer and pipx tools, three days after BoxPilot first sees them." },
  { id: "apps", label: "Apps", description: "Patch releases only. The app is backed up and restarts; the version before comes back if the new one is not well." },
  { id: "node", label: "Node.js", description: "The newest release of each line on this server. BoxPilot restarts for its own, and goes back if it does not run on it." },
  { id: "repositories", label: "Your GitHub repositories", description: "Patch releases Dependabot offers, merged once their checks pass. A merge can put a website live." },
];
const results: Record<NightEntry["result"], { status: Status; label: string }> = {
  updated: { status: "good", label: "Updated" }, failed: { status: "danger", label: "Did not hold" }, "not-started": { status: "warning", label: "Could not start" },
};
const shownNights = 5;

const versions = ({ from, to, count }: Pick<NightItem, "from" | "to" | "count">) => (count ? countOf(count, "package") : from && to ? `${from} to ${to}` : "");
/** A night's own words: what it did, in counts, or why it did nothing. */
function nightSaid(night: Night): { status: Status; label: string } {
  const of = (result: NightEntry["result"]) => night.done.filter((entry) => entry.result === result).length;
  const [updated, failed, refused] = [of("updated"), of("failed"), of("not-started")];
  const parts = [updated && `${updated} updated`, failed && `${failed} did not hold`, refused && `${refused} could not start`, night.left.length && `${night.left.length} left`].filter(Boolean);
  if (!parts.length) return night.stopped ? { status: "neutral", label: "Did not run" } : { status: "good", label: "Nothing was waiting" };
  return { status: failed ? "danger" : refused || night.left.length ? "warning" : "good", label: parts.join(", ") };
}

/** On Everything while the window is off: how much of what is behind it would take, and one press to turn it on. */
export function WindowOffer({ report, window, open }: { report: OverviewReport | null; window: UpdateWindow; open: () => void }) {
  const { status, saving, saveError, save } = window;
  if (!status || status.settings.enabled) return null;
  const { startsAt, endsAt } = status.settings;
  const takes = (report?.groups ?? []).flatMap((group) => group.rows).filter((row) => row.state === "behind" && row.window?.runs).length;
  return (
    <Notice title="Small updates can install themselves at night" action={<Button busy={saving} onClick={() => void save({ enabled: true })}>Turn it on</Button>}>
      {saveError ? `This was not saved: ${saveError}` : <>From {startsAt} to {endsAt}: security updates, patch releases and Node.js, one at a time. An app or a Node.js that is not well afterwards goes back to the version before.{takes > 0 && ` ${takes} of what is behind would go in.`} <button type="button" className="updates-link" onClick={open}>See the schedule</button></>}
    </Notice>
  );
}

export interface ScheduleTabProps {
  window: UpdateWindow;
  report: OverviewReport | null;
  /** The owner's: every update in the window is approved in their name. */
  owner: boolean;
  /** What is behind is being read. */
  loading: boolean;
  /** Whether BoxPilot has the token that may update the repositories. */
  writer: boolean;
  addToken: () => void;
  /** The owner's own schedules that update something. */
  schedules: OwnSchedule[];
  open: (target: OverviewTarget) => void;
}

export default function ScheduleTab({ window, report, loading, owner, writer, addToken, schedules, open }: ScheduleTabProps) {
  const { status, error, saving, saveError, read, save } = window;
  const [draft, setDraft] = useState<Partial<WindowSettings>>({});
  if (!status) {
    return error
      ? <Notice tone="danger" live title="The update window could not be read" action={<Button onClick={() => void read()}>Try again</Button>}>{error}</Notice>
      : <Panel padded title="Update window"><p className="updates-note">Reading the update window…</p></Panel>;
  }
  const { settings, next } = status;
  const now = Date.parse(status.generatedAt);
  const wanted = { startsAt: draft.startsAt ?? settings.startsAt, endsAt: draft.endsAt ?? settings.endsAt, kinds: draft.kinds ?? settings.kinds };
  const changed = wanted.startsAt !== settings.startsAt || wanted.endsAt !== settings.endsAt || wanted.kinds.join() !== settings.kinds.join();
  const store = async (patch: Partial<WindowSettings>) => { if (await save(patch)) setDraft({}); };
  const tick = (kind: Kind, on: boolean) => setDraft({ ...draft, kinds: kinds.map(({ id }) => id).filter((id) => (id === kind ? on : wanted.kinds.includes(id))) });

  const behind = (report?.groups ?? []).flatMap((group) => group.rows).filter((row) => row.state === "behind" && row.window);
  const unread = loading ? "Reading what is behind…" : "What is behind could not be read. Everything says why.";
  const itself = behind.filter((row) => row.window!.runs);
  const yours = behind.filter((row) => !row.window!.runs);
  const night = (key: string) => new Date(key).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", timeZone: status.zone });
  const what = (row: OverviewRow) => <span className="updates-runtime"><button type="button" className="updates-link updates-link--name" onClick={() => open(row.open)}>{row.name}</button>{row.where && <span className="updates-runtime__sub">{row.where}</span>}</span>;
  const step = (row: OverviewRow) => <span className="updates-version">{row.kind === "packages" ? `${row.waiting} waiting` : `${row.installed ?? "not read"} to ${row.newest ?? "not read"}`}</span>;
  const itselfColumns: Array<TableColumn<OverviewRow>> = [
    { id: "what", header: "What", cell: what }, { id: "step", header: "From and to", cell: step },
    {
      id: "when", header: "When", cell: (row) => {
        const settles = Date.parse(row.window!.from ?? "") > now;
        return <span className="updates-runtime"><span>{settles ? `From ${night(row.window!.from!)}` : settings.enabled ? "In the next window" : "Once the window is on"}</span>
          {settles && <span className="updates-runtime__sub">three days after BoxPilot first saw it</span>}
          {row.kind === "packages" && row.waiting! > row.securityCount! && <span className="updates-runtime__sub">{countOf(row.securityCount!, "security update")}; the others wait for you</span>}
          {row.next?.by === "itself" && <span className="updates-runtime__sub">or before that: {row.next.when}</span>}</span>;
      },
    },
  ];
  const yourColumns: Array<TableColumn<OverviewRow>> = [
    { id: "what", header: "What", cell: what }, { id: "step", header: "From and to", cell: step },
    { id: "why", header: "Why it waits for you", cell: (row) => <span className="updates-runtime"><span>{row.window!.why}</span>{row.next?.by === "itself" && <span className="updates-runtime__sub">A schedule of yours takes it: {row.next.when}</span>}</span> },
  ];
  const nightOf = (entry: Night) => {
    const said = nightSaid(entry);
    return (
      <li key={entry.key} className="updates-nights__night">
        <details>
          <summary><span>{night(entry.key)}</span><StatusChip status={said.status}>{said.label}</StatusChip></summary>
          {entry.stopped && <p className="updates-note">{entry.stopped}.</p>}
          {!entry.stopped && !entry.done.length && !entry.left.length && <p className="updates-note">Everything the window installs was up to date.</p>}
          <ul className="updates-nights__list">
            {entry.done.map((item) => <li key={`${item.id}-${item.at}`}><span className="updates-runtime"><span><strong>{item.name}</strong> {versions(item)}</span>{item.where && <span className="updates-runtime__sub">{item.where}</span>}{item.reason && <span className="updates-runtime__sub">{item.reason}</span>}</span><span className="updates-nights__result"><StatusChip status={results[item.result].status}>{results[item.result].label}</StatusChip>{item.jobId && <button type="button" className="updates-link" aria-label={`See the job: ${item.name}`} onClick={() => openActivity(item.jobId!)}>See the job</button>}</span></li>)}
            {entry.left.map((item) => <li key={`left-${item.id}`}><span><strong>{item.name}</strong> {versions(item)}</span><StatusChip status="neutral">Left for another night</StatusChip></li>)}
          </ul>
        </details>
      </li>
    );
  };
  const running = status.open?.running;

  return (
    <div className="updates-runtimes">
      {error && <Notice tone="warning" title="This could not be read again" action={<Button onClick={() => void read()}>Try again</Button>}>{error}</Notice>}
      {settings.enabled && status.blocked && (
        <Notice tone="warning" title="The window is on, but nothing starts in it" action={status.blocked.startsWith("Approvals") ? <Button onClick={() => openView("settings", { tab: "approvals" })}>Open Approvals</Button> : undefined}>{status.blocked}.</Notice>
      )}
      {status.open && <Notice title={running ? `Updating now: ${running.name} ${versions(running)}` : "The window is open"} action={running?.jobId ? <Button onClick={() => openActivity(running.jobId!)}>See the job</Button> : undefined}>{status.open.waitingFor ? `Waiting: ${status.open.waitingFor}.` : `Until ${settings.endsAt}, one update at a time.`}</Notice>}

      <Panel
        padded className="updates-window" title="Update window" count={{ status: settings.enabled ? "good" : "neutral", label: settings.enabled ? "on" : "off" }}
        meta={next && !next.open ? <>next <RelativeTime at={next.startsAt} now={now} /></> : undefined}
        footer={<>Server time ({status.zone}). BoxPilot waits while a job, a backup or an upgrade runs, starts one update at a time, and stops for the night after two that did not hold. You get one message afterwards, only when something was updated or went wrong.</>}
      >
        <Switch
          checked={settings.enabled} busy={saving} disabled={!owner} onChange={(enabled) => void store(enabled ? { ...wanted, enabled } : { enabled })} label="Install small updates by themselves"
          description={`Every day from ${settings.startsAt} to ${settings.endsAt}, as jobs in ${settings.by ? `${settings.by}'s name` : settings.enabled ? "the owner's name" : "the name of the owner who turns it on"}.`}
        />
        <div className="updates-window__hours">
          <Field label="From"><TextInput type="time" value={wanted.startsAt} disabled={!owner} onValueChange={(startsAt) => setDraft({ ...draft, startsAt })} /></Field>
          <Field label="Until"><TextInput type="time" value={wanted.endsAt} disabled={!owner} onValueChange={(endsAt) => setDraft({ ...draft, endsAt })} /></Field>
        </div>
        <fieldset className="updates-window__kinds">
          <legend>What goes in by itself</legend>
          {kinds.map(({ id, label, description }) => <Checkbox key={id} label={label} description={description} disabled={!owner} checked={wanted.kinds.includes(id)} onChange={(on) => tick(id, on)} />)}
          {owner && wanted.kinds.includes("repositories") && !writer && <p className="updates-note">Your repositories need a GitHub token first. <button type="button" className="updates-link" onClick={addToken}>Add a token</button></p>}
        </fieldset>
        {saveError && <Notice tone="danger" live title="This was not saved">{saveError}</Notice>}
        {owner ? changed && <div className="updates-install__actions"><Button variant="primary" busy={saving} onClick={() => void store(wanted)}>Save</Button><Button variant="ghost" disabled={saving} onClick={() => setDraft({})}>Undo</Button></div> : <p className="updates-note">Only the owner changes this.</p>}
      </Panel>

      <Panel title="Goes in by itself" count={report ? itself.length : undefined}>
        <Table caption="Goes in by itself" columns={itselfColumns} rows={itself} rowKey={(row) => row.id} empty={report ? <EmptyState title="Nothing waits for the window">What BoxPilot can install in it is up to date.</EmptyState> : unread} />
      </Panel>

      <Panel
        title="Waits for you" count={report ? yours.length : undefined}
        footer="Your repositories are not in this list. Everything shows what waits in each, and what the window or GitHub merges by itself."
      >
        <Table caption="Waits for you" columns={yourColumns} rows={yours} rowKey={(row) => row.id} empty={report ? <EmptyState title="Nothing waits for you">Bigger versions, and what everything else runs on, are listed here with the reason.</EmptyState> : unread} />
      </Panel>

      {schedules.length > 0 && (
        <Panel title="Your own schedules" count={schedules.length} footer={<button type="button" className="updates-link" onClick={() => openView("automations", { tab: "schedules" })}>Change them in Automations, Schedules</button>}>
          <ul className="updates-offers">
            {schedules.map((schedule) => <li key={schedule.id} className="updates-offers__row"><span className="updates-runtime"><strong>{schedule.title}{schedule.subject ? `: ${schedule.subject}` : ""}</strong><span className="updates-runtime__sub">{schedule.cadence}</span></span>{!schedule.enabled && <StatusChip status="neutral">Paused</StatusChip>}</li>)}
          </ul>
        </Panel>
      )}

      <Panel title="Last nights" count={status.nights.length || undefined}>
        {status.nights.length === 0 ? <EmptyState title="No nights yet">{settings.enabled ? "The first window writes what it did here." : "Each night the window is on is listed here."}</EmptyState> : (
          <>
            <ul className="updates-nights">{status.nights.slice(0, shownNights).map(nightOf)}</ul>
            {status.nights.length > shownNights && <details className="updates-everything__current"><summary>Show {status.nights.length - shownNights} more</summary><ul className="updates-nights">{status.nights.slice(shownNights).map(nightOf)}</ul></details>}
          </>
        )}
      </Panel>
    </div>
  );
}
