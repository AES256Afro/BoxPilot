import type { ProtectionVerdict, ScheduleLike } from "../../backupProtection";
import type { BackupRecord, CloudSettings, MachineSnapshotState, RemoteSettings, RetentionStatus } from "./types";
import { syncedAt } from "./types";

/*
 * The backup policy in one place (M20.1): for each thing that is copied, how often, how many are
 * kept, where, and when it last ran, from what the Backups page already reads. A row whose part is
 * unread says "not read", never a reassuring blank; a row with no schedule says so, since a backup
 * made only by hand is a backup that stops.
 */

export interface PolicyRow {
  id: "apps" | "database" | "snapshot" | "drive" | "ssh" | "cloud";
  what: string;
  /** "not scheduled" and "not set up" are said as such, with `status` saying how much that matters. */
  often: string;
  kept: string;
  where: string;
  last: string | null;
  status?: "warning" | "neutral";
}

export interface PolicyInputs {
  schedules: ScheduleLike[] | null;
  verdicts: ProtectionVerdict[] | null;
  /** How many of an app's backups each run keeps, from the server (app.backup.protection). */
  keepPerApp: number | null;
  backups: BackupRecord[] | null;
  retention: RetentionStatus | null;
  machine: MachineSnapshotState | null;
  remoteSettings: RemoteSettings | null;
  cloudSettings: CloudSettings | null;
}

const enabled = (schedules: ScheduleLike[], pattern: RegExp) => schedules.filter((schedule) => schedule.enabled !== false && pattern.test(schedule.operationId));
const newest = (values: Array<string | null | undefined>) => values.filter((value): value is string => typeof value === "string").sort().at(-1) ?? null;
/** One schedule's words, or how many there are when they differ. */
function cadence(found: ScheduleLike[]): string | null {
  if (!found.length) return null;
  const words = [...new Set(found.map((schedule) => schedule.cadence).filter(Boolean))];
  return words.length === 1 ? words[0]! : `on ${found.length} schedules`;
}

export function backupPolicy(inputs: PolicyInputs): PolicyRow[] {
  const schedules = inputs.schedules;
  const unread = "not read";
  const rows: PolicyRow[] = [];

  // Each app's data: one schedule per app, so how often is said as how many of them have one.
  const verdicts = inputs.verdicts;
  const appSchedules = schedules ? enabled(schedules, /^app\.backup(\.many)?$/) : null;
  const scheduledApps = verdicts ? verdicts.filter((verdict) => verdict.scheduled).length : 0;
  rows.push({
    id: "apps", what: "Each app's data",
    often: !verdicts || !appSchedules ? unread : !verdicts.length ? "no app holds data to back up" : !scheduledApps ? "not scheduled" : `${cadence(appSchedules) ?? "scheduled"}, for ${scheduledApps} of ${verdicts.length} apps`,
    kept: inputs.keepPerApp ? `the newest ${inputs.keepPerApp} of each app` : unread,
    where: "this server",
    last: verdicts ? newest(verdicts.map((verdict) => verdict.newestAt)) : null,
    status: verdicts && verdicts.length > 0 && scheduledApps < verdicts.length ? "warning" : undefined,
  });

  const databaseSchedules = schedules ? enabled(schedules, /^controller\.backup\.create$/) : null;
  const policy = inputs.retention?.policy;
  rows.push({
    id: "database", what: "BoxPilot's database",
    often: !databaseSchedules ? unread : cadence(databaseSchedules) ?? "not scheduled",
    kept: policy?.minimumCopies ? `at least ${policy.minimumCopies}${policy.minimumAgeDays ? `, and every one under ${policy.minimumAgeDays} days old` : ""}` : unread,
    where: "this server",
    last: inputs.backups ? newest(inputs.backups.map((backup) => backup.createdAt)) : null,
    status: databaseSchedules && !databaseSchedules.length ? "warning" : undefined,
  });

  const machine = inputs.machine;
  const snapshotSchedules = schedules ? enabled(schedules, /^host\.snapshot\.create$/) : null;
  rows.push({
    id: "snapshot", what: "Machine snapshot (settings, secrets, network, firewall)",
    often: !snapshotSchedules ? unread : cadence(snapshotSchedules) ?? "not scheduled",
    kept: machine ? `the newest ${machine.keep || 3}` : unread,
    where: "this server",
    last: machine ? newest(machine.snapshots.map((snapshot) => snapshot.createdAt)) : null,
    status: snapshotSchedules && !snapshotSchedules.length ? "warning" : undefined,
  });

  // The copies elsewhere: a destination that is not set up is not a fault of the schedule, so
  // it is said plainly; one set up with nothing copying to it is.
  const copy = (id: "drive" | "ssh" | "cloud", what: string, configured: boolean | null, operationId: RegExp, kept: string, where: string, last: string | null): PolicyRow => {
    const found = schedules ? enabled(schedules, operationId) : null;
    if (configured === null) return { id, what, often: unread, kept: unread, where: unread, last: null };
    if (!configured) return { id, what, often: "not set up", kept: "—", where: "—", last: null, status: "neutral" };
    return { id, what, often: !found ? unread : cadence(found) ?? "not scheduled", kept, where, last, status: found && !found.length ? "warning" : undefined };
  };
  rows.push(copy("drive", "Copy to the backup drive", machine ? machine.sync.mount.mounted || Boolean(machine.sync.lastSync) : null, /^backup\.sync$/,
    "what is on this server, within the limits under Apps", machine?.sync.destination ?? "", machine?.sync.lastSync?.completedAt ?? null));
  const ssh = inputs.remoteSettings;
  const sshWhere = !ssh?.destination ? "" : "hidden" in ssh.destination ? "another machine" : `${ssh.destination.user}@${ssh.destination.host}:${ssh.destination.path}`;
  rows.push(copy("ssh", "Copy to another machine", ssh ? Boolean(ssh.destination) : null, /^backup\.remote\.sync$/, "what is on this server, as it is", sshWhere, syncedAt(ssh?.lastSync)));
  const cloud = inputs.cloudSettings;
  rows.push(copy("cloud", "Copy to the cloud", cloud ? Boolean(cloud.destination) : null, /^backup\.cloud\.sync$/,
    "everything ever copied: nothing is deleted there", cloud?.destination ? cloud.destination.provider : "", syncedAt(cloud?.lastSync)));
  return rows;
}
