import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { acceptManagedFile, inspectManagedFiles, managedFileDrift, managedFiles, recordWritten } from "./managed-files.mjs";
import { detectRemediations } from "./remediations.mjs";
import { systemOperations } from "./ops/system.mjs";
import { onWindows } from "../test/platform.mjs";

/*
 * Drift in the files BoxPilot writes whole (M60): a write records what was written, a later read
 * says which files someone changed or removed, and "Keep this version" takes the file as it is.
 * The files live in a memory map here: the paths are /etc's, and nothing touches the real ones.
 */

const ssh = "/etc/ssh/sshd_config.d/00-boxpilot.conf";
const jail = "/etc/fail2ban/jail.d/boxpilot.local";
const ledgerPath = "/var/lib/boxpilot/managed-files.json";
const enoent = (file) => Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });

function memoryDisk(files = {}) {
  const disk = new Map(Object.entries(files));
  return {
    disk,
    read: async (file) => { if (!disk.has(file)) throw enoent(file); return disk.get(file); },
    write: async (file, data) => { disk.set(file, String(data)); },
    now: () => new Date("2026-12-03T21:00:00.000Z"),
  };
}

describe("the files BoxPilot writes", () => {
  it("records what it wrote, and says which were changed, removed or never recorded", async () => {
    const fake = memoryDisk({ [ssh]: "PasswordAuthentication no\n", [jail]: "[sshd]\nmaxretry = 5\n" });
    expect(await recordWritten(ssh, "PasswordAuthentication no\n", { ledgerPath, ...fake })).toBe(true);
    expect(await recordWritten(jail, "[sshd]\nmaxretry = 5\n", { ledgerPath, ...fake })).toBe(true);
    // A file BoxPilot edits a block of, or anything else, is not recorded.
    expect(await recordWritten("/etc/fstab", "x", { ledgerPath, ...fake })).toBe(false);
    expect(Object.keys(JSON.parse(fake.disk.get(ledgerPath)))).toEqual([ssh, jail]);

    fake.disk.set(jail, "[sshd]\nmaxretry = 50\n");
    const { files } = await inspectManagedFiles({ ledgerPath, read: fake.read });
    const status = Object.fromEntries(files.map((file) => [file.path, file.status]));
    expect(status).toMatchObject({ [ssh]: "same", [jail]: "changed", "/etc/sysctl.d/99-boxpilot.conf": "unrecorded" });
    fake.disk.delete(ssh);
    expect((await inspectManagedFiles({ ledgerPath, read: fake.read })).files.find((file) => file.path === ssh)?.status).toBe("missing");
  });

  it("puts a changed or removed file on Repair, with the page that writes it and a way to keep it", async () => {
    const fake = memoryDisk({ [jail]: "[sshd]\nmaxretry = 5\n" });
    await recordWritten(jail, "[sshd]\nmaxretry = 5\n", { ledgerPath, ...fake });
    await recordWritten(ssh, "PasswordAuthentication no\n", { ledgerPath, ...fake });
    fake.disk.set(jail, "edited by hand\n");
    const managedFilesRead = await inspectManagedFiles({ ledgerPath, read: fake.read });
    const findings = managedFileDrift({ managedFilesRead });
    expect(findings.map((finding) => [finding.id, finding.title, finding.view])).toEqual([
      [`managed-file-drift:${ssh}`, "SSH sign-in settings: BoxPilot's file was removed", "users"],
      [`managed-file-drift:${jail}`, "Bans after failed sign-ins (fail2ban) were changed outside BoxPilot", "firewall"],
    ]);
    expect(findings[1].fix).toMatchObject({ operationId: "managed-files.accept", parameters: { path: jail }, label: "Keep this version" });
    expect(findings[0].fix).toBeNull();
    expect(detectRemediations({ managedFilesRead }).findings.map((finding) => finding.id)).toContain(`managed-file-drift:${jail}`);
    // Nothing read, nothing said.
    expect(managedFileDrift({})).toEqual([]);
    expect(managedFileDrift({ managedFilesRead: { files: "not a list" } })).toEqual([]);
  });

  it("keeps a changed file as it is, and refuses a file it does not write or one that is gone", async () => {
    const fake = memoryDisk({ [jail]: "[sshd]\nmaxretry = 5\n" });
    await recordWritten(jail, "[sshd]\nmaxretry = 5\n", { ledgerPath, ...fake });
    fake.disk.set(jail, "edited\n");
    expect(await acceptManagedFile(jail, { ledgerPath, ...fake })).toEqual({ path: jail, kept: true });
    expect((await inspectManagedFiles({ ledgerPath, read: fake.read })).files.find((file) => file.path === jail)?.status).toBe("same");
    await expect(acceptManagedFile("/etc/shadow", { ledgerPath, ...fake })).rejects.toThrow("BoxPilot does not write that file");
    await expect(acceptManagedFile(ssh, { ledgerPath, ...fake })).rejects.toThrow("is not there");
  });

  it("reads a hostile or broken ledger as no record, never as a file to compare", async () => {
    for (const ledger of ["not json", JSON.stringify({ "/etc/shadow": { sha256: "a".repeat(64), at: "x" }, [ssh]: { sha256: "../../etc", at: "x" } }), JSON.stringify(null)]) {
      const fake = memoryDisk({ [ledgerPath]: ledger, [ssh]: "x" });
      const { files } = await inspectManagedFiles({ ledgerPath, read: fake.read });
      expect(files.every((file) => file.status === "unrecorded"), ledger).toBe(true);
      expect(files.map((file) => file.path)).toEqual(managedFiles.map((file) => file.path));
    }
  });

  // POSIX file modes.
  it.skipIf(onWindows)("writes the ledger as a real file, readable only by its owner", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "managed-files-"));
    try {
      const ledger = path.join(folder, "managed-files.json");
      await recordWritten(ssh, "x\n", { ledgerPath: ledger, now: () => new Date("2026-12-03T21:00:00.000Z") });
      expect(JSON.parse(await readFile(ledger, "utf8"))[ssh]).toMatchObject({ at: "2026-12-03T21:00:00.000Z" });
      expect((await stat(ledger)).mode & 0o777).toBe(0o600);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  it("is checked by an operator, and kept by one, with the file named from the list only (ADR-003)", () => {
    const operations = systemOperations();
    const inspect = operations.find((operation) => operation.id === "managed-files.inspect");
    const accept = operations.find((operation) => operation.id === "managed-files.accept");
    expect(inspect).toMatchObject({ readOnly: true, minimumRole: "operator" });
    expect(accept).toMatchObject({ risk: "low", minimumRole: "operator" });
    expect(accept?.readOnly).toBeFalsy();
    expect(accept?.parameters.fields.path.enum).toEqual(managedFiles.map((file) => file.path));
  });
});
