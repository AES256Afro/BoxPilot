import type { ReactNode } from "react";
import { countOf } from "../../data";
import { isKnownOperation, mayStart, riskOf, type RiskTier } from "../../ui";
import type { PendingOperation } from "../../shell/ApproveDialog";
import type { OverviewRow } from "./everything";

/* The operation behind a row's Update button, and what it does in words: for the row, the sheet and the dialog. */

/** The tier of a row's update; null when it cannot be started from here or not by this role. */
export function moveRisk(row: OverviewRow, role: string): RiskTier | null {
  const id = row.move?.operationId;
  return row.state === "behind" && id && isKnownOperation(id) && mayStart(role, id) ? riskOf(id) : null;
}

export const fromTo = ({ from, to }: { from?: string | null; to?: string | null }) => (from && to ? `${from} to ${to}` : to ?? "");

/** What moves, from which version to which: the app's own, or its helper containers' when only those do. */
export const versionsOf = (row: OverviewRow) => (row.parts ? row.parts.map((part) => `${part.name} ${fromTo(part)}`).join(", ") : fromTo({ from: row.installed, to: row.newest }));
const partNames = (row: OverviewRow) => row.parts?.map((part) => part.name).join(" and ");

export function whatItDoes(row: OverviewRow): ReactNode {
  const before = row.installed ?? "the version before";
  if (row.kind === "packages") return <>Installs {countOf(row.names?.length ?? row.waiting ?? 0, "package")} from Ubuntu{row.securityCount ? `, ${countOf(row.securityCount, "security update")} among them` : ""}. Services that use them restart.</>;
  if (row.kind === "docker") return <>Installs {(row.names ?? []).join(", ") || "Docker's update"}. Docker restarts, and every app with it.</>;
  if (row.parts) return <>Backs up the app, then updates its {partNames(row)}. The app restarts. If it is not well afterwards, what ran before is put back.</>;
  if (row.kind === "app") return <>Backs up the app, then updates it. The app restarts. If it is not well afterwards, {before} is put back.</>;
  if (row.kind === "node") return row.role === "boxpilot" ? <>BoxPilot restarts on it once nothing else runs, and goes back to {before} if it is not well.</> : <>Programs already running on {before} keep it until they restart.</>;
  if (row.kind === "tool") return row.move?.operationId === "apt.upgrade" ? <>Installs Ubuntu's update of it.</> : <>If its command stops answering, {before} is put back.</>;
  if (row.kind === "boxpilot") return <>Downloads the release from GitHub, builds it, copies the database and restarts BoxPilot, which is away for about a minute. If the new version does not answer, {before} is put back.</>;
  return <>Installs Ubuntu's update. Programs already running keep the old one until they restart.</>;
}

/** The approval dialog for one row. */
export function moveOperation(row: OverviewRow): PendingOperation {
  const { operationId, parameters } = row.move!;
  return {
    operationId, parameters, title: `Update ${row.name}${row.parts ? `'s ${partNames(row)}` : row.newest ? ` to ${row.newest}` : ""}`, preview: <span>{whatItDoes(row)}</span>,
    // The same words System asks for (SystemPage).
    ...(operationId === "system.update" ? { confirmText: String(parameters.tag) } : {}),
  };
}
