import type { ReactNode } from "react";
import type { useOperation } from "../../shell/ApproveDialog";
import { countOf } from "../../data";
import ToolsPanel, { type ToolsReport } from "./ToolsPanel";
import { Button, EmptyState, Notice, Panel, RelativeTime, StatusChip, Table, type KnownOperation, riskOf, type Status, type TableColumn } from "../../ui";

/*
 * Updates, Runtimes: the Node.js, PHP and Python on this server, each with where it came from, the
 * newest release of its line, how long the line is supported, and one button that moves it. The
 * states and their reasons come from the server (server/runtimes.mjs): "up to date" is only ever said
 * from a fresh read of both sides, and what could not be read says so here.
 */

type RowState = "current" | "behind" | "held" | "unknown";
interface Support { until: string; days: number; state: "ok" | "soon" | "ended" }
interface RowAction { operationId: "runtime.node.update" | "runtime.node.install" | "runtime.node.remove" | "apt.upgrade" | "apt.install"; parameters: Record<string, unknown> }
export interface RuntimeRow {
  id: string; kind: "node" | "php" | "python"; role: "boxpilot" | "beside" | "ubuntu"; line: number | string | null; name: string;
  installed: string | null; upstream?: string | null; source: string; folder?: string | null; npm?: string | null; globals?: Array<{ name: string; version: string | null }>;
  newest: string | null; newestDate?: string | null; upstreamNewest?: string | null; support: Support | null; inUse?: boolean;
  state: RowState; reason: string | null; security: boolean; action: RowAction | null; remove?: RowAction | null;
}
export interface RuntimeOffer { id: string; kind: "node" | "php"; line: number | string; name: string; newest: string | null; newestDate: string | null; support: Support | null; action: RowAction }
export interface RuntimesReport {
  rows: RuntimeRow[];
  offers: RuntimeOffer[];
  newestLine: { node: string | null; php: string | null; python: string | null };
  ubuntuNode: { version: string; upstream: string | null } | null;
  kept: Array<{ version: string; folder: string; byBoxPilot: boolean }>;
  problems: Array<{ source: string; message: string }>;
  switch: { state: string; waiting: boolean; from: string | null; to: string | null; at: string | null; reason: string | null; after: string | null } | null;
  sources: Array<{ id: string; name: string; about: string; page: string; readAt: string | null; error: string | null; failedAt: string | null }>;
  counts: Record<RowState, number>;
  tools: ToolsReport;
  generatedAt: string;
}

export interface RuntimesTabProps {
  report: RuntimesReport | null;
  error: string | null;
  loading: boolean;
  may: (operationId: KnownOperation) => boolean;
  start: ReturnType<typeof useOperation>["start"];
  retry: () => void;
}

const stateChip = (row: RuntimeRow): { status: Status; label: string } => ({
  current: { status: "good" as const, label: "Up to date" },
  behind: { status: "warning" as const, label: row.security ? "Security update" : "Update available" },
  held: { status: "neutral" as const, label: "Held back" },
  unknown: { status: "unknown" as const, label: "Could not be checked" },
})[row.state];

const sourcePages: Record<RuntimeRow["kind"], string> = { node: "https://nodejs.org/en/about/previous-releases", php: "https://www.php.net/supported-versions.php", python: "https://devguide.python.org/versions/" };
const upstreamName: Record<RuntimeRow["kind"], string> = { node: "nodejs.org", php: "php.net", python: "python.org" };
const releasePage = (row: { kind: string; line: number | string | null; newest: string | null }) => (row.kind === "node"
  ? `https://nodejs.org/en/blog/release/v${row.newest}`
  : `https://launchpad.net/ubuntu/+source/${row.kind}${row.line}/+changelog`);

function Outside({ href, children, title }: { href: string; children: ReactNode; title?: string }) {
  return <a className="updates-runtime__link" href={href} target="_blank" rel="noreferrer" title={title}>{children}</a>;
}

