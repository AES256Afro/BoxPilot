import { countOf } from "../../data";
import type { useOperation } from "../../shell/ApproveDialog";
import { Button, EmptyState, Notice, Panel, RelativeTime, StatusChip, Table, type KnownOperation, riskOf, type Status, type TableColumn } from "../../ui";

/*
 * Updates, Runtimes: the command-line tools that live beside the runtimes. npm's global packages for
 * each Node.js, Composer, and the pipx tools of the server and of each person. The states and the
 * operation that moves each come from the server (server/tools.mjs).
 */

type RowState = "current" | "behind" | "held" | "unknown";
interface ToolAction { operationId: "runtime.npm.update" | "runtime.composer.install" | "runtime.composer.remove" | "runtime.pipx.update" | "apt.upgrade" | "apt.install"; parameters: Record<string, unknown> }
export interface ToolRow {
  id: string; kind: "npm" | "composer" | "pipx"; name: string; target: string | null; owner: string | null; where: string; page: string;
  installed: string | null; newest: string | null; state: RowState; step?: "major" | "minor" | "patch" | null; reason: string | null; note: string | null;
  action: ToolAction | null; major: { version: string; action: ToolAction } | null; remove?: ToolAction | null;
}
export interface ToolOffer { id: "composer" | "pipx"; kind: string; name: string; newest: string; action: ToolAction }
export interface ToolsReport {
  rows: ToolRow[]; offers: ToolOffer[]; unwatched: Array<{ id: string; name: string; why: string }>;
  counts: Record<RowState, number>; error: string | null; problems: Array<{ source: string; message: string }>; failed: number; readAt: string | null;
}

export interface ToolsPanelProps {
  tools: ToolsReport;
  now: number;
  may: (operationId: KnownOperation) => boolean;
  start: ReturnType<typeof useOperation>["start"];
}

const chips: Record<RowState, { status: Status; label: string }> = {
  current: { status: "good", label: "Up to date" }, behind: { status: "warning", label: "Update available" },
  held: { status: "neutral", label: "Held back" }, unknown: { status: "unknown", label: "Could not be checked" },
};

function whatHappens(row: ToolRow, version: string | null) {
  if (row.kind === "npm") return <span>Installs {row.name} {version} from npmjs.com for {row.where}{row.target === "boxpilot" ? ", the one BoxPilot runs on" : ""}. Its install scripts are not run. If its command stops answering, {row.installed} is put back.</span>;
  if (row.kind === "pipx") return <span>pipx installs the newest {row.name} from PyPI that fits this server's Python{row.owner ? `, as ${row.owner}` : ""}. If its command stops answering, {row.installed} is put back.</span>;
  if (row.action?.operationId === "apt.upgrade") return <span>Installs Ubuntu's update of Composer.</span>;
  return <span>Downloads Composer {version} from getcomposer.org, checks it and tries it on this server's PHP. {row.installed} stays in use until the new one has answered.</span>;
}

const offerWords: Record<ToolOffer["id"], { what: string; preview: (newest: string) => string }> = {
  composer: { what: "PHP's package manager, from getcomposer.org", preview: (newest) => `Downloads Composer ${newest} from getcomposer.org, checks it, tries it on this server's PHP and adds the composer command.` },
  pipx: { what: "installs Python tools, each in a place of its own, from Ubuntu", preview: () => "Installs pipx from Ubuntu, with what it needs to run." },
};

