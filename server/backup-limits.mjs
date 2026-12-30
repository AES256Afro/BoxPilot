/**
 * How many backups of an app are kept, and how much room they may take before BoxPilot says so
 * (ADR-026), on this server and on the backup drive.
 *
 * The copy to the backup drive never deleted anything, so a drive filled up with every nightly
 * backup ever made: 650 GB of app archives on the owner's NAS, ten more each night. The owner sets
 * how many copies stay, for all apps or for one, and a size above which an app is pointed out. The
 * number deletes; the size only warns. Until a number is set for the drive, nothing goes from it.
 *
 * What never goes, whatever the owner sets (planBackups): the newest few of each kind, a backup a
 * machine snapshot restores from, one that is still on this server when the drive is cleaned (the
 * next copy would only bring it back), and anything another server made.
 */
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { backupNamePattern, checkpointKeep } from "./app-backups.mjs";
import { backupMountpoint } from "./backup-mount.mjs";
import { readFileWithoutFollowing, replaceFileWithoutFollowing } from "./durable-file.mjs";
import { fixedRun } from "./exec.mjs";
import { defaultKeepBackupsPerApp, humanBytes } from "./housekeeping.mjs";
import { snapshotBackupReferences, snapshotNamePattern } from "./machine-snapshot-helper.mjs";
import { isAnotherServers, recordedServer, serverForRecord, serverIdentity } from "./server-identity.mjs";

/** Where an app's backups are: this server's own store, and the copies on the backup drive. */
export const backupPlaces = Object.freeze(["server", "drive"]);
/**
 * What holds until the owner sets something: five on this server (as every backup run kept before
 * there was a setting), all of them on the drive, and no warning. 0 means "no limit" for the last two.
 */
export const defaultBackupLimits = Object.freeze({ server: 5, drive: 0, warnGib: 0 });
/** What each may be set to; `drive` and `warnGib` may also be 0. */
export const backupLimitRanges = Object.freeze({ server: [defaultKeepBackupsPerApp, 30], drive: [defaultKeepBackupsPerApp, 1000], warnGib: [1, 100_000] });
/** How many of each kind stay in each place whatever is asked. */
const alwaysKept = defaultKeepBackupsPerApp;
/** How many of the drive's own machine snapshots are read for the backups they restore from. */
const driveSnapshotsRead = 3;
const appIdPattern = /^[a-z0-9][a-z0-9-]{1,62}$/;
const gib = 1024 ** 3;
const day = 86_400_000;

/** Whether one limit's value may be kept: a whole number in its range, or 0 where 0 means none. */
export function limitProblem(name, value) {
  const [low, high] = backupLimitRanges[name];
  if (Number.isInteger(value) && ((value >= low && value <= high) || (value === 0 && name !== "server"))) return null;
  return `must be a whole number from ${low} to ${high}${name === "server" ? "" : ", or 0 for no limit"}`;
}

/** The limits given, without the ones left out. One that is not valid throws: put aside, a looser limit an app has would give way to a stricter one for all. */
function validLimits(raw) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("limits must be an object");
  const limits = {};
  for (const name of Object.keys(backupLimitRanges)) {
    if (raw[name] === undefined) continue;
    const problem = limitProblem(name, raw[name]);
    if (problem) throw new Error(`${name} ${problem}`);
    limits[name] = raw[name];
  }
  return limits;
}

/** "20260816T101500Z.tar.gz" as a time. */
function takenAt(name) {
  const [, year, month, date, hour, minute, second] = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(name) ?? [];
  return Date.UTC(Number(year), Number(month) - 1, Number(date), Number(hour), Number(minute), Number(second));
}

/**
 * Which of one app's archives in one place go when `keep` of each kind stay (0: all of them stay).
 * Backups taken before a change are counted apart from the others, as a backup run prunes them, so a
 * run of settings changes cannot push the nightly ones out. Pure. Each comes back newest first with
 * `keptBecause`, null for one that goes.
 *
 * @param {Array<{ name: string, bytes: number, writtenAt: number | null, kind: string, others: boolean, recorded: boolean }>} archives
 * @param {{ keep: number, keepBeforeChange?: number, referenced?: Set<string>, stillHere?: Set<string>, now?: number }} options
 */
