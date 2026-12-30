import { useState, type ReactNode } from "react";
import { countOf } from "../../data";
import { Button, EmptyState, Notice, Panel, RelativeTime, Segmented, StatusChip, Table, type Status, type TableColumn } from "../../ui";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { moveOperation, moveRisk } from "./moves";
import { ConnectSources, repositoryRows, sourceView, type SourceActions } from "./SourcePanels";
import { SourceSheets, type SourceSheet } from "./SourceSheets";
import { stateChips as chips, type Need, type OverviewGroup, type OverviewReport, type OverviewRow, type OverviewTarget, type RowState } from "./everything";

/*
 * Updates, Everything: one row for each thing on this server that can be out of date, whatever
 * updates it, and for the owner their repositories and websites. The states, reasons and what
 * happens next come from the server (server/updates-overview.mjs); a part that could not be read is
 * a row that says so. A row's Update starts the operation the server named for it, and its name
 * leads to the page with the rest about it.
 */

/** The page's verdict: green only when every row was read and none is behind, and about no more than was read. */
export function overviewVerdict(report: OverviewReport | null, loading: boolean): { status: Status; label: string } {
  if (!report) return { status: "unknown", label: loading ? "Checking…" : "Not read" };
  const { behind, unknown, held, security } = report.counts;
  if (behind) return { status: "warning", label: security ? `${behind} behind, ${countOf(security, "security update")}` : `${behind} behind` };
  if (unknown) return { status: "unknown", label: `${unknown} could not be checked` };
  return held ? { status: "neutral", label: `Nothing waiting, ${held} held back` } : { status: "good", label: report.connect && !report.connect.length ? "Everything is up to date" : "This server is up to date" };
}

type Filter = "all" | RowState;
/** A list longer than this shows its first rows and folds the rest. */
const longList = { over: 12, shown: 8 };

export interface EverythingTabProps {
  report: OverviewReport | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
  open: (target: OverviewTarget) => void;
  csrfToken: string;
  /** Reads the list again after a choice made here. */
  reread: () => void;
  /** Said above the list: what is being updated, and the update window while it is off. */
  offer?: ReactNode;
  role: string;
  start: (operation: PendingOperation) => void;
  /** Opens the sheet that updates these rows. */
  choose: (rows: string[]) => void;
  /** Asks for a token, or for a choice only the owner can make. */
  ask: (need: Need) => void;
}

function runsNow(row: OverviewRow) {
  if (row.kind !== "packages") return <span className="updates-version">{row.installed ?? "not read"}</span>;
  const elsewhere = row.elsewhere ? <span className="updates-runtime__sub">{countOf(row.elsewhere, "more package")} in the rows beside this one</span> : null;
  return <span className="updates-runtime"><span className="updates-version">{row.waiting ? `${row.waiting} waiting` : row.state === "unknown" ? "not known" : "none waiting"}</span>{Boolean(row.securityCount) && <span className="updates-runtime__sub">{countOf(row.securityCount!, "security update")} among them</span>}{elsewhere}</span>;
}

const placeOf = ({ view, tab }: OverviewTarget) => (view === "catalog" ? "Apps" : view === "system" ? "System" : tab === "runtimes" ? "Runtimes" : "Packages");

/** What happens to a row next, and the button that updates it now. */
function WhatNext({ row, role, start, ...rest }: { row: OverviewRow; open: EverythingTabProps["open"]; windowOn: boolean; now: number; role: string; start: EverythingTabProps["start"] }) {
  const risk = moveRisk(row, role);
  const said = whatNext(row, rest.open, rest.windowOn, rest.now, risk !== null);
  if (!risk) return said;
  return <span className="updates-runtime">{said}<Button risk={risk} aria-label={`Update ${row.name}`} onClick={() => start(moveOperation(row))}>{said ? "Update now" : "Update"}</Button></span>;
}

