import { useState } from "react";
import { countOf } from "../../data";
import { Button, EmptyState, Notice, Panel, RelativeTime, Segmented, StatusChip, Table, type Status, type TableColumn } from "../../ui";

/*
 * Updates, Everything: one row for each thing on this server that can be out of date, whatever
 * updates it. The states, reasons and what happens next come from the server
 * (server/updates-overview.mjs); a part that could not be read is a row that says so. Each row leads
 * to the page that updates it: nothing is run from here.
 */

type RowState = "current" | "behind" | "held" | "unknown";
export interface OverviewTarget { view: string; tab?: string; app?: string }
export interface OverviewRow {
  id: string; kind: string; name: string; installed: string | null; newest: string | null; state: RowState; reason: string | null; security: boolean;
  /** Ubuntu's packages are counted, not versioned: how many wait, and how many more are in the rows beside it. */
  waiting?: number; securityCount?: number; elsewhere?: number;
  next: { by: "you" | "itself"; when: string | null; only: "security" | null } | null;
  open: OverviewTarget; notes?: string | null; role?: string; where?: string; step?: "major" | "minor" | "patch" | null;
}
export interface OverviewReport {
  groups: Array<{ id: string; title: string; rows: OverviewRow[]; unwatched?: Array<{ id: string; name: string; why?: string }> }>;
  counts: Record<RowState | "total" | "security", number>;
  catalog: { version: string | null; newerBoxPilot: string | null };
  read: { lists: string | null; boxpilot: string | null; node: string | null; tools?: string | null };
  generatedAt: string;
}

/** The page's verdict: green only when every row was read and none is behind. */
export function overviewVerdict(report: OverviewReport | null, loading: boolean): { status: Status; label: string } {
  if (!report) return { status: "unknown", label: loading ? "Checking…" : "Not read" };
  const { behind, unknown, held, security } = report.counts;
  if (behind) return { status: "warning", label: security ? `${behind} behind, ${countOf(security, "security update")}` : `${behind} behind` };
  if (unknown) return { status: "unknown", label: `${unknown} could not be checked` };
  return held ? { status: "neutral", label: `Nothing waiting, ${held} held back` } : { status: "good", label: "Everything is up to date" };
}

const chips: Record<RowState, { status: Status; label: string }> = {
  current: { status: "good", label: "Up to date" }, behind: { status: "warning", label: "Update available" },
  held: { status: "neutral", label: "Held back" }, unknown: { status: "unknown", label: "Could not be checked" },
};

type Filter = "all" | RowState;

export interface EverythingTabProps {
  report: OverviewReport | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
  open: (target: OverviewTarget) => void;
}

function runsNow(row: OverviewRow) {
  if (row.kind !== "packages") return <span className="updates-version">{row.installed ?? "not read"}</span>;
  const elsewhere = row.elsewhere ? <span className="updates-runtime__sub">{countOf(row.elsewhere, "more package")} in the rows beside this one</span> : null;
  return <span className="updates-runtime"><span className="updates-version">{row.waiting ? `${row.waiting} waiting` : row.state === "unknown" ? "not known" : "none waiting"}</span>{Boolean(row.securityCount) && <span className="updates-runtime__sub">{countOf(row.securityCount!, "security update")} among them</span>}{elsewhere}</span>;
}

const placeOf = ({ view, tab }: OverviewTarget) => (view === "catalog" ? "Apps" : view === "system" ? "System" : tab === "runtimes" ? "Runtimes" : "Packages");

function whatNext(row: OverviewRow, open: EverythingTabProps["open"]) {
  const go = (words: string) => <button type="button" className="updates-link" aria-label={`${words}: ${row.name}`} onClick={() => open(row.open)}>{words}</button>;
  if (row.state === "current") return null;
  if (row.state === "unknown") return row.kind === "unread" ? go(`Open ${placeOf(row.open)}`) : null;
  if (row.state === "held") return go(row.open.view === "catalog" ? "Change it in Apps" : `Open ${placeOf(row.open)}`);
  if (row.next?.by === "itself") return <span className="updates-runtime"><span>{row.next.only ? "The security ones by themselves" : "By itself"}, {row.next.when}</span>{go(row.next.only ? `The others in ${placeOf(row.open)}` : `Or now, in ${placeOf(row.open)}`)}</span>;
  return go(`Update it in ${placeOf(row.open)}`);
}