export function planBackups(archives, { keep, keepBeforeChange = keep, referenced = new Set(), stillHere = new Set(), now = Infinity }) {
  const newestFirst = [...archives].sort((left, right) => right.name.localeCompare(left.name));
  // Two servers copying to one folder: an archive that does not say who made it could be either's.
  const shared = newestFirst.some((archive) => archive.others);
  // Named for a time still to come (the clock ran ahead): counted, they would take the newest ones' places for years.
  const early = (archive) => takenAt(archive.name) > now + day;
  const own = newestFirst.filter((archive) => !archive.others && (archive.recorded || !shared) && !early(archive));
  const place = new Map();
  for (const kind of new Set(own.map((archive) => archive.kind))) {
    const same = own.filter((archive) => archive.kind === kind);
    same.forEach((archive, index) => place.set(archive.name, index));
    // Written last though its name sorts behind (the clock was wrong): that is the newest backup too.
    // On the drive the time is when it was copied; what was just made is still on this server there.
    const written = same.filter((archive) => archive.writtenAt !== null).sort((left, right) => right.writtenAt - left.writtenAt);
    if (written.length) place.set(written[0].name, 0);
  }
  return newestFirst.map((archive) => {
    const index = place.get(archive.name);
    const stay = archive.kind === "checkpoint" ? keepBeforeChange : keep;
    const keptBecause = archive.others ? "other-server"
      : index === undefined ? (early(archive) ? "future" : "unknown-server")
        : index < alwaysKept ? "newest"
          : stay === 0 || index < stay ? "limit"
            : referenced.has(archive.name) ? "snapshot"
              : stillHere.has(archive.name) ? "on-server" : null;
    return { ...archive, keptBecause };
  });
}

/** Why one stays, for the job's log. */
const keptWords = {
  newest: `one of the newest ${alwaysKept}`, limit: "within the limit", snapshot: "a machine snapshot restores from it",
  "on-server": "still on this server, so the next copy would bring it back", "other-server": "another server made it", future: "its name says a time still to come", "unknown-server": "its record does not say which server made it",
};

/** Run `task` over `items`, a few at a time: a network share answers each file on its own round trip. */
async function eachOf(items, task, width = 16) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await task(items[index]);
  }));
  return results;
}

/**
 * `base/relative` opened level by level, never through a link: the drive is only as trustworthy as
 * whoever last held it, and root deletes by these paths. On Linux the path returned goes through the
 * open folder itself, so one swapped for a link after the check changes nothing. Null when missing.
 * @param {string} base the caller's to trust @param {string[]} parts
 */