function whatNext(row: OverviewRow, open: EverythingTabProps["open"], windowOn: boolean, now: number, button: boolean) {
  const go = (words: string) => <button type="button" className="updates-link" aria-label={`${words}: ${row.name}`} onClick={() => open(row.open)}>{words}</button>;
  if (row.state === "current") return null;
  if (row.kind === "unread" && row.problemUrl) return <a className="updates-runtime__link" href={row.problemUrl} target="_blank" rel="noreferrer">How to sign the list</a>;
  if (row.state === "unknown") return row.kind === "unread" ? go(`Open ${placeOf(row.open)}`) : null;
  if (row.needs === "boxpilot") return <button type="button" className="updates-link" aria-label={`Update BoxPilot for ${row.name}`} onClick={() => open({ view: "system", tab: "updates" })}>Update BoxPilot in System</button>;
  if (row.state === "held") return go(row.open.view === "catalog" ? "Change it in Apps" : `Open ${placeOf(row.open)}`);
  if (row.next?.by === "itself") return <span className="updates-runtime"><span>{row.next.only ? "The security ones by themselves" : "By itself"}, {row.next.when}</span>{!button && go(row.next.only ? `The others in ${placeOf(row.open)}` : `Or now, in ${placeOf(row.open)}`)}</span>;
  if (row.next?.by === "window") {
    const settles = Date.parse(row.window?.from ?? "") > now ? new Date(row.window!.from!) : null;
    return <span className="updates-runtime"><span>{row.next.only ? "The security ones in the update window" : "In the update window"}, {settles ? `from ${settles.toLocaleDateString(undefined, { day: "numeric", month: "short" })}` : `at ${row.next.when}`}</span>{!button && go(row.next.only ? `The others in ${placeOf(row.open)}` : `Or now, in ${placeOf(row.open)}`)}</span>;
  }
  if (button) return windowOn && row.window?.why ? <span className="updates-runtime__sub">{row.window.why}</span> : null;
  return <span className="updates-runtime">{go(`Update it in ${placeOf(row.open)}`)}{windowOn && row.window?.why && <span className="updates-runtime__sub">{row.window.why}</span>}</span>;
}

