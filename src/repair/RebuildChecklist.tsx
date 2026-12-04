import { useCallback, useEffect, useState } from "react";
import { Button, Panel, StatusChip, Table, saveFile, type Status, type TableColumn } from "../ui";
import type { RecoveryKit } from "./collectors";
import { AwaySheetPanel, RecoveryKitPaper, noteKitSaved, type AwaySheet } from "./RecoveryKitPrint";

const recoveryStatus: Record<RecoveryKit["checks"][number]["state"], Status> = { verified: "good", "action-required": "warning", "operator-check": "neutral", "not-applicable": "neutral", unavailable: "unknown" };

const columns: Array<TableColumn<RecoveryKit["checks"][number]>> = [
  { id: "state", header: "State", cell: (item) => <StatusChip status={recoveryStatus[item.state] ?? "neutral"}>{item.state.replaceAll("-", " ")}</StatusChip> },
  { id: "check", header: "Check", className: "rp-cell-wrap rp-cell-strong", cell: (item) => item.title },
  { id: "evidence", header: "Evidence", className: "rp-cell-wrap", cell: (item) => item.evidence },
  { id: "action", header: "To do", hideOnPhone: true, className: "rp-cell-wrap", cell: (item) => item.action },
];

/**
 * Whether this server could be rebuilt, with the recovery kit to keep elsewhere: downloaded, or
 * printed with the owner's "if I'm not around" sheet (M61). The owner keeps it; for anyone else a
 * checklist that could not be read is not a failure (s1-05).
 */
export function RebuildChecklist({ kit, unread, owns, csrfToken }: { kit: RecoveryKit | null; unread: boolean; owns: boolean; csrfToken: string }) {
  const download = (format: "json" | "markdown") => {
    if (!kit) return;
    const contents = format === "json" ? `${JSON.stringify(kit, null, 2)}\n` : kit.runbookMarkdown;
    saveFile(format === "json" ? "boxpilot-recovery-kit.json" : "boxpilot-recovery-runbook.md", contents, format === "json" ? "application/json" : "text/markdown");
    noteKitSaved(csrfToken, "download");
  };
  // Printing: the paper is drawn while this is set, printed, and put away again.
  const [awaySheet, setAwaySheet] = useState<AwaySheet | null>(null);
  const keepAwaySheet = useCallback((sheet: AwaySheet) => setAwaySheet(sheet), []);
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    window.print();
    noteKitSaved(csrfToken, "print");
    setPrinting(false);
  }, [printing, csrfToken]);

  return (
    <>
      {unread && !kit && owns && <Panel title="Rebuild checklist" label="Rebuild checklist" meta="not read" />}
      {kit && (
        <Panel title="Rebuild checklist" label="Rebuild checklist"
          count={{ status: kit.summary.actionRequired > 0 ? "warning" : kit.summary.operatorChecks > 0 ? "neutral" : "good", label: kit.summary.actionRequired > 0 ? `${kit.summary.actionRequired} to sort out` : kit.summary.operatorChecks > 0 ? `${kit.summary.operatorChecks} to check` : "ready" }}
          meta={`BoxPilot ${kit.product.version} · private: keep a copy on another device`}
          actions={<><Button onClick={() => setPrinting(true)}>Print the kit</Button><Button onClick={() => download("markdown")}>Download rebuild steps (.md)</Button><Button onClick={() => download("json")}>Download recovery data (.json)</Button></>}>
          <div className="rp-figures">
            <span data-status="good"><b>{kit.summary.verified}</b>verified</span>
            <span data-status={kit.summary.actionRequired ? "warning" : undefined}><b>{kit.summary.actionRequired}</b>action required</span>
            <span><b>{kit.summary.operatorChecks}</b>operator checks</span>
            <span><b>{kit.summary.notApplicable}</b>not applicable</span>
            <span><b>{kit.evidence.controllerBackups.length}</b>database backups</span>
            <span><b>{kit.evidence.controllerProtections?.length ?? 0}</b>second copies</span>
            <span><b>{kit.evidence.applications?.length ?? 0}</b>apps</span>
            <span><b>{kit.evidence.vmBackups?.length ?? 0}</b>vm backups</span>
          </div>
          <details className="rp-more rp-body"><summary>{`All ${kit.checks.length} recovery checks`}</summary>
            <Table caption="Recovery checks" columns={columns} rows={kit.checks} rowKey={(item) => item.id} />
          </details>
        </Panel>
      )}
      {owns && <AwaySheetPanel csrfToken={csrfToken} onChange={keepAwaySheet} />}
      {printing && kit && <RecoveryKitPaper kit={kit} away={awaySheet} host={window.location.hostname} />}
    </>
  );
}