function SupportLine({ support, kind }: { support: Support | null; kind: RuntimeRow["kind"] }) {
  if (!support) return <span className="updates-runtime__sub">end of support not known</span>;
  const words = support.state === "ended" ? `support ended ${support.until}` : support.state === "soon" ? `support ends ${support.until}, in ${countOf(support.days, "day")}` : `supported until ${support.until}`;
  return <span className={support.state === "ok" ? "updates-runtime__sub" : "updates-runtime__sub updates-runtime__sub--due"}><Outside href={sourcePages[kind]}>{words}</Outside></span>;
}

/** "8.6" when the newest release is of a later line than the one here. */
function newerLine(newest: string | null, line: number | string | null) {
  const [mine, theirs] = [String(line ?? ""), (newest ?? "").split(".").slice(0, 2).join(".")];
  return mine && theirs && theirs.localeCompare(mine, "en", { numeric: true }) > 0 ? theirs : null;
}

function whatHappens(row: RuntimeRow): ReactNode {
  if (row.role === "boxpilot") {
    const carried = row.globals?.length ?? 0;
    return <span>Downloads Node.js {row.newest} from nodejs.org, checks it, and puts it beside {row.installed}{carried ? `, with your ${countOf(carried, "global npm package")}` : ""}. Once nothing else is running, BoxPilot restarts on it and is away for a few seconds. If BoxPilot is not well afterwards, {row.installed} is put back by itself. Your apps keep running.</span>;
  }
  if (row.role === "beside") return <span>Downloads Node.js {row.newest} from nodejs.org, checks it, and points node{row.line}, npm{row.line} and npx{row.line} at it. Programs already running on {row.installed} keep it until they restart.</span>;
  const packages = (row.action?.parameters.packages as string[] | undefined) ?? [];
  return <span>Installs Ubuntu's update of {row.name}: {packages.join(", ")}. {row.kind === "php" ? "PHP's own service restarts, if this server runs one." : "Programs already running keep the old one until they restart."}</span>;
}

/** What the last switch of BoxPilot's own Node did, when that is something to know or to act on. */
function SwitchNotice({ report }: { report: RuntimesReport }) {
  const last = report.switch;
  if (!last) return null;
  const { from, to, reason, after } = last;
  if (last.state === "staged" || last.state === "switching") return <Notice title={last.state === "staged" ? `Node.js ${to} is ready` : `BoxPilot is moving to Node.js ${to}`}>{last.state === "staged" ? `BoxPilot switches from ${from} once no other work is running, and is away for a few seconds then.` : "It is away for a few seconds, and goes back by itself if it is not well."}</Notice>;
  if (last.state === "rolled-back") return <Notice tone="warning" title={`BoxPilot went back to Node.js ${from}`}>On {to}: {reason}. Nothing else changed, and the update can be tried again.</Notice>;
  if (last.state === "failed") return <Notice tone="danger" title={`BoxPilot is not well after going back to Node.js ${from}`}>On {to}: {reason}. Back on {from}: {after}. Services shows what is running.</Notice>;
  if (last.state === "postponed") return <Notice tone="warning" title={`Node.js ${to} was not switched to`}>{reason ? `${reason[0].toUpperCase()}${reason.slice(1)}. ` : ""}Nothing was changed; start the update again.</Notice>;
  if (last.state === "lost") return <Notice tone="warning" title={`Node.js ${to} was not switched to`}>The server had no quiet moment for it, or BoxPilot restarted first. Nothing was changed; start the update again.</Notice>;
  if (last.state === "cut-off") return <Notice tone="warning" title={`The switch to Node.js ${to} was cut off`}>The server most likely stopped during it. The table says which Node.js BoxPilot runs on now.</Notice>;
  return null;
}