export default function EverythingTab({ report, error, loading, retry, open, csrfToken, reread, offer, role, start, choose, ask }: EverythingTabProps) {
  const [sheet, setSheet] = useState<SourceSheet | null>(null);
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
    { id: "next", header: "What happens next", className: "updates-next-cell", cell: (row) => <span className="updates-next"><WhatNext row={row} open={open} windowOn={Boolean(report.window?.enabled)} now={now} role={role} start={start} /></span> },
  ];
  const writer = report.writer === true;
  const actions: SourceActions = {
    show: setSheet, open, choose, ask, writer, deployer: report.deployer === true,
    forgetToken: (place) => start(place === "repositories"
      ? { operationId: "repository.updates.disconnect", title: "Remove the GitHub token that may update your repositories", parameters: {}, preview: <span>Deletes the token from this server. The updates in your repositories then wait for you on GitHub. The token itself stays valid until you delete it on GitHub's list of your tokens.</span> }
      : { operationId: "website.updates.disconnect", title: "Remove the Cloudflare token that may deploy your websites", parameters: {}, preview: <span>Deletes the token from this server. Websites that Cloudflare builds from their repository go on updating with each new commit. The token itself stays valid until you delete it on Cloudflare's list of your tokens.</span> }),
    skip: writer ? (row, pull) => start({ operationId: "repository.updates.skip", title: `Skip ${pull.package} ${pull.to}`, parameters: { repository: row.name, number: pull.number, step: pull.step }, preview: <span>Asks Dependabot to close this update in {row.name} and not to offer that {pull.step} version again. A newer one still comes.</span> }) : null,
  };
  const repositories = repositoryRows(report.groups);
  const isSource = (group: OverviewGroup) => group.id === "repositories" || group.id === "websites";

  return (
    <div className="updates-runtimes">
      {error && <Notice tone="warning" title="This could not be read again" action={<Button onClick={retry} busy={loading}>Try again</Button>}>{error} What is below is from the read before.</Notice>}
      {offer}
      {report.running && <p className="updates-note" role="status">Reading your repositories and websites. It takes about a minute, and the list fills in by itself.</p>}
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
        const source = isSource(group) ? sourceView(group, now, actions, repositories) : null;
        const table = (list: OverviewRow[], more = "") => <Table className="updates-everything__table" caption={`${group.title}${more}`} columns={source?.columns ?? columns} rows={list} rowKey={(row) => row.id} />;
        const first = rows.length > longList.over ? rows.slice(0, longList.shown) : rows;
        const rest = rows.slice(first.length);
        return (
          <Panel
            key={group.id} title={group.title} count={group.rows.length} meta={said || undefined}
            footer={source ? source.footer : apps ? (group.rows.length > 0 || Boolean(group.unwatched?.length)) && <span className="updates-runtimes__sources">
              {group.rows.length > 0 && <>Compared with the versions BoxPilot {report.catalog.version} brings and the newer ones published since, read <RelativeTime at={report.read.apps ?? null} now={now} fallback="never" />. BoxPilot looks every hour.</>}
              {Boolean(group.unwatched?.length) && <> Not compared, because BoxPilot knows only the version you saved: {group.unwatched!.map((app, index) => <span key={app.id}>{index > 0 && ", "}<button type="button" className="updates-link" onClick={() => open({ view: "catalog", app: app.id })}>{app.name}</button></span>)}.</>}
            </span> : group.id === "tools" ? <span className="updates-runtimes__sources">
              Read: npmjs.com, PyPI and getcomposer.org <RelativeTime at={report.read.tools ?? null} now={now} fallback="never" />. BoxPilot looks every hour.
              {Boolean(group.unwatched?.length) && <> Not compared: {group.unwatched!.map((tool) => `${tool.name} (${tool.why})`).join(", ")}.</>}
            </span> : <span className="updates-runtimes__sources">Read: Ubuntu's package lists <RelativeTime at={report.read.lists} now={now} fallback="never" />, BoxPilot's releases <RelativeTime at={report.read.boxpilot} now={now} fallback="never" />, Node.js releases <RelativeTime at={report.read.node} now={now} fallback="never" />. BoxPilot looks every hour.</span>}
          >
            {source?.above}
            {first.length > 0 && table(first)}
            {rest.length > 0 && (
              <details className="updates-everything__current">
                <summary>Show {rest.length} more</summary>
                {table(rest, ", the rest")}
              </details>
            )}
            {!group.rows.length && <EmptyState title={source ? source.empty.title : apps ? "No apps to compare" : "Nothing to compare"}>{source ? source.empty.text : apps ? "Apps you install are listed here with their newest version." : "Check everything reads the server once more."}</EmptyState>}
            {current.length > 0 && (
              <details className="updates-everything__current">
                <summary>{rows.length ? `Show ${current.length} up to date` : `All ${current.length} up to date`}</summary>
                {table(current, ", up to date")}
              </details>
            )}
          </Panel>
        );
      })}
      {shown === "all" && Boolean(report.connect?.length) && <ConnectSources missing={report.connect!} open={open} />}
      <SourceSheets sheet={sheet} repositories={report.groups.find((group) => group.id === "websites")?.repositories ?? []} writer={writer} fixesOn={(name) => report.groups.some((group) => group.rows.some((row) => row.kind === "repository" && row.name === name && row.fixes?.on === true && !row.fixes.paused))} csrfToken={csrfToken} deploy={(row) => choose([row.id])} turnOnSecurity={(name) => ask({ kind: "security", names: [name] })} onClose={() => setSheet(null)} onSaved={() => { setSheet(null); reread(); }} />
    </div>
  );
}