async function openRealFolder(base, parts) {
  let handle = await open(base, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!handle) return null;
  let literal = base;
  const through = async (current, fallback) => {
    const viaHandle = `/proc/self/fd/${current.fd}`;
    return process.platform === "linux" && (await lstat(viaHandle).catch(() => null)) ? viaHandle : fallback;
  };
  try {
    for (const part of parts) {
      const next = path.join(await through(handle, literal), part);
      literal = path.join(literal, part);
      const info = await lstat(next).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
      if (!info) { await handle.close(); return null; }
      if (!info.isDirectory()) throw Object.assign(new Error(`${literal} is ${info.isSymbolicLink() ? "a link" : "not a folder"}, so nothing in it was read or deleted`), { code: "ELOOP" });
      const opened = await open(next, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
      await handle.close();
      handle = opened;
    }
    const folder = handle;
    return { path: await through(folder, literal), literal, close: () => folder.close() };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * @param {{
 *   applicationBackupRoot?: string, machineSnapshotRoot?: string, mountRoot?: string, file?: string, usageFile?: string,
 *   run?: typeof fixedRun, tarBinary?: string, identity?: () => Promise<{ id: string, name: string }>, now?: () => Date,
 *   mountState?: () => Promise<{ mounted: boolean, blocker?: string | null }>,
 * }} [options] `mountState` is the machine snapshot helper's: whether the backup drive is mounted.
 */
export function createBackupLimits({
  applicationBackupRoot = path.join(process.env.BOXPILOT_APPLICATION_BACKUP_ROOT ?? "/var/lib/boxpilot-managed/backups", "catalog"),
  machineSnapshotRoot = process.env.BOXPILOT_MACHINE_SNAPSHOT_ROOT ?? "/var/lib/boxpilot-managed/machine-snapshots",
  mountRoot = process.env.BOXPILOT_BACKUP_SYNC_MOUNT ?? process.env.BOXPILOT_CONTROLLER_BACKUP_MOUNT ?? backupMountpoint,
  // The owner's limits, and what the last copy to the drive measured: root's, in the helper's own state.
  file = process.env.BOXPILOT_BACKUP_LIMITS_FILE ?? "/var/lib/boxpilot-managed/app-backup-limits.json",
  usageFile = process.env.BOXPILOT_BACKUP_USAGE_FILE ?? "/var/lib/boxpilot-managed/app-backup-usage.json",
  run = fixedRun,
  tarBinary = process.env.BOXPILOT_TAR_BINARY ?? "/usr/bin/tar",
  identity = serverIdentity,
  now = () => new Date(),
  mountState = async () => ({ mounted: false, blocker: "The backup drive's state was not read" }),
} = {}) {
  const mirror = "boxpilot-local-mirror";
  /** A place's folder of app backups: a root to trust, and the way on from it that is checked. */
  const where = {
    server: { base: path.resolve(applicationBackupRoot), parts: [] },
    drive: { base: path.resolve(mountRoot), parts: [mirror, "application-backups"] },
  };
  /** An archive's record never changes once written, and a share answers slowly: read once per archive. */
  const records = new Map();
  let measured = null;

  /** The limits as saved: `all` for every app, `apps` for the ones with their own. A file that cannot be read stops a deletion. */
  async function readLimits() {
    let text;
    try { text = String(await readFileWithoutFollowing(file)); } catch (error) {
      if (error.code === "ENOENT") return { all: {}, apps: {} };
      throw new Error(`The backup limits could not be read: ${error.message}`);
    }
    try {
      const saved = JSON.parse(text);
      if (!saved || typeof saved !== "object" || !saved.apps || typeof saved.apps !== "object") throw new Error("no limits in it");
      return { all: validLimits(saved.all), apps: Object.fromEntries(Object.entries(saved.apps).filter(([id]) => appIdPattern.test(id)).map(([id, limits]) => [id, validLimits(limits)])) };
    } catch (error) { throw new Error(`${file} does not hold backup limits (${error.message}), so no backup was deleted. Set the limits again on the Backups page after removing the file.`); }
  }

  /** What holds for one app: its own limit, else the one for all apps, else the default. */
  const limitsOf = (saved, id) => ({ ...defaultBackupLimits, ...saved.all, ...(Object.hasOwn(saved.apps, id) ? saved.apps[id] : {}) });

  /** How many backups of an app a backup run keeps on this server; the most there can be when the limits cannot be read, since the owner may have set that. */
  async function serverKeep(id) {
    return readLimits().then((saved) => limitsOf(saved, id).server, () => backupLimitRanges.server[1]);
  }

  async function recordOf(folder, name, info) {
    const key = `${folder.literal}/${name}`;
    const stamp = `${info.size}:${info.mtimeMs}`;
    const known = records.get(key);
    if (known?.stamp === stamp) return known.record;
    // No record, or one that is not a record, is one thing; a drive that did not answer is another: read
    // as "no record", another server's archive would pass for this one's, and could be deleted.
    const text = await readFileWithoutFollowing(path.join(folder.path, name.replace(/\.tar\.gz$/, ".json"))).catch((error) => { if (["ENOENT", "ELOOP", "EINVAL"].includes(error.code)) return null; throw error; });
    let record = null;
    try { record = text === null ? null : JSON.parse(String(text)); } catch { record = null; }
    if (record) records.set(key, { stamp, record });
    return record;
  }

  /** One app's archives in one place. Regular files with an archive's name only; a link is not one. */
  async function archivesIn(place, id, self) {
    const folder = await openRealFolder(where[place].base, [...where[place].parts, id]);
    if (!folder) return [];
    try {
      const names = (await readdir(folder.path)).filter((name) => backupNamePattern.test(name));
      const found = await eachOf(names, async (name) => {
        const info = await lstat(path.join(folder.path, name)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
        if (!info?.isFile()) return null;
        const record = await recordOf(folder, name, info);
        return { name, bytes: info.size, writtenAt: place === "server" ? info.mtimeMs : null, kind: record?.checkpoint ? "checkpoint" : "backup", others: isAnotherServers(record, self), recorded: recordedServer(record) !== null };
      });
      return found.filter((entry) => entry !== null);
    } finally { await folder.close(); }
  }

  /** The apps with a folder in a place. */
  async function appsIn(place) {
    const folder = await openRealFolder(where[place].base, where[place].parts);
    if (!folder) return [];
    try {
      return (await readdir(folder.path, { withFileTypes: true })).filter((entry) => entry.isDirectory() && appIdPattern.test(entry.name)).map((entry) => entry.name).sort();
    } finally { await folder.close(); }
  }

  /**
   * The backups machine snapshots restore from: those kept here, and for the drive its own newest few
   * too, which a rebuilt server starts from when it has none of its own. Throws when one cannot be
   * read, so nothing is deleted that it may name.
   */
  async function referencesFor(place, self) {
    const readFrom = (options) => snapshotBackupReferences({ ...options, run, tarBinary }).catch((error) => {
      throw new Error(`${error.message}, and an old backup it restores from could be among these, so none was deleted`);
    });
    const references = [await readFrom({ snapshotRoot: machineSnapshotRoot })];
    if (place === "drive") {
      const folder = await openRealFolder(where.drive.base, [mirror, "machine-snapshots"]);
      if (folder) {
        try {
          const names = [];
          for (const name of (await readdir(folder.path)).filter((entry) => snapshotNamePattern.test(entry)).sort().reverse()) {
            if (names.length === driveSnapshotsRead) break;
            if (!(await lstat(path.join(folder.path, name)).catch(() => null))?.isFile()) continue;
            const meta = await readFileWithoutFollowing(path.join(folder.path, `${name}.meta.json`)).then((text) => JSON.parse(String(text))).catch(() => null);
            if (!isAnotherServers(meta, self)) names.push(name);
          }
          references.push(await readFrom({ snapshotRoot: folder.literal, names }));
        } finally { await folder.close(); }
      }
    }
    return (id) => new Set(references.flatMap((found) => [...found.get(id) ?? []]));
  }

  async function assertDrive() {
    const mount = await mountState();
    if (!mount.mounted) throw new Error(mount.blocker ?? "The backup drive is not mounted");
  }

  /**
   * One app's archives in a place, each with whether it goes. On this server a checkpoint prunes the
   * ones before it to a number of its own, which the owner's limit does not lower.
   */
  async function planFor(place, id, keep, { self, references, keepBeforeChange = place === "server" ? Math.max(keep, checkpointKeep) : keep }) {
    const archives = await archivesIn(place, id, self);
    const stillHere = place === "drive" ? new Set((await archivesIn("server", id, self)).map((archive) => archive.name)) : new Set();
    return planBackups(archives, { keep, keepBeforeChange, referenced: references(id), stillHere, now: now().getTime() });
  }

  /** Delete one archive and then its record. In this order: an archive left without its record would no longer say who made it. */
  async function removeArchive(folder, name) {
    const target = path.join(folder.path, name);
    const info = await lstat(target).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (!info?.isFile()) return false;
    await rm(target);
    await rm(path.join(folder.path, name.replace(/\.tar\.gz$/, ".json")), { force: true });
    records.delete(`${folder.literal}/${name}`);
    return true;
  }

  /** Delete the planned archives of one app in one place, saying each. */
  async function removePlanned(place, id, going, say) {
    let copies = 0; let bytes = 0;
    const failed = [];
    const folder = going.length ? await openRealFolder(where[place].base, [...where[place].parts, id]) : null;
    if (!folder) return { copies, bytes, failed };
    try {
      for (const archive of going) {
        try {
          if (!await removeArchive(folder, archive.name)) continue;
          copies += 1; bytes += archive.bytes;
          say(`${id}: deleted ${archive.name} from ${place === "drive" ? "the backup drive" : "this server"} (${humanBytes(archive.bytes)})`);
        } catch (error) {
          failed.push(`${id}/${archive.name}: ${error.message}`);
          say(`${id}: could not delete ${archive.name}: ${error.message}`, "stderr");
        }
      }
    } finally { await folder.close(); }
    return { copies, bytes, failed };
  }

  /**
   * Hold the saved limits now: in each place, every app's backups beyond its number go. The drive's
   * part runs after each copy to it, so it stays at what the owner set.
   * @param {{ places?: readonly string[], progress?: ((line: string, stream?: string) => void) | null }} [options]
   */
  async function apply({ places = backupPlaces, progress = null } = {}) {
    const say = (line, stream = "stdout") => progress?.(line, stream);
    const saved = await readLimits();
    const self = await serverForRecord(identity);
    const removed = []; const failed = [];
    for (const place of places) {
      const ids = (await appsIn(place)).filter((id) => limitsOf(saved, id)[place] !== 0);
      if (!ids.length) continue;
      const references = await referencesFor(place, self);
      for (const id of ids) {
        const planned = await planFor(place, id, limitsOf(saved, id)[place], { self, references });
        const gone = await removePlanned(place, id, planned.filter((archive) => archive.keptBecause === null), say);
        failed.push(...gone.failed);
        if (gone.copies) removed.push({ place, id, copies: gone.copies, bytes: gone.bytes });
      }
    }
    const freedBytes = removed.reduce((sum, entry) => sum + entry.bytes, 0);
    const copies = removed.reduce((sum, entry) => sum + entry.copies, 0);
    say(copies ? `Deleted ${copies} old backup${copies === 1 ? "" : "s"}, ${humanBytes(freedBytes)}.` : "No backup is over its limit.");
    if (failed.length) throw new Error(`${failed.length} old backup${failed.length === 1 ? "" : "s"} could not be deleted: ${failed.slice(0, 3).join("; ")}`);
    return { removed, copies, freedBytes };
  }

  /** The saved limits with `limits` put in for every app, or for `id` alone (none given: that app follows the others again). */
  function withLimits(saved, { id = null, ...limits }) {
    const given = validLimits(limits);
    if (id === null) return { all: given, apps: saved.apps };
    if (!appIdPattern.test(id)) throw new Error("App id is invalid");
    const { [id]: _previous, ...others } = saved.apps;
    return { all: saved.all, apps: Object.keys(given).length ? { ...others, [id]: given } : others };
  }

  /** Save limits, and hold them at once: the owner read what goes (preview) before approving. */
  async function setLimits({ progress = null, ...request }) {
    const next = withLimits(await readLimits(), request);
    const mount = await mountState();
    await replaceFileWithoutFollowing(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    progress?.("Limits saved.", "stdout");
    if (!mount.mounted) progress?.("The backup drive is not mounted; its copies are looked at after the next copy to it.", "stdout");
    const result = await apply({ places: mount.mounted ? backupPlaces : ["server"], progress });
    await measure();
    return { limits: next, ...result };
  }

  /** What saving these limits would delete now, per app and place. Reads only. */
  async function previewLimits(request) {
    const next = withLimits(await readLimits(), request);
    const self = await serverForRecord(identity);
    const mount = await mountState();
    const going = [];
    for (const place of mount.mounted ? backupPlaces : ["server"]) {
      const ids = (await appsIn(place)).filter((id) => limitsOf(next, id)[place] !== 0);
      if (!ids.length) continue;
      const references = await referencesFor(place, self);
      for (const id of ids) {
        const old = (await planFor(place, id, limitsOf(next, id)[place], { self, references })).filter((archive) => archive.keptBecause === null);
        if (old.length) going.push({ place, id, copies: old.length, bytes: old.reduce((sum, archive) => sum + archive.bytes, 0), newestAt: new Date(takenAt(old[0].name)).toISOString(), oldestAt: new Date(takenAt(old.at(-1).name)).toISOString() });
      }
    }
    return { going, copies: going.reduce((sum, entry) => sum + entry.copies, 0), bytes: going.reduce((sum, entry) => sum + entry.bytes, 0), drive: { answered: mount.mounted, reason: mount.mounted ? null : mount.blocker ?? null } };
  }

  /** One app's archives in one place, oldest first, for choosing how many of the oldest to delete. */
  async function oldest({ id, place }) {
    if (place === "drive") await assertDrive();
    const self = await serverForRecord(identity);
    const planned = await planFor(place, id, alwaysKept, { self, references: await referencesFor(place, self), keepBeforeChange: alwaysKept });
    return { id, place, alwaysKept, archives: planned.reverse().map((archive) => ({ artifact: archive.name, createdAt: new Date(takenAt(archive.name)).toISOString(), sizeBytes: archive.bytes, beforeChange: archive.kind === "checkpoint", keptBecause: archive.keptBecause })) };
  }

  /**
   * Delete the backups the owner saw listed (oldest). One goes only if it was listed and may still go
   * when the job runs: one that a machine snapshot has come to need, say, stays whatever the list said.
   */
  async function removeOldest({ id, place, names, progress = null }) {
    const say = (line, stream = "stdout") => progress?.(line, stream);
    if (place === "drive") await assertDrive();
    const self = await serverForRecord(identity);
    const planned = await planFor(place, id, alwaysKept, { self, references: await referencesFor(place, self), keepBeforeChange: alwaysKept });
    const going = []; const kept = [];
    for (const name of new Set(names)) {
      const archive = planned.find((entry) => entry.name === name);
      if (archive && archive.keptBecause === null) going.push(archive);
      else { kept.push(name); say(`${id}: kept ${name}: ${archive ? keptWords[archive.keptBecause] : "it is not there any more"}`); }
    }
    const gone = await removePlanned(place, id, going, say);
    say(`Deleted ${gone.copies} of ${new Set(names).size}, ${humanBytes(gone.bytes)}.`);
    await measure();
    if (gone.failed.length) throw new Error(`${gone.failed.length} could not be deleted: ${gone.failed.slice(0, 3).join("; ")}`);
    return { id, place, copies: gone.copies, freedBytes: gone.bytes, kept };
  }

  /** What each app's backups take in each place, against its limits, and how soon the drive is full. */
  async function usage() {
    const saved = await readLimits();
    const self = await serverForRecord(identity);
    const mount = await mountState();
    const at = now().getTime();
    const apps = new Map();
    const places = {};
    let addedPerDay = 0;
    const unread = (place, reason) => ({ answered: false, reason, freeBytes: null, totalBytes: null, ...(place === "drive" ? { addedPerDayBytes: null, fullInDays: null } : {}) });
    for (const place of backupPlaces) {
      if (place === "drive" && !mount.mounted) { places.drive = unread(place, mount.blocker ?? null); continue; }
      try {
        for (const id of await appsIn(place)) {
          const archives = (await archivesIn(place, id, self)).filter((archive) => !archive.others);
          if (!archives.length) continue;
          const limits = limitsOf(saved, id);
          const bytes = archives.reduce((sum, archive) => sum + archive.bytes, 0);
          const nightly = archives.filter((archive) => archive.kind === "backup").length;
          const entry = apps.get(id) ?? { id, limits: { ...limits, own: Object.hasOwn(saved.apps, id) }, server: null, drive: null };
          entry[place] = { copies: nightly, beforeChange: archives.length - nightly, bytes, over: limits.warnGib > 0 && bytes > limits.warnGib * gib };
          apps.set(id, entry);
          // An app at its limit loses an old copy for each new one, so it does not fill the drive further.
          if (place === "drive" && (limits.drive === 0 || nightly < limits.drive)) addedPerDay += archives.filter((archive) => takenAt(archive.name) > at - 14 * day).reduce((sum, archive) => sum + archive.bytes, 0) / 14;
        }
        const room = await statfs(where[place].base).catch(() => null);
        const freeBytes = room ? Number(room.bavail) * Number(room.bsize) : null;
        places[place] = { answered: true, reason: null, freeBytes, totalBytes: room ? Number(room.blocks) * Number(room.bsize) : null,
          ...(place === "drive" ? { addedPerDayBytes: Math.round(addedPerDay), fullInDays: freeBytes !== null && addedPerDay > 0 ? Math.floor(freeBytes / addedPerDay) : null } : {}) };
      } catch (error) {
        places[place] = unread(place, error.message);
      }
    }
    const list = [...apps.values()].sort((left, right) => ((right.drive?.bytes ?? 0) + (right.server?.bytes ?? 0)) - ((left.drive?.bytes ?? 0) + (left.server?.bytes ?? 0)) || left.id.localeCompare(right.id));
    measured = { measuredAt: now().toISOString(), all: { ...defaultBackupLimits, ...saved.all }, defaults: defaultBackupLimits, ranges: backupLimitRanges, alwaysKept, places, apps: list };
    return measured;
  }

  /** Measure again after a deletion, for the next scan. Only a figure: it never fails the job that deleted. */
  async function measure() {
    try { await replaceFileWithoutFollowing(usageFile, `${JSON.stringify(await usage())}\n`, { mode: 0o600 }); } catch { /* The page measures again when it opens. */ }
  }

  /** The last measurement, for a scan that must not wake a sleeping drive to ask: null before the first. */
  async function lastUsage() {
    if (measured) return measured;
    return readFileWithoutFollowing(usageFile).then((text) => JSON.parse(String(text))).catch(() => null);
  }

  /**
   * After a copy to the drive: hold the drive's limits and measure. What goes wrong here is said and
   * does not fail the copy, which is done and verified by now.
   */
  async function afterCopy({ progress = null } = {}) {
    try {
      const result = await apply({ places: ["drive"], progress });
      await measure();
      return { copies: result.copies, freedBytes: result.freedBytes };
    } catch (error) {
      progress?.(`Old backups on the backup drive were not all deleted: ${error.message}`, "stderr");
      return { copies: 0, freedBytes: 0, error: error.message };
    }
  }

  return { serverKeep, usage, lastUsage, previewLimits, setLimits, oldest, removeOldest, afterCopy };
}