export default function EverythingTab({ report, error, loading, retry, open }: EverythingTabProps) {
  const [filter, setFilter] = useState<Filter>("all");
  if (!report) {
    return error
      ? <Notice tone="danger" live title="What is up to date could not be read" action={<Button onClick={retry} busy={loading}>Try again</Button>}>{error}</Notice>
      : <Panel padded title="This server"><p className="updates-note">Reading what is installed and what is newest…</p></Panel>;
  }
  const now = Date.parse(report.generatedAt);
  const { counts } = report;
  // A state nothing is in any more would leave an empty page: it goes back to everything.
  const shown: Filter = filter !== "all" && counts[filter] === 0 ? "all" : filter;
  const columns: Array<TableColumn<OverviewRow>> = [
    { id: "what", header: "What", cell: (row) => <span className="updates-runtime"><button type="button" className="updates-link updates-link--name" onClick={() => open(row.open)}>{row.name}</button>{row.role === "boxpilot" && <span className="updates-runtime__sub">BoxPilot runs on it</span>}{row.where && <span className="updates-runtime__sub">{row.where}</span>}</span> },
    { id: "now", header: "Runs now", cell: runsNow },
    { id: "newest", header: "Newest", cell: (row) => (row.kind === "packages" ? <span className="updates-runtime__sub">{row.waiting ? "each listed under Packages" : "nothing newer known"}</span> : row.newest && row.notes ? <a className="updates-runtime__link updates-version" href={row.notes} target="_blank" rel="noreferrer" title="What changed">{row.newest}</a> : <span className="updates-version">{row.newest ?? "not read"}</span>) },
    { id: "state", header: "State", cell: (row) => <span className="updates-runtime"><StatusChip status={chips[row.state].status}>{row.state === "behind" && row.security ? "Security update" : row.state === "behind" && row.step === "major" ? "New major version" : chips[row.state].label}</StatusChip>{row.reason && <span className="updates-runtime__sub">{row.reason}</span>}</span> },
    { id: "next", header: "What happens next", cell: (row) => whatNext(row, open) },
  ];
  const table = (group: { title: string }, rows: OverviewRow[], more = "") => <Table className="updates-everything__table" caption={`${group.title}${more}`} columns={columns} rows={rows} rowKey={(row) => row.id} />;

  return (
    <div className="updates-runtimes">
      {error && <Notice tone="warning" title="This could not be read again" action={<Button onClick={retry} busy={loading}>Try again</Button>}>{error} What is below is from the read before.</Notice>}
      <Segmented<Filter> label="Which to show" className="updates-everything__filter" value={shown} onChange={setFilter} options={[
        { value: "all", label: "All", count: counts.total },
        { value: "behind", label: "Behind", count: counts.behind, disabled: !counts.behind },
        { value: "held", label: "Held back", count: counts.held, disabled: !counts.held },
        { value: "unknown", label: "Not checked", count: counts.unknown, disabled: !counts.unknown },
        { value: "current", label: "Up to date", count: counts.current, disabled: !counts.current },
      ]} />
      {report.groups.map((group) => {
        const rows = shown === "all" ? group.rows.filter((row) => row.state !== "current") : group.rows.filter((row) => row.state === shown);
        const current = shown === "all" ? group.rows.filter((row) => row.state === "current") : [];
        if (shown !== "all" && !rows.length) return null;
        const of = (state: RowState) => group.rows.filter((row) => row.state === state).length;
        const said = [[of("behind"), "behind"], [of("held"), "held back"], [of("unknown"), "not checked"], [of("current"), "up to date"]].filter(([count]) => count).map(([count, words]) => `${count} ${words}`).join(" · ");
        const apps = group.id === "apps";
        return (
          <Panel
            key={group.id} title={group.title} count={group.rows.length} meta={said || undefined}
            footer={apps ? (group.rows.length > 0 || Boolean(group.unwatched?.length)) && <span className="updates-runtimes__sources">
              {group.rows.length > 0 && <>Compared with the versions BoxPilot {report.catalog.version} brings. {report.catalog.newerBoxPilot ? `BoxPilot ${report.catalog.newerBoxPilot} is out and may bring newer ones.` : "Newer ones come with BoxPilot's own updates."}</>}
              {Boolean(group.unwatched?.length) && <> Not compared, because BoxPilot knows only the version you saved: {group.unwatched!.map((app, index) => <span key={app.id}>{index > 0 && ", "}<button type="button" className="updates-link" onClick={() => open({ view: "catalog", app: app.id })}>{app.name}</button></span>)}.</>}
            </span> : group.id === "tools" ? <span className="updates-runtimes__sources">
              Read: npmjs.com, PyPI and getcomposer.org <RelativeTime at={report.read.tools ?? null} now={now} fallback="never" />. BoxPilot looks every hour.
              {Boolean(group.unwatched?.length) && <> Not compared: {group.unwatched!.map((tool) => `${tool.name} (${tool.why})`).join(", ")}.</>}
            </span> : <span className="updates-runtimes__sources">Read: Ubuntu's package lists <RelativeTime at={report.read.lists} now={now} fallback="never" />, BoxPilot's releases <RelativeTime at={report.read.boxpilot} now={now} fallback="never" />, Node.js releases <RelativeTime at={report.read.node} now={now} fallback="never" />. BoxPilot looks every hour.</span>}
          >
            {rows.length > 0 && table(group, rows)}
            {!group.rows.length && <EmptyState title={apps ? "No apps to compare" : "Nothing to compare"}>{apps ? "Apps you install are listed here with their newest version." : "Check again reads the server once more."}</EmptyState>}
            {current.length > 0 && (
              <details className="updates-everything__current">
                <summary>{rows.length ? `Show ${current.length} up to date` : `All ${current.length} up to date`}</summary>
                {table(group, current, ", up to date")}
              </details>
            )}
          </Panel>
        );
      })}
    </div>
  );
}
