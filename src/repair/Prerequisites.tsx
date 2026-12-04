import { useState, type ReactNode } from "react";
import { errorWords } from "../http";
import { inspectOperation } from "../operations";
import type { PendingOperation } from "../shell/ApproveDialog";
import { Button, Panel, StatusChip, Table, type Status, type TableColumn } from "../ui";
import { mayStart, riskOf, type KnownOperation } from "../ui/operationRisk";
import type { Prerequisite } from "./collectors";

const prerequisiteStatus: Record<Prerequisite["status"], Status> = { ready: "good", repairable: "warning", missing: "warning", conflict: "danger" };

// One generic review flow: read the live pinned versions from the registry inspect,
// then stage the matching install through the shared risk-tiered dialog.
const repairDefinitions: Record<string, { inspect: string; install: KnownOperation; describe: (result: Record<string, unknown>) => { title: string; parameters: Record<string, unknown>; preview: ReactNode } }> = {
  "storage.drive-tools": {
    inspect: "prerequisite.drive-tools.inspect", install: "prerequisite.drive-tools.install",
    describe: (result) => {
      const packages = (result.candidatePackages ?? {}) as Record<string, string>;
      return { title: "Install the drive check tools", parameters: { expectedPackages: packages }, preview: <span>Installs <code>{Object.entries(packages).map(([name, version]) => `${name} ${version}`).join(", ")}</code> from the configured Ubuntu source, then confirms smartctl and fsck.exfat answer and reads every disk's SMART health again. The job re-checks the pinned versions before it runs. No drive is touched.</span> };
    },
  },
  "backup.restic": {
    inspect: "prerequisite.restic.inspect", install: "prerequisite.restic.install",
    describe: (result) => ({ title: `Install restic ${result.selectedVersion}`, parameters: { expectedVersion: result.selectedVersion }, preview: <span>Installs <code>restic {String(result.selectedVersion)}</code>. Repository setup stays a separate step.</span> }),
  },
  "containers.docker": {
    inspect: "prerequisite.docker.inspect", install: "prerequisite.docker.install",
    describe: (result) => ({ title: `Install Docker Engine ${result.selectedVersion}`, parameters: { expectedVersion: result.selectedVersion }, preview: <span>Installs Ubuntu's <code>docker.io {String(result.selectedVersion)}</code> and starts the service. Existing compatible Docker providers are never replaced.</span> }),
  },
  "virtualization.libvirt": {
    inspect: "prerequisite.virtualization.inspect", install: "prerequisite.virtualization.install",
    describe: (result) => ({ title: "Install KVM, QEMU, and libvirt", parameters: { expectedPackages: result.candidatePackages }, preview: <span>Installs the fixed Ubuntu bundle at its current exact versions: {Object.entries(result.candidatePackages as Record<string, string>).map(([name, version]) => `${name} ${version}`).join(", ")}.</span> }),
  },
  "host.apt-metadata": {
    inspect: "prerequisite.apt-metadata.inspect", install: "prerequisite.apt-metadata.refresh",
    describe: (result) => ({ title: "Refresh APT metadata", parameters: { expectedUpdatedAt: result.updatedAt ?? null }, preview: <span>Runs the fixed <code>apt-get update</code>; no package is installed, upgraded, or removed.</span> }),
  },
};

/** What BoxPilot needs installed on the host, each with the exact repair its registry entry pins. */
export function Prerequisites({ checks, loading, unread, role, startOperation }: {
  checks: Prerequisite[];
  loading: boolean;
  unread: boolean;
  role: string;
  startOperation: (operation: PendingOperation) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reviewRepair = async (checkId: string) => {
    const definition = repairDefinitions[checkId];
    if (!definition) return;
    setPending(true);
    setError(null);
    try {
      const { result } = await inspectOperation<Record<string, unknown>>(definition.inspect);
      startOperation({ operationId: definition.install, ...definition.describe(result) });
    } catch (requestError) {
      setError(errorWords(requestError, "Unable to inspect the prerequisite."));
    } finally {
      setPending(false);
    }
  };

  const columns: Array<TableColumn<Prerequisite>> = [
    { id: "state", header: "State", cell: (item) => <StatusChip status={prerequisiteStatus[item.status] ?? "neutral"}>{item.status}</StatusChip> },
    { id: "check", header: "Check", className: "rp-cell-wrap rp-cell-strong", cell: (item) => <>{item.name}<span className="rp-row__kicker"> · {item.group}</span></> },
    { id: "found", header: "Found", className: "rp-cell-wrap", cell: (item) => <>{item.summary}{item.repair && <span className="rp-cell-dim"> {item.repair.description}</span>}</> },
    { id: "act", header: <span className="ui-visually-hidden">Repair</span>, label: "", cell: (item) => (item.repair?.kind === "approved" && repairDefinitions[item.id] && mayStart(role, repairDefinitions[item.id].install)
      ? <Button risk={riskOf(repairDefinitions[item.id].install)} onClick={() => void reviewRepair(item.id)} disabled={pending}>Review exact repair</Button> : null) },
  ];

  const ready = checks.filter((item) => item.status === "ready").length;
  return (
    <Panel title="Prerequisites" label="Prerequisites"
      count={!loading && !unread && checks.length > 0 ? { status: ready === checks.length ? "good" : "warning", label: `${ready}/${checks.length}` } : undefined}
      meta={loading ? "Checking…" : unread ? "not read" : checks.length ? `${ready} of ${checks.length} ready` : "No prerequisite checks returned"}>
      {error && <p className="rp-note" data-tone="danger" role="alert">{error}</p>}
      {checks.length > 0 && <Table caption="Prerequisites" columns={columns} rows={checks} rowKey={(item) => item.id} />}
    </Panel>
  );
}