export default function ToolsPanel({ tools, now, may, start }: ToolsPanelProps) {
  const columns: Array<TableColumn<ToolRow>> = [
    { id: "tool", header: "Tool", className: "updates-tool-cell", cell: (row) => <span className="updates-runtime"><a className="updates-runtime__link" href={row.page} target="_blank" rel="noreferrer" title="Its releases"><strong>{row.name}</strong></a><span className="updates-runtime__sub">{row.kind === "npm" ? `npm, ${row.where}` : row.where}</span></span> },
    { id: "installed", header: "Installed", cell: (row) => <span className="updates-version">{row.installed ?? "not read"}</span> },
    { id: "newest", header: "Newest", cell: (row) => <span className="updates-runtime"><span className="updates-version">{row.newest ?? "not read"}</span>{row.major && <span className="updates-runtime__sub">{row.major.version} is a new major version</span>}{row.note && <span className="updates-runtime__sub">{row.note}</span>}</span> },
    { id: "state", header: "State", cell: (row) => <span className="updates-runtime"><StatusChip status={chips[row.state].status}>{row.state === "behind" && row.step === "major" ? "New major version" : chips[row.state].label}</StatusChip>{row.reason && <span className="updates-runtime__sub">{row.reason}</span>}</span> },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "updates-actions-cell", cell: (row) => {
        const place = `${row.name}, ${row.where}`;
        const update = (action: ToolAction, version: string | null, words: string) => may(action.operationId) && (
          <Button key={words} risk={riskOf(action.operationId)} aria-label={`${words}: ${place}`} onClick={() => start({ operationId: action.operationId, title: `Update ${row.name} to ${version}`, parameters: action.parameters, preview: whatHappens(row, version) })}>{words}</Button>
        );
        return (
          <span className="updates-actions">
            {row.action && update(row.action, row.newest, "Update")}
            {row.major && update(row.major.action, row.major.version, `To ${row.major.version}`)}
            {row.remove && may(row.remove.operationId) && <Button risk={riskOf(row.remove.operationId)} aria-label={`Remove ${row.name}`} onClick={() => start({ operationId: row.remove!.operationId, title: `Remove ${row.name}`, parameters: row.remove!.parameters, preview: <span>Removes the composer command. PHP, your projects and Composer's settings stay.</span> })}>Remove</Button>}
          </span>
        );
      },
    },
  ];
  return (
    <Panel
      title="Command-line tools"
      count={tools.counts.behind ? { status: "warning", label: `${tools.counts.behind} behind` } : tools.rows.length}
      footer={<span className="updates-runtimes__sources">
        {tools.readAt ? <>Newest releases from npmjs.com, PyPI and getcomposer.org, read <RelativeTime at={tools.readAt} now={now} /> and every hour.</> : "The newest releases have not been read yet. Check again reads them now."}
        {tools.failed > 0 && <span className="updates-runtime__sub--due"> {countOf(tools.failed, "tool")} could not be looked up.</span>}
        {tools.unwatched.length > 0 && <> Not compared: {tools.unwatched.map((entry, index) => <span key={entry.id}>{index > 0 && ", "}{entry.name} ({entry.why})</span>)}.</>}
      </span>}
    >
      {tools.error && <Notice tone="warning" title="Composer and the pipx tools could not be read">{tools.error}</Notice>}
      {tools.problems.map((problem) => <Notice key={problem.message} tone="warning" title={problem.message} />)}
      <Table caption="Command-line tools" columns={columns} rows={tools.rows} rowKey={(row) => row.id} empty={<EmptyState title="No tools were found">Global npm packages, Composer and pipx tools are listed here.</EmptyState>} />
      {tools.offers.length > 0 && (
        <ul className="updates-offers updates-offers--below" aria-label="Tools that can be added">
          {tools.offers.map((offer) => (
            <li key={offer.id} className="updates-offers__row">
              <span className="updates-runtime"><strong>{offer.name}</strong><span className="updates-runtime__sub">{offer.newest}, {offerWords[offer.id].what}</span></span>
              {may(offer.action.operationId) && <Button risk={riskOf(offer.action.operationId)} aria-label={`Install ${offer.name}`} onClick={() => start({ operationId: offer.action.operationId, title: `Install ${offer.name}`, parameters: offer.action.parameters, preview: <span>{offerWords[offer.id].preview(offer.newest)}</span> })}>Install</Button>}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
