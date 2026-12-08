import { Panel, StatusChip, Table, type TableColumn } from "../../ui";
import { ago, when } from "./types";
import type { PolicyRow } from "./policy";

/*
 * Backups → Policy (M20.1): what is copied, how often, how many are kept, where, and when it last
 * ran, in one table. Each row is changed where it lives (Apps, This server, Off this server); this
 * page is for reading the whole of it at once.
 */
export default function PolicyTab({ rows, loading }: { rows: PolicyRow[] | null; loading: boolean }) {
  const columns: Array<TableColumn<PolicyRow>> = [
    { id: "what", header: "What", cell: (row) => <strong className="backups-name">{row.what}</strong> },
    { id: "often", header: "How often", cell: (row) => (row.status === "warning" ? <StatusChip status="warning">{row.often}</StatusChip> : row.often) },
    { id: "kept", header: "How many kept", cell: (row) => row.kept },
    { id: "where", header: "Where", cell: (row) => (row.where.includes("/") || row.where.includes("@") ? <code>{row.where}</code> : row.where) },
    { id: "last", header: "Last ran", cell: (row) => (row.last ? <span title={when(row.last)}>{ago(row.last)}</span> : row.status === "neutral" ? "—" : "never") },
  ];
  return (
    <Panel title="Backup policy" meta="Change each part on its own tab: Apps, This server, Off this server.">
      <Table caption="What is backed up, how often, how many are kept, where, and when it last ran" columns={columns} rows={rows ?? []} rowKey={(row) => row.id}
        rowStatus={(row) => (row.status === "warning" ? "warning" : undefined)} stackOnPhone
        empty={loading ? "Reading the backups…" : "The backups could not be read."} />
    </Panel>
  );
}
