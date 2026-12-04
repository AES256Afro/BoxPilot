/**
 * The configuration files BoxPilot writes whole (M60), and whether each is still what it wrote. A
 * write of one records its sha256 in a ledger beside BoxPilot's database; Repair compares the file
 * with the ledger and says when someone changed it outside BoxPilot, since the next time that
 * setting is saved BoxPilot writes its own version over the change without asking.
 *
 * Only files BoxPilot owns whole are here: a file it edits a block of (fstab, ufw's after.rules,
 * /etc/hosts) is the owner's too, and an edit to the rest of it is not drift.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileDurably } from "./durable-file.mjs";

const managedFilesLedgerPath = "/var/lib/boxpilot/managed-files.json";

/** Each file, what it holds in words, and the page whose setting writes it. */
export const managedFiles = Object.freeze([
  { path: "/etc/ssh/sshd_config.d/00-boxpilot.conf", title: "SSH sign-in settings", view: "users" },
  { path: "/etc/fail2ban/jail.d/boxpilot.local", title: "Bans after failed sign-ins (fail2ban)", view: "firewall" },
  { path: "/etc/sysctl.d/99-boxpilot.conf", title: "Memory swapping (swappiness)", view: "system" },
  { path: "/etc/sysctl.d/99-boxpilot-tailscale.conf", title: "Forwarding for Tailscale", view: "network" },
  { path: "/etc/nfs.conf.d/boxpilot.conf", title: "NFS server versions", view: "storage" },
]);
const managedPaths = new Set(managedFiles.map((file) => file.path));

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** The ledger as read, with anything that is not an entry dropped. */
function ledgerFrom(text) {
  let parsed = null;
  try { parsed = JSON.parse(String(text ?? "")); } catch { parsed = null; }
  const ledger = {};
  for (const [file, entry] of Object.entries(parsed && typeof parsed === "object" ? parsed : {})) {
    if (managedPaths.has(file) && /^[0-9a-f]{64}$/.test(entry?.sha256 ?? "") && typeof entry?.at === "string") ledger[file] = { sha256: entry.sha256, at: entry.at };
  }
  return ledger;
}

/**
 * Notes that BoxPilot put `data` in `file`. Nothing for a file it does not own whole.
 * @param {string} file @param {string | Uint8Array} data
 * @param {{ ledgerPath?: string, now?: () => Date, read?: (file: string) => Promise<string>, write?: (file: string, data: string, options?: any) => Promise<void> }} [options]
 */
export async function recordWritten(file, data, { ledgerPath = managedFilesLedgerPath, now = () => new Date(), read = (target) => readFile(target, "utf8"), write = writeFileDurably } = {}) {
  if (!managedPaths.has(file)) return false;
  const ledger = ledgerFrom(await read(ledgerPath).catch(() => null));
  ledger[file] = { sha256: sha256(data), at: now().toISOString() };
  await write(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  return true;
}

/**
 * writeFileDurably, and for a file BoxPilot owns whole, a note of what it wrote. A ledger that
 * cannot be written leaves the setting written: drift is then not reported for that file, which is
 * the lesser fault.
 */
export async function writeManagedFile(file, data, options = {}) {
  await writeFileDurably(file, data, options);
  if (managedPaths.has(file)) await recordWritten(file, data).catch(() => false);
}

/**
 * Each owned file against the ledger: "same", "changed", "missing" (BoxPilot wrote it and it is
 * gone), or "unrecorded" (no write since the ledger began).
 * @param {{ ledgerPath?: string, read?: (file: string) => Promise<string> }} [options]
 */
export async function inspectManagedFiles({ ledgerPath = managedFilesLedgerPath, read = (target) => readFile(target, "utf8") } = {}) {
  const ledger = ledgerFrom(await read(ledgerPath).catch(() => null));
  const files = await Promise.all(managedFiles.map(async (file) => {
    const recorded = ledger[file.path] ?? null;
    if (!recorded) return { ...file, status: "unrecorded", writtenAt: null };
    const current = await read(file.path).catch((error) => (error?.code === "ENOENT" ? null : undefined));
    if (current === undefined) return { ...file, status: "unreadable", writtenAt: recorded.at };
    return { ...file, status: current === null ? "missing" : sha256(current) === recorded.sha256 ? "same" : "changed", writtenAt: recorded.at };
  }));
  return { files };
}

/**
 * Keeps a file as it is now: the ledger takes its present contents as BoxPilot's, so Repair stops
 * reporting it. The next save of that setting still writes BoxPilot's version.
 * @param {string} file
 * @param {{ ledgerPath?: string, now?: () => Date, read?: (file: string) => Promise<string>, write?: (file: string, data: string, options?: any) => Promise<void> }} [options]
 */
export async function acceptManagedFile(file, { ledgerPath = managedFilesLedgerPath, now = () => new Date(), read = (target) => readFile(target, "utf8"), write = writeFileDurably } = {}) {
  if (!managedPaths.has(file)) throw new Error("BoxPilot does not write that file");
  const current = await read(file).catch(() => null);
  if (current === null) throw new Error(`${file} is not there; saving its setting again in BoxPilot writes it`);
  await recordWritten(file, current, { ledgerPath, now, read, write });
  return { path: file, kept: true };
}

/** Repair's findings: one for each owned file changed or removed outside BoxPilot. */
export function managedFileDrift({ managedFilesRead = null } = {}) {
  const files = Array.isArray(managedFilesRead?.files) ? managedFilesRead.files : [];
  return files.filter((file) => file.status === "changed" || file.status === "missing").map((file) => ({
    id: `managed-file-drift:${file.path}`,
    severity: "warning",
    title: file.status === "changed" ? `${file.title} were changed outside BoxPilot` : `${file.title}: BoxPilot's file was removed`,
    detail: file.status === "changed"
      ? `${file.path} is not what BoxPilot wrote${file.writtenAt ? ` on ${file.writtenAt.slice(0, 10)}` : ""}: someone edited it by hand or another tool rewrote it. It works as it stands, but the next time this setting is saved in BoxPilot, BoxPilot writes its own version over the change.`
      : `${file.path} was written by BoxPilot and is gone, so the setting it held is back to the system's default until it is saved again in BoxPilot.`,
    evidence: [`${file.path} ${file.status === "changed" ? "differs from what BoxPilot wrote" : "is missing"}`, ...(file.writtenAt ? [`BoxPilot last wrote it ${file.writtenAt.slice(0, 16).replace("T", " ")} UTC`] : [])],
    fix: file.status === "changed" ? {
      operationId: "managed-files.accept",
      parameters: { path: file.path },
      label: "Keep this version",
      preview: `BoxPilot takes ${file.path} as it is now and stops reporting it. Nothing on the server changes. Saving the setting again in BoxPilot still writes BoxPilot's version.`,
    } : null,
    fixes: [],
    manual: `To put BoxPilot's version back, save the setting again on its page (${file.view === "users" ? "Users & SSH" : file.view.charAt(0).toUpperCase() + file.view.slice(1)}).`,
    view: file.view,
  })).map((entry) => ({ ...entry, fixes: entry.fix ? [entry.fix] : [] }));
}