export default function RuntimesTab({ report, error, loading, may, start, retry }: RuntimesTabProps) {
  if (!report) {
    return error
      ? <Notice tone="danger" live title="The runtimes could not be read" action={<Button onClick={retry} busy={loading}>Try again</Button>}>{error}</Notice>
      : <Panel padded title="On this server"><p className="updates-note">Reading Node.js, PHP and Python…</p></Panel>;
  }
  const now = Date.parse(report.generatedAt);
  // A switch on its way is the answer to its own update: pressing it again would stage it twice.
  const switching = report.switch?.state === "staged" || report.switch?.state === "switching";

  const columns: Array<TableColumn<RuntimeRow>> = [
    {
      id: "runtime", header: "Runtime", cell: (row) => (
        <span className="updates-runtime">
          <strong>{row.name}</strong>
          <span className="updates-runtime__sub">{row.role === "boxpilot" ? "BoxPilot runs on it" : row.role === "beside" ? `runs as node${row.line}, npm${row.line} and npx${row.line}` : row.kind === "python" && row.inUse ? "Ubuntu's own tools use it" : row.inUse ? `the ${row.kind} command` : "installed beside the one in use"}</span>
          {Boolean(row.globals?.length) && (
            <details className="updates-runtime__more">
              <summary>{countOf(row.globals!.length, "global npm package")}</summary>
              <ul>{row.globals!.map((entry) => <li key={entry.name}><Outside href={`https://www.npmjs.com/package/${entry.name}`}><code>{entry.name}</code></Outside> {entry.version ?? "version not read"}</li>)}</ul>
            </details>
          )}
        </span>
      ),
    },
    { id: "installed", header: "Installed", cell: (row) => <span className="updates-runtime"><span className="updates-version">{row.installed ?? "not read"}</span><SupportLine support={row.support} kind={row.kind} /></span> },
    { id: "source", header: "Came from", hideOnPhone: true, cell: (row) => <span className="updates-runtime"><span>{row.source}</span>{row.folder && <code className="updates-runtime__sub">{row.folder}</code>}{row.npm && <span className="updates-runtime__sub">with npm {row.npm}</span>}</span> },
    {
      id: "newest", header: "Newest in its line", cell: (row) => (
        <span className="updates-runtime">
          {row.newest ? <Outside href={releasePage(row)} title="What changed"><span className="updates-version">{row.newest}</span></Outside> : <span className="updates-version">not read</span>}
          {row.kind === "node"
            ? row.newestDate && <span className="updates-runtime__sub">out since {row.newestDate}</span>
            : row.upstreamNewest && <span className="updates-runtime__sub">{upstreamName[row.kind]} is at {row.upstreamNewest}; Ubuntu adds its security fixes to {row.upstream}</span>}
          {row.kind !== "node" && row.inUse && newerLine(report.newestLine[row.kind], row.line) && <span className="updates-runtime__sub">{newerLine(report.newestLine[row.kind], row.line)} is the newest line; it comes with a newer Ubuntu</span>}
        </span>
      ),
    },
    {
      id: "state", header: "State", cell: (row) => {
        const { status, label } = stateChip(row);
        return <span className="updates-runtime"><StatusChip status={status}>{label}</StatusChip>{row.reason && <span className="updates-runtime__sub">{row.reason}</span>}</span>;
      },
    },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "updates-actions-cell", cell: (row) => {
        const { action, remove } = row;
        return (
          <span className="updates-actions">
            {action && may(action.operationId) && <Button risk={riskOf(action.operationId)} disabled={row.role === "boxpilot" && switching} aria-label={`Update ${row.name}`} onClick={() => start({ operationId: action.operationId, title: `Update ${row.name} to ${row.newest}`, parameters: action.parameters, preview: whatHappens(row) })}>Update</Button>}
            {remove && may(remove.operationId) && <Button risk={riskOf(remove.operationId)} aria-label={`Remove ${row.name}`} onClick={() => start({ operationId: remove.operationId, title: `Remove ${row.name}`, parameters: remove.parameters, preview: <span>Removes Node.js {row.line} with its commands (node{row.line}, npm{row.line}, npx{row.line}){row.globals?.length ? ` and its ${countOf(row.globals.length, "global npm package")}` : ""}. It stops if a program is running on it. BoxPilot's own Node.js stays.</span> })}>Remove</Button>}
          </span>
        );
      },
    },
  ];

  const failed = report.sources.filter((source) => source.error);
  const read = report.sources.filter((source) => source.readAt);
  return (
    <div className="updates-runtimes">
      {error && <Notice tone="warning" title="The runtimes could not be read again" action={<Button onClick={retry} busy={loading}>Try again</Button>}>{error} What is below is from the read before.</Notice>}
      <SwitchNotice report={report} />
      {report.problems.map((problem) => <Notice key={problem.source} tone="warning" title={problem.message}>PHP and Python below may be out of date.</Notice>)}
      <Panel
        title="On this server"
        count={report.counts.behind ? { status: "warning", label: `${report.counts.behind} behind` } : report.rows.length}
        meta={report.switch?.state === "done" ? <>BoxPilot moved from {report.switch.from} to {report.switch.to} <RelativeTime at={report.switch.at} now={now} /></> : undefined}
        footer={<span className="updates-runtimes__sources">
          {read.length > 0 && <>Newest releases, read every hour: {read.map((source, index) => <span key={source.id}>{index > 0 && ", "}<Outside href={source.page} title={`From ${source.name}`}>{source.about}</Outside> <RelativeTime at={source.readAt} now={now} /></span>)}.</>}
          {read.length === 0 && failed.length === 0 && "The newest releases have not been read yet: BoxPilot reads them within a minute of starting, and Check again reads them now."}
          {failed.map((source) => <span key={source.id} className="updates-runtime__sub--due"> {source.about}: {source.name} could not be read <RelativeTime at={source.failedAt} now={now} />, because {source.error}.</span>)}
        </span>}
      >
        <Table caption="Runtimes on this server" columns={columns} rows={report.rows} rowKey={(row) => row.id} empty={<EmptyState title="No runtimes were found">Node.js, PHP and Python would be listed here.</EmptyState>} />
      </Panel>

      <ToolsPanel tools={report.tools} now={now} may={may} start={start} />

      {report.offers.length > 0 && (
        <Panel title="Runtimes that can be added" count={report.offers.length}>
          <ul className="updates-offers">
            {report.offers.map((offer) => (
              <li key={offer.id} className="updates-offers__row">
                <span className="updates-runtime">
                  <strong>{offer.name}</strong>
                  <span className="updates-runtime__sub">{offer.kind === "node" ? <><Outside href={releasePage(offer)}>{offer.newest}</Outside> from nodejs.org, as node{offer.line} beside the one BoxPilot uses</> : <>{offer.newest} from Ubuntu, for the command line, with the modules Composer and most projects ask for</>}</span>
                  <SupportLine support={offer.support} kind={offer.kind} />
                </span>
                {may(offer.action.operationId) && <Button risk={riskOf(offer.action.operationId)} aria-label={`Install ${offer.name}`} onClick={() => start({ operationId: offer.action.operationId, title: `Install ${offer.name}`, parameters: offer.action.parameters, preview: offer.kind === "node" ? <span>Downloads Node.js {offer.newest} from nodejs.org, checks it, and adds the commands node{offer.line}, npm{offer.line} and npx{offer.line}. BoxPilot stays on its own Node.js.</span> : <span>Installs from Ubuntu: {(offer.action.parameters.packages as string[]).join(", ")}.</span> })}>Install</Button>}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {(report.kept.length > 0 || report.ubuntuNode) && (
        <Panel padded title="Also here">
          {report.ubuntuNode && <p className="updates-note">Ubuntu's own <code>nodejs</code> package, {report.ubuntuNode.version}, is installed too. BoxPilot does not use it. Ubuntu promises security fixes for it only with <Outside href="https://ubuntu.com/pro">Ubuntu Pro</Outside>.</p>}
          {report.kept.length > 0 && <p className="updates-note">Kept to go back to: {report.kept.map((entry, index) => <span key={entry.version}>{index > 0 && ", "}Node.js {entry.version} in <code>{entry.folder}</code></span>)}. An update of BoxPilot's Node.js removes the older ones it installed itself.</p>}
        </Panel>
      )}
    </div>
  );
}
