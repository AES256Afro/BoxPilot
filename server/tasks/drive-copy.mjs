import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fixedRun } from "../exec.mjs";
import { mkdirWithoutFollowing, readFileWithoutFollowing, replaceFileWithoutFollowing, writeFileDurably } from "../durable-file.mjs";
import { backupMountName, mountpointFor } from "../backup-mount.mjs";
import { assertNotReservedMountName, containersBoundTo, deviceFor, hostMountAt, hostNamespace, managedDrive, mountNamePattern, parseManagedFstab, permissionlessFilesystems, processesUsing, unmountFromHost } from "./storage.mjs";
import { disksUnder, storageSafelyRemove, verificationAllows, verifyFstab } from "./drive-shutdown.mjs";
import { mountedFrom } from "./mount-agreement.mjs";

/**
 * Copying a drive onto another before it fails for good, and putting the copy in its place.
 *
 * storageCopyDrive copies everything on one drive BoxPilot manages onto another (its top, or a new
 * folder on it) with rsync, and then compares the two. It is built for a disk that is failing:
 * - a file that cannot be read is said by name and the copy goes on, rather than one bad sector
 *   ending a copy of terabytes; every such file is listed in .boxpilot-unreadable.txt beside the copy;
 * - it stops itself inside its time, and the next run continues where it stopped: every file already
 *   copied is skipped, and only the one cut off is sent again (rsync removes its half on SIGTERM);
 * - a continuing run leaves the files that could not be read alone unless asked to try them again,
 *   since each try puts the failing disk through its retries;
 * - .boxpilot-copy.json at the top of the copy says which drive it is a copy of and how far it got,
 *   so a run continues only its own copy and never writes over a drive or folder that holds anything
 *   else.
 *
 * storageSwapDrive then gives the copy the old drive's place: one last pass with the apps using it
 * stopped and the old drive read-only, a comparison, and the two fstab entries swapped, so the copy
 * mounts at the old mountpoint and the apps, file shares and schedules that name that folder carry on
 * with it. The old drive's entry is kept under another name, mounted there or safely removed.
 *
 * Root-side, run by scripts/boxpilot-run.mjs inside boxpilot-run@.service. Its own mount namespace
 * (PrivateTmp=) is why mounts and unmounts go through PID 1's (hostNamespace, unmountFromHost) and
 * why the list of files to leave out is written under its private /tmp.
 */

const fstabPath = "/etc/fstab";
const candidatePath = "/etc/fstab.boxpilot-new";
const binaries = {
  rsync: "/usr/bin/rsync",
  df: "/usr/bin/df",
  mount: "/usr/bin/mount",
  umount: "/usr/bin/umount",
  docker: process.env.BOXPILOT_DOCKER_BINARY ?? "/usr/bin/docker",
  systemctl: process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl",
};

export const copyRecordName = ".boxpilot-copy.json";
export const unreadableListName = ".boxpilot-unreadable.txt";
/** Where the swap's last pass keeps what it takes off the copy or writes over: the copy's own earlier files. */
export const setAsideName = ".boxpilot-set-aside";
/** What a new filesystem holds before anyone writes to it: a drive with only these is empty. */
const housekeepingNames = new Set(["lost+found", "System Volume Information"]);
/** What a copy holds that is not the drive's. */
const ownNames = new Set([...housekeepingNames, copyRecordName, unreadableListName, setAsideName]);
/** A folder inside the destination drive, as app.data.move takes one: up to four plain levels. */
export const copyFolderPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/;
export const verifyModes = Object.freeze(["sizes", "contents"]);
export const oldDriveStates = Object.freeze(["mounted", "removed"]);

const budgetBounds = { least: 10 * 60_000, most: 12 * 60 * 60_000 - 60_000 };
/** Kept at the end of the budget for writing down where the copy got to, after rsync is stopped. */
const closingReserveMs = 2 * 60_000;
/** How often rsync's running total goes into the job log: once a second would fill it in an hour. */
const progressEveryMs = 60_000;
/** The read errors logged as they come; the rest are counted, and every file is in the list. */
const loggedErrorLimit = 300;
/** rsync's error lines kept for reading back: a disk that has died outright gives one per file. */
const keptErrorLimit = 200_000;
/** The names a comparison keeps of what differs; it counts them all. */
const keptDifferenceLimit = 1_000;
/** The names a result and its warnings carry; the list file has them all. */
const sampleSize = 10;
const lastPassMs = 60 * 60_000;
/** All the last passes together: with the comparison and the apps' stops, inside the job's two hours. */
const lastPassesMs = 80 * 60_000;
/** The last pass is made again without the files it could not read, this many times in all. */
const lastPassTries = 3;
const compareMs = 15 * 60_000;

const tail = (text) => String(text ?? "").split("\n").filter(Boolean).slice(-3).join(" ");
const listOf = (names) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Bytes as a person reads them on the Storage page: GiB below a TiB, TiB above. */
function sizeWords(bytes) {
  if (!Number.isFinite(bytes)) return "an unknown amount";
  return bytes >= 1024 ** 4 ? `${(bytes / 1024 ** 4).toFixed(1)} TiB` : `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

/** A bind at or under the folder. Not one above it: File Browser with /mnt holds every drive and writes to none of them. */
function bindsInside(source, mountpoint) {
  const clean = (value) => String(value ?? "").replace(/\/+$/, "");
  return clean(source) === clean(mountpoint) || clean(source).startsWith(`${clean(mountpoint)}/`);
}

/** The first `count` names, and how many more there are of `total`, for a sentence. */
function sample(names, count = sampleSize, total = names.length) {
  return `${names.slice(0, count).join(", ")}${total > count ? ` and ${total - count} more` : ""}`;
}

/**
 * What rsync said went wrong, by file. A file the sender could not read is one that is not on the
 * copy: rsync names it with its full path (`read errors mapping "/mnt/x/a.mkv": Input/output error (5)`,
 * `opendir "/mnt/x/dir" failed: ...` for a folder it could not list), or, once a file read with errors
 * has failed its checksum twice, by its name in the transfer (`ERROR: a.mkv failed verification --
 * update discarded.`). A WARNING about the same file is its first try, not the end of it. The
 * receiver's errors are about the destination: a write that failed, and the drive filling up.
 * rsync 3.1 writes no `[sender]` tag; 3.2 and later do.
 * @param {string[]} lines rsync's stderr
 * @param {{ sourceRoot: string, destinationRoot: string }} roots
 */
export function parseRsyncErrors(lines, { sourceRoot, destinationRoot }) {
  /** @type {Map<string, string>} */
  const unreadable = new Map();
  const notWritten = [];
  let noSpace = false;
  let sourceGone = false;
  // Normalized first, so a name that climbs out (rsync never prints one) is not taken for one inside.
  const under = (full, root) => {
    const clean = path.posix.normalize(full);
    if (clean === root || clean === `${root}/`) return "";
    return clean.startsWith(`${root}/`) ? clean.slice(root.length + 1).replace(/\/$/, "") : null;
  };
  const inside = (name) => { const clean = path.posix.normalize(name); return clean === ".." || clean.startsWith("../") || clean.startsWith("/") ? null : clean; };
  for (const raw of lines) {
    const line = String(raw ?? "").trim();
    // The receiver names the file with its full path, quoted (full_fname); rsync before 3.0 did not quote it.
    const failed = line.match(/^ERROR: "?(.+?)"? failed verification -- update (?:discarded|put into partial-dir|retained)\.?$/);
    if (failed) {
      const name = failed[1].startsWith("/") ? under(failed[1], destinationRoot) ?? under(failed[1], sourceRoot) : inside(failed[1]);
      if (name && !unreadable.has(name)) unreadable.set(name, "read with errors");
      continue;
    }
    const message = line.match(/^rsync: (?:\[(sender|receiver|generator)\] )?(.+)$/);
    if (!message) continue;
    const [, role, text] = message;
    if (/No space left on device|Disk quota exceeded/.test(text)) noSpace = true;
    const first = text.indexOf("\"");
    const last = text.lastIndexOf("\"");
    if (first < 0 || last <= first) continue;
    const verb = text.slice(0, first).replace(/[(\s]+$/, "");
    const full = text.slice(first + 1, last);
    const reason = text.slice(last + 1).replace(/^\)?\s*(?:failed)?:?\s*/, "").trim() || "could not be read";
    const fromSource = under(full, sourceRoot);
    // The drive itself, not a file on it: it dropped off.
    if (fromSource === "" && role !== "receiver") sourceGone = true;
    if (fromSource && role !== "receiver" && /^(?:read errors mapping|send_files failed to open|opendir|readdir|readlink_stat|link_stat|stat)$/.test(verb)) {
      if (/No such file or directory/.test(reason)) continue;   // gone since the list was made: nothing to copy
      const folder = /^(?:opendir|readdir)$/.test(verb);
      const name = folder ? `${fromSource}/` : fromSource;
      if (!unreadable.has(name)) unreadable.set(name, reason);
      continue;
    }
    const intoDestination = under(full, destinationRoot);
    if (intoDestination !== null && role !== "sender") notWritten.push({ path: intoDestination, reason });
  }
  return { unreadable, notWritten, noSpace, sourceGone };
}

/**
 * rsync's itemized changes from a dry run (`-i -n`): the entries the copy does not have as the
 * source does. `>f` is a file whose contents would be sent, `cd`/`cL` a folder or link that is
 * missing, `hf` a hard link. A leading `.` is a change of attributes only (a folder's time), which
 * is not a difference in what is kept.
 */
export function parseItemized(lines) {
  return lines.map(itemizedName).filter((name) => name !== null);
}

function itemizedName(line) {
  // Only on the copy (a pass with --delete says so): left there, a database's old log is replayed over the newer database.
  const extra = String(line ?? "").match(/^\*deleting\s+(.+)$/);
  if (extra) return extra[1];
  const match = String(line ?? "").match(/^([<>ch.])([fdLDS])[.+?a-zA-Z ]{9}\s(.+?)(?: -> .*| => .*)?$/);
  return match && match[1] !== "." ? match[3] : null;
}

/** "Number of regular files transferred" and "Total transferred file size" from rsync's --stats. */
export function parseTransferStats(lines) {
  const text = lines.join("\n");
  const number = (pattern) => { const found = text.match(pattern); return found ? Number(found[1].replace(/[,.]/g, "")) : null; };
  return {
    files: number(/Number of regular files transferred:\s*([\d,.]+)/),
    bytes: number(/Total transferred file size:\s*([\d,.]+)/),
  };
}

/**
 * A name in rsync's exclude syntax, anchored at the top of the transfer. A pattern with *, ? or [
 * in it is matched as a wildcard, and then a backslash escapes; one without is matched as written,
 * backslashes and all (rsync's man page, INCLUDE/EXCLUDE PATTERN RULES).
 */
export function exclusionFor(name) {
  const anchored = `/${name}`;
  return /[*?[]/.test(anchored) ? anchored.replace(/[*?[\\]/g, "\\$&") : anchored;
}

const keepsNoOwners = (fstype) => permissionlessFilesystems.includes(fstype ?? "");

/**
 * The rsync options every pass shares, for these two filesystems. `keepsAside`: the swap's passes,
 * which fill the copy's set-aside folder and must not take it off again. A copy brings the drive's
 * own along: after an earlier swap it may hold the only copy of a file.
 */
function rsyncOptions({ sourceType, targetType, keepsAside = false }) {
  const sourceKeepsNoOwners = keepsNoOwners(sourceType);
  const targetKeepsNoOwners = keepsNoOwners(targetType);
  return [
    // exFAT, FAT and NTFS keep no owners or modes: -a onto one fails a chown for every file, and
    // rsync calls the whole copy partial. Onto a Linux filesystem owners, modes and links are kept.
    ...(targetKeepsNoOwners ? ["-rt"] : ["-aH", "--numeric-ids"]),
    // Every file on an exFAT drive reads as 0755, which is the mount's, not the file's: on ext4
    // that would make every file executable.
    ...(!targetKeepsNoOwners && sourceKeepsNoOwners ? ["--chmod=D755,F644"] : []),
    // FAT keeps times to two seconds and exFAT to ten milliseconds: without this a copy onto one
    // never compares equal, and every run would send every file again.
    ...(sourceKeepsNoOwners || targetKeepsNoOwners ? ["--modify-window=1"] : []),
    "--one-file-system",
    // Names with accents as they are, not as \#303\#251: the service runs in the C locale, and a
    // name escaped in an error could not be found again to leave it out of the next pass.
    "-8",
    "--exclude=/lost+found/", `--exclude=/${copyRecordName}`, `--exclude=/${unreadableListName}`,
    ...(keepsAside ? [`--exclude=/${setAsideName}/`] : []),
  ];
}

/** The `df` figure for a mounted folder, or null when it gives no plain number. */
async function dfBytes(run, field, folder) {
  const answer = await run(binaries.df, [`--output=${field}`, "-B1", folder], { timeout: 30_000 });
  const last = String(answer.stdout ?? "").trim().split("\n").at(-1)?.trim() ?? "";
  return answer.ok && /^\d+$/.test(last) ? Number(last) : null;
}

/** The record at the top of a copy, or null when there is none. One that cannot be read is refused rather than guessed at. */
async function readRecord(files, folder) {
  const text = await files.read(path.posix.join(folder, copyRecordName));
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    if (record && typeof record === "object" && typeof record.copyOf === "string") return record;
  } catch { /* refused below */ }
  throw new Error(`${path.posix.join(folder, copyRecordName)} is not a copy record BoxPilot can read, so nothing was changed. Move it away if the folder is meant for this copy.`);
}

async function readList(files, folder) {
  const text = await files.read(path.posix.join(folder, unreadableListName));
  // A name can end in a space; only the line ending is taken off.
  return text === null ? [] : text.split("\n").map((line) => line.replace(/\r$/, "")).filter(Boolean);
}

async function writeList(files, folder, names) {
  const file = path.posix.join(folder, unreadableListName);
  if (names.length) await files.write(file, `${names.join("\n")}\n`);
  else await files.remove(file);
}

/** Milliseconds since the task began. */
function startTimer() {
  const began = Date.now();
  return () => Date.now() - began;
}

const defaultFiles = {
  readFile,
  /** Whether a folder lists: a dead drive's mount answers an I/O error. */
  readable: (folder) => readdir(folder).then(() => true, () => false),
  /** The names in a folder, or null when there is no folder there. */
  entries: (folder) => readdir(folder).catch((error) => { if (error.code === "ENOENT") return null; throw error; }),
  lstat,
  exists: (file) => lstat(file).then(() => true, () => false),
  /** A file at the top of a copy, never through a link: an app may own the drive. Null when absent. */
  read: (file) => readFileWithoutFollowing(file).catch((error) => { if (error.code === "ENOENT") return null; throw error; }),
  write: (file, text) => replaceFileWithoutFollowing(file, text, { mode: 0o644 }),
  remove: (file) => rm(file, { force: true }),
  /** A folder of real folders under a drive, made one level at a time (mkdirWithoutFollowing). */
  makeFolder: (base, relative) => mkdirWithoutFollowing(base, relative, { mode: 0o755 }),
  /** A mountpoint under /mnt, which only root writes. */
  mountpoint: (folder) => mkdir(folder, { recursive: true, mode: 0o755 }),
  /** A file under the task's private /tmp, for rsync to read; returns its path and how to remove it. */
  scratch: async (name, data) => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "boxpilot-copy-"));
    const file = path.join(folder, name);
    await writeFileDurably(file, data, { mode: 0o600, flag: "wx" });
    return { file, remove: () => rm(folder, { recursive: true, force: true }) };
  },
  writeFile: writeFileDurably,
  rename,
  unlink,
};

/**
 * Whether `relative` is there under `base`, as real folders all the way down. A link or a file on
 * the way is refused: root's copy would follow it wherever it points.
 */
async function folderThere(files, base, relative) {
  let current = base;
  for (const part of relative.split("/")) {
    current = path.posix.join(current, part);
    const info = await files.lstat(current).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (!info) return false;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${current} is not a plain folder, so nothing was copied`);
  }
  return true;
}

/** Write the names to leave out of a pass, null-separated (--from0) so no name can break the list. */
async function exclusionFile(files, names) {
  if (!names.length) return null;
  return files.scratch("exclude", `${names.map(exclusionFor).join("\0")}\0`);
}

/**
 * Run rsync once, with its running total in the job log at most once a minute and each error as it
 * comes, up to a limit. A comparison (`compare`) logs nothing of its own output: it counts what
 * differs and keeps the first names.
 */
async function rsyncPass(run, args, { timeout, log, clock, compare = false }) {
  const errors = [];
  const output = [];
  const differing = { count: 0, names: [] };
  let leftOut = 0;
  let progressAt = -Infinity;
  let logged = 0;
  const onLine = (line, stream) => {
    if (stream === "stderr") {
      if (errors.length < keptErrorLimit) errors.push(line);
      if (logged < loggedErrorLimit) log?.(line, "stderr");
      else if (logged === loggedErrorLimit) log?.("More errors follow; each file that could not be read is listed when the copy ends", "stderr");
      logged += 1;
      return;
    }
    if (compare) {
      const name = itemizedName(line);
      if (name !== null) { differing.count += 1; if (differing.names.length < keptDifferenceLimit) differing.names.push(name); }
      return;
    }
    if (/^\s*[\d,.]+\s+\d+%/.test(line)) {
      if (clock() - progressAt >= progressEveryMs) { progressAt = clock(); log?.(line.trim(), "stdout"); }
      return;
    }
    if (/^skipping non-regular file "/.test(line)) leftOut += 1;
    // --stats is at the end; the rest (a link skipped onto exFAT, say) is said in the log.
    output.push(line);
    if (output.length > 200) output.shift();
    log?.(line, "stdout");
  };
  const result = await run(binaries.rsync, args, { timeout, onLine });
  return { result, errors, output, differing, leftOut };
}

/**
 * Copy one drive BoxPilot manages onto another (storage.copy-drive). See the head of this file.
 *
 * The time it has is `budgetMs`, the runner's limit: rsync is stopped before it, with time left to
 * write down where the copy got to. A run that finishes the copy compares it with the source in
 * the time that is left: by size and time (`sizes`, which reads no file's contents), or by a
 * checksum of each file's contents (`contents`, which reads both drives through again).
 *
 * Refused, with nothing written: the same drive twice, the backup drive either way, a drive that is
 * not mounted or does not read, a destination on the same disk as the source, one an app uses, one
 * that holds anything but this drive's own copy, and one with less free space than the source uses.
 * @param {{ from?: unknown, to?: unknown, folder?: unknown, verify?: unknown, retryUnreadable?: unknown, budgetMs?: unknown }} [parameters]
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: typeof defaultFiles, elapsed?: () => number, clock?: () => number, now?: () => Date }} [dependencies]
 */
export async function storageCopyDrive({ from, to, folder: folderParameter = null, verify = "sizes", retryUnreadable = false, budgetMs } = {}, { run = fixedRun, log = null, files = defaultFiles, elapsed = startTimer(), clock = () => Date.now(), now = () => new Date() } = {}) {
  if (typeof budgetMs !== "number" || !Number.isInteger(budgetMs) || budgetMs < budgetBounds.least || budgetMs > budgetBounds.most) throw new Error("The copy needs a time budget between ten minutes and twelve hours");
  if (typeof verify !== "string" || !verifyModes.includes(verify)) throw new Error("The comparison is by sizes or by contents");
  if (typeof retryUnreadable !== "boolean") throw new Error("retryUnreadable is true or false");
  if (folderParameter !== null && (typeof folderParameter !== "string" || !copyFolderPattern.test(folderParameter) || folderParameter.split("/").some((part) => part === "." || part === ".."))) throw new Error("Name the folder with letters, digits, dots, dashes and underscores, up to four levels deep");
  const folder = typeof folderParameter === "string" ? folderParameter : null;
  if (typeof from !== "string" || typeof to !== "string") throw new Error("Name the drive to copy and the drive to copy onto");
  if (from === to) throw new Error("Choose two different drives: a drive cannot be copied onto itself");
  if (from === backupMountName) throw new Error("BoxPilot's backup drive is not copied this way: it holds every app's secrets, and Backups keeps its own copies off this server");
  if (to === backupMountName) throw new Error("Nothing is copied onto BoxPilot's backup drive: its space is for backups");
  const remaining = () => budgetMs - closingReserveMs - elapsed();

  const source = await managedDrive(from, files);
  const target = await managedDrive(to, files);
  if (!(await files.exists(binaries.rsync))) throw new Error("rsync is not installed on this server, so nothing was copied. Install the rsync package under Updates, then try again.");
  const sourceMount = await hostMountAt(run, source.mountpoint);
  if (!sourceMount) throw new Error(`${source.mountpoint} is not mounted, so there is nothing to copy yet. Mount it again under Storage, then try again.`);
  if (!(await files.readable(source.mountpoint))) throw new Error(`${source.mountpoint} is mounted but does not read: its drive may have dropped off. Mount it again under Storage, then try again.`);
  const targetMount = await hostMountAt(run, target.mountpoint);
  // Unmounted, the drive's folder is an empty one on the system disk, and the copy would fill that.
  if (!targetMount) throw new Error(`Nothing is mounted at ${target.mountpoint}, so nothing was copied: it would have filled the system disk. Mount the drive under Storage first.`);
  if (!target.readWrite || targetMount.readOnly) throw new Error(`${target.mountpoint} is mounted read-only, so nothing can be copied onto it`);
  const sourceDisks = await disksUnder(run, sourceMount.source);
  const sameDisk = (await disksUnder(run, targetMount.source)).filter((disk) => sourceDisks.includes(disk));
  if (sameDisk.length) throw new Error(`${source.mountpoint} and ${target.mountpoint} are on the same disk (${listOf(sameDisk)}), so the copy would go when the disk does. Copy onto a drive on another disk.`);
  // Root writes the copy, so nothing else may write beside it: an app writing into the drive could
  // swap a folder for a link while rsync is inside it.
  const apps = await containersBoundTo(run, target.mountpoint, bindsInside);
  if (apps.length) throw new Error(`${listOf(apps)} ${apps.length === 1 ? "uses" : "use"} ${target.mountpoint}, so nothing was copied onto it. Copy onto a drive no app uses.`);

  const destination = folder ? path.posix.join(target.mountpoint, folder) : target.mountpoint;
  const present = !folder || (await folderThere(files, target.mountpoint, folder)) ? await files.entries(destination) : null;
  const record = present ? await readRecord(files, destination) : null;
  if (record && (record.copyOf !== from || record.source !== source.source)) {
    throw new Error(`${destination} holds a copy of ${record.copyOf}${record.copyOf === from ? ` from another drive (${record.source})` : ""}, so nothing was copied over it. Choose another drive or folder.`);
  }
  const others = (present ?? []).filter((name) => !housekeepingNames.has(name)).sort();
  if (!record && others.length) {
    throw new Error(`${destination} already holds ${sample(others, 3)}, so nothing was copied: a copy goes onto an empty drive or into a new folder, so that nothing there is written over. Choose another, or empty it first.`);
  }
  if (!record) {
    const used = await dfBytes(run, "used", source.mountpoint);
    const free = await dfBytes(run, "avail", target.mountpoint);
    if (used !== null && free !== null && free < used) throw new Error(`${target.mountpoint} has ${sizeWords(free)} free and ${source.mountpoint} holds ${sizeWords(used)}, so nothing was copied. Copy onto a larger drive, or free space on it first.`);
    log?.(`Copying ${used === null ? "everything" : sizeWords(used)} from ${source.mountpoint} to ${destination}${free === null ? "" : `, which has ${sizeWords(free)} free`}`, "stdout");
  } else {
    log?.(`${destination} holds this drive's copy from ${record.startedAt ?? "an earlier run"}; continuing it`, "stdout");
  }
  if (folder && !present) await files.makeFolder(target.mountpoint, folder);

  const previous = record ? await readList(files, destination) : [];
  const startedAt = record?.startedAt ?? now().toISOString();
  const keep = async (fields) => files.write(path.posix.join(destination, copyRecordName), `${JSON.stringify({ copyOf: from, source: source.source, startedAt, updatedAt: now().toISOString(), ...fields }, null, 2)}\n`);
  // Written before the first file, so a run cut off at any point is known for this copy's next time.
  await keep({ copied: false, verified: null, differing: null, unreadable: previous.length });

  const options = rsyncOptions({ sourceType: sourceMount.fstype, targetType: targetMount.fstype });
  const leftOut = retryUnreadable ? [] : previous;
  if (leftOut.length) log?.(`Leaving out ${plural(leftOut.length, "file")} that could not be read before; run the copy with "try them again" to read them once more`, "stdout");
  if (remaining() < 60_000) throw new Error("There was no time left for the copy after the checks. Try again with more time");
  const excluded = await exclusionFile(files, leftOut);
  let pass;
  try {
    pass = await rsyncPass(run, [...options, "--no-inc-recursive", "--info=progress2,stats2", ...(excluded ? ["--from0", `--exclude-from=${excluded.file}`] : []), `${source.mountpoint}/`, `${destination}/`], { timeout: remaining(), log, clock });
  } finally {
    await excluded?.remove();
  }
  const { result } = pass;
  const errors = parseRsyncErrors(pass.errors, { sourceRoot: source.mountpoint, destinationRoot: destination });
  const transferred = parseTransferStats(pass.output);
  const stillThere = Boolean(await hostMountAt(run, source.mountpoint)) && (await files.readable(source.mountpoint));
  // 23 is "some files were not transferred", which is what a disk with bad sectors gives; 24 is files
  // that went away during the copy.
  const complete = !result.timedOut && stillThere && !errors.noSpace && (result.ok || result.code === 23 || result.code === 24);

  // What still has not been read: everything found this time, and from before whatever was not tried
  // again or is not on the copy now. A whole pass that tried every file is the whole answer.
  const found = [...errors.unreadable.keys()];
  let unreadable;
  if (complete && (retryUnreadable || previous.length === 0)) unreadable = found;
  else {
    const kept = [];
    for (const name of previous) {
      if (errors.unreadable.has(name)) continue;
      if (!name.endsWith("/") && (await files.exists(path.posix.join(destination, name)))) continue;
      kept.push(name);
    }
    unreadable = [...kept, ...found];
  }
  unreadable = [...new Set(unreadable)].sort();
  await writeList(files, destination, unreadable);
  const listPath = path.posix.join(destination, unreadableListName);
  const copiedWords = transferred.files === null ? "" : `, after ${plural(transferred.files, "file")} (${sizeWords(transferred.bytes ?? 0)}) this run`;

  if (!complete) {
    await keep({ copied: false, verified: null, differing: null, unreadable: unreadable.length });
    const kept = `Everything copied so far is kept, and the next run continues where this one stopped${unreadable.length ? `. ${plural(unreadable.length, "file")} that could not be read so far ${unreadable.length === 1 ? "is" : "are"} listed in ${listPath}` : ""}.`;
    if (!stillThere) throw new Error(`${source.mountpoint} stopped answering during the copy${copiedWords}: its drive may have dropped off. Mount it again under Storage, then run the copy again. ${kept}`);
    if (errors.noSpace) throw new Error(`${target.mountpoint} ran out of room during the copy${copiedWords}. Free space on it, or copy onto a larger drive. ${kept}`);
    if (result.timedOut) throw new Error(`The copy stopped at its time limit${copiedWords}. Run it again to go on. ${kept}`);
    throw new Error(`rsync stopped (exit ${result.code ?? "?"}${copiedWords}): ${tail(result.stderr) || "it gave no reason"}. ${kept}`);
  }
  log?.(`Copied ${source.mountpoint} to ${destination}${copiedWords}${unreadable.length ? `; ${plural(unreadable.length, "file")} could not be read` : ""}`, unreadable.length ? "stderr" : "stdout");

  /** @type {{ mode: string, finished: boolean, differing: { count: number, names: string[] }, couldNotRead: string[] }} */
  const compared = { mode: verify, finished: false, differing: { count: 0, names: [] }, couldNotRead: [] };
  if (remaining() >= 60_000) {
    const leaveOut = await exclusionFile(files, unreadable);
    let check;
    try {
      log?.(verify === "contents" ? `Comparing the contents of every file on ${destination} with ${source.mountpoint}` : `Comparing every file on ${destination} with ${source.mountpoint} by size and time`, "stdout");
      check = await rsyncPass(run, [...options, "--dry-run", "--itemize-changes", ...(verify === "contents" ? ["--checksum"] : []), ...(leaveOut ? ["--from0", `--exclude-from=${leaveOut.file}`] : []), `${source.mountpoint}/`, `${destination}/`], { timeout: remaining(), log, clock, compare: true });
    } finally {
      await leaveOut?.remove();
    }
    compared.finished = !check.result.timedOut && (check.result.ok || check.result.code === 23 || check.result.code === 24);
    compared.differing = check.differing;
    compared.couldNotRead = [...parseRsyncErrors(check.errors, { sourceRoot: source.mountpoint, destinationRoot: destination }).unreadable.keys()];
    const { count, names } = compared.differing;
    if (compared.finished) log?.(count ? `${plural(count, "file")} on the copy differ from ${source.mountpoint}: ${sample(names, sampleSize, count)}` : `Every file that could be read is on ${destination} as it is on ${source.mountpoint}`, count ? "stderr" : "stdout");
    else log?.(`The comparison did not finish: ${check.result.timedOut ? "it ran out of time" : tail(check.result.stderr) || `rsync exit ${check.result.code ?? "?"}`}`, "stderr");
  } else {
    log?.("No time was left to compare the copy; the next run compares it", "stderr");
  }
  await keep({ copied: true, verified: compared.finished ? verify : null, differing: compared.finished ? compared.differing.count : null, unreadable: unreadable.length });

  const warnings = [];
  if (unreadable.length) warnings.push(`${plural(unreadable.length, "file")} could not be read from ${source.mountpoint} and ${unreadable.length === 1 ? "is" : "are"} not on the copy: ${sample(unreadable)}. All are listed in ${listPath}.${retryUnreadable ? "" : " Run the copy again with \"Try them again\" to read them once more."}`);
  // The options for such a drive leave links out, and the comparison uses the same ones: it cannot miss them.
  if (targetMount.fstype && keepsNoOwners(targetMount.fstype) && !keepsNoOwners(sourceMount.fstype)) {
    warnings.push(`${destination} is ${targetMount.fstype}, which keeps no owners, permissions or links${pass.leftOut ? `: ${plural(pass.leftOut, "link or special file")} could not be copied` : ""}. Files are safe there, but an app that needs those may not start from this copy; for one that will take the drive's place, use a drive formatted ext4.`);
  }
  if (errors.notWritten.length) warnings.push(`${plural(errors.notWritten.length, "file")} could not be written to ${destination}: ${sample(errors.notWritten.map((entry) => `${entry.path} (${entry.reason})`), 5)}.`);
  if (compared.finished && compared.differing.count) warnings.push(`${plural(compared.differing.count, "file")} on the copy differ from ${source.mountpoint}, most likely changed while it was copied: ${sample(compared.differing.names, sampleSize, compared.differing.count)}. Run the copy again to bring them over; putting the copy in place does that too, with the apps stopped.`);
  if (compared.couldNotRead.length) warnings.push(`${plural(compared.couldNotRead.length, "file")} could not be read again to compare: ${sample(compared.couldNotRead)}.`);
  if (!compared.finished) warnings.push("The comparison did not finish in the time left. Run the copy again: it skips what is already copied and goes on to compare.");
  return {
    copied: true, from, to, source: source.mountpoint, destination, continued: Boolean(record),
    transferred, unreadable: { count: unreadable.length, names: unreadable.slice(0, 50), list: unreadable.length ? listPath : null },
    notWritten: errors.notWritten.slice(0, 50),
    compared: { mode: compared.mode, finished: compared.finished, differing: compared.differing.count, names: compared.differing.names.slice(0, 50) },
    canSwap: !folder && compared.finished,
    ...(warnings.length ? { warnings } : {}),
  };
}

/** fstab with two managed entries' places swapped: `from`'s entry becomes `keepAs` at its mountpoint, `to`'s becomes `from` at `from`'s. */
export function planDriveSwap(content, { from, to, keepAs }) {
  const lines = String(content ?? "").split("\n");
  const entries = parseManagedFstab(content);
  const move = (name, newName) => {
    const entry = entries.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`${name} is not a BoxPilot-managed mount`);
    const index = entry.markerIndex + 1;
    const tokens = lines[index].split(/(\s+)/);
    const fields = tokens.map((token, position) => (token && !/^\s+$/.test(token) ? position : -1)).filter((position) => position >= 0);
    if (fields.length < 4 || tokens[fields[1]] !== mountpointFor(name)) throw new Error(`The ${name} entry is not a drive mounted at ${mountpointFor(name)}; nothing was changed`);
    tokens[fields[1]] = mountpointFor(newName);
    lines[entry.markerIndex] = `# boxpilot:${newName}`;
    lines[index] = tokens.join("");
  };
  move(from, keepAs);
  move(to, from);
  return lines.join("\n");
}

/** The device a drive's fstab entry finds now, or the one it was last mounted from. */
async function deviceOf(run, entrySource, mounted) {
  return mounted?.source ?? (await deviceFor(run, entrySource)).device;
}

/**
 * Put the copy of a drive in the drive's place (storage.swap-drive): the copy mounts where the drive
 * was, under its name, and the old drive's entry is kept as `keepAs`, mounted at /mnt/<keepAs> or
 * safely removed (`old`).
 *
 * Only a copy storageCopyDrive finished and compared is taken: the record at the copy's top must
 * name this drive and say so. A copy still running onto it is not looked for here: both operations
 * hold the two drives' lanes (helper-lanes.mjs), so one waits for the other. Then, in order:
 * 1. every container with a folder on either drive, or above them (/mnt), is stopped;
 * 2. if the old drive is mounted and reads, it is made read-only, one last pass brings over what
 *    changed since the copy and sets aside what is no longer on the drive (setAsideName), and a
 *    comparison by size and time must find the two the same but for the files that could not be read;
 * 3. both drives are unmounted in the host's namespace (file-sharing clients let go first);
 * 4. fstab is saved beside itself, the two entries swapped in a copy that findmnt --verify checks,
 *    and the copy renamed into place;
 * 5. the copy is mounted at the old mountpoint and must read;
 * 6. the old drive is mounted at its new place, or its disk put to sleep (storageSafelyRemove);
 * 7. the containers are started again, on the copy.
 * A failure before step 6 puts fstab and both mounts back as they were and starts the containers
 * again. An old drive that no longer reads is swapped without the last pass, and the result says so.
 * @param {{ from?: unknown, to?: unknown, keepAs?: unknown, old?: unknown }} [parameters]
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: typeof defaultFiles, sleep?: (ms: number) => Promise<unknown>, processes?: any, now?: () => Date, clock?: () => number, park?: typeof storageSafelyRemove, parkOptions?: Record<string, unknown> }} [dependencies]
 */
export async function storageSwapDrive({ from, to, keepAs, old = "removed" } = {}, { run = fixedRun, log = null, files = defaultFiles, sleep = pause, processes = undefined, now = () => new Date(), clock = () => Date.now(), park = storageSafelyRemove, parkOptions = {} } = {}) {
  if (typeof from !== "string" || typeof to !== "string" || typeof keepAs !== "string") throw new Error("Name the drive, its copy, and the new name for the old drive");
  if (typeof old !== "string" || !oldDriveStates.includes(old)) throw new Error("The old drive is either mounted under its new name or safely removed");
  if (from === to) throw new Error("Choose two different drives");
  if ([from, to, keepAs].includes(backupMountName)) throw new Error("BoxPilot's backup drive is not swapped this way");
  if (!mountNamePattern.test(keepAs) || keepAs.startsWith("share-") || keepAs === "swap") throw new Error("The old drive's new name must be lower-case letters, digits and dashes (max 32)");
  assertNotReservedMountName(keepAs);
  if (keepAs === from || keepAs === to) throw new Error(`${keepAs} is already one of the two drives; choose another name for the old drive`);
  const content = await files.readFile(fstabPath, "utf8");
  const source = await managedDrive(from, files);
  const target = await managedDrive(to, files);
  if (parseManagedFstab(content).some((entry) => entry.name === keepAs)) throw new Error(`BoxPilot already has an entry named ${keepAs}; choose another name for the old drive`);
  const keepAt = mountpointFor(keepAs);
  if (await hostMountAt(run, keepAt)) throw new Error(`Something is mounted at ${keepAt}; choose another name for the old drive`);
  if (((await files.entries(keepAt)) ?? []).length) throw new Error(`${keepAt} is a folder with files in it; choose another name for the old drive`);

  const targetMount = await hostMountAt(run, target.mountpoint);
  if (!targetMount) throw new Error(`${target.mountpoint} is not mounted, so there is nothing to swap in yet. Mount it again under Storage first.`);
  const record = await readRecord(files, target.mountpoint);
  if (!record || record.copyOf !== from || record.source !== source.source) throw new Error(`${target.mountpoint} does not hold a copy of ${source.mountpoint} made by BoxPilot, so nothing was changed. Copy the drive onto it first.`);
  if (!record.copied) throw new Error(`The copy onto ${target.mountpoint} has not finished, so nothing was changed. Run the copy again until it finishes.`);
  if (!record.verified) throw new Error(`The copy onto ${target.mountpoint} has not been compared with ${source.mountpoint} yet, so nothing was changed. Run the copy again: once everything is copied it goes straight to the comparison.`);
  const insideCopy = await containersBoundTo(run, target.mountpoint, bindsInside);
  if (insideCopy.length) throw new Error(`${listOf(insideCopy)} ${insideCopy.length === 1 ? "uses" : "use"} ${target.mountpoint}, and would lose it, so nothing was changed. Take the folder out of ${insideCopy.length === 1 ? "it" : "them"} first.`);

  const sourceMount = await hostMountAt(run, source.mountpoint);
  const sourceReads = sourceMount ? await files.readable(source.mountpoint) : false;
  // Without a last pass the copy goes in as it stands: not one an interrupted pass had emptied.
  const asideAlready = await files.exists(path.posix.join(target.mountpoint, setAsideName));
  if (!sourceReads && asideAlready && ((await files.entries(target.mountpoint)) ?? []).every((name) => ownNames.has(name))) {
    throw new Error(`${target.mountpoint} holds nothing but what an earlier last pass set aside, in ${target.mountpoint}/${setAsideName}, so nothing was changed. Move the files in it back to the top of the drive, or connect the old drive and copy it again.`);
  }
  const oldDevice = await deviceOf(run, source.source, sourceMount);
  const newDevice = await deviceOf(run, target.source, targetMount);
  const warnings = [];

  // 1. The apps.
  const bound = [...new Set([...await containersBoundTo(run, source.mountpoint), ...await containersBoundTo(run, target.mountpoint)])];
  for (const container of bound) {
    log?.(`$ docker stop ${container}`, "stdout");
    const stopped = await run(binaries.docker, ["stop", container], { timeout: 120_000 });
    if (!stopped.ok) log?.(`could not stop ${container}: ${tail(stopped.stderr) || `exit ${stopped.code ?? "?"}`}`, "stderr");
  }
  const started = []; const restartFailed = [];
  const startApps = async () => {
    for (const container of bound) {
      log?.(`$ docker start ${container}`, "stdout");
      const result = await run(binaries.docker, ["start", container], { timeout: 120_000 });
      if (result.ok) started.push(container); else { restartFailed.push(container); log?.(`could not start ${container}: ${tail(result.stderr)}`, "stderr"); }
    }
  };
  const notStarted = () => (restartFailed.length ? ` ${listOf(restartFailed)} did not start again: start ${restartFailed.length === 1 ? "it" : "them"} under Apps.` : "");
  if (bound.length) {
    // No answer counts as still running: the apps are started again below, not left stopped by a throw.
    let silent = false;
    const onEither = async () => {
      try {
        const names = [...await containersBoundTo(run, source.mountpoint), ...await containersBoundTo(run, target.mountpoint)];
        silent = false;
        return names;
      } catch { silent = true; return bound; }
    };
    let stillRunning = await onEither();
    for (let tries = 0; stillRunning.length && tries < 20; tries += 1) {
      await sleep(500);
      stillRunning = await onEither();
    }
    if (stillRunning.length) {
      await startApps();
      throw new Error(`${silent ? `Docker did not say whether ${listOf(bound)} stopped` : `${listOf([...new Set(stillRunning)])} did not stop`}, so the drives were left as they were.${notStarted()} An app stuck on the drive may need its container stopped by hand, or a restart.`);
    }
  }

  // From here a failure puts back whatever was changed, in reverse.
  let readOnly = false;
  const unmounted = { source: false, target: false };
  let fstabChanged = false;
  const putBack = async (why) => {
    const reason = String(why).replace(/\.+$/, "");
    if (fstabChanged) {
      await files.writeFile(candidatePath, content, { mode: 0o644 });
      await files.rename(candidatePath, fstabPath);
      const reloaded = await run(binaries.systemctl, ["daemon-reload"], { timeout: 60_000 });
      if (!reloaded.ok) log?.(`systemctl daemon-reload failed after putting fstab back: ${tail(reloaded.stderr)}`, "stderr");
    }
    const notBack = [];
    for (const [off, drive, device] of [[unmounted.source, source, oldDevice], [unmounted.target, target, newDevice]]) {
      if (!off) continue;
      log?.(`$ mount ${drive.mountpoint}`, "stdout");
      await run(binaries.mount, [...hostNamespace, drive.mountpoint], { timeout: 120_000 });
      const back = await mountedFrom(run, drive.mountpoint, [device]);
      if (!back.ok) notBack.push(`${drive.mountpoint} (${back.reason})`);
    }
    if (readOnly && !unmounted.source) {
      const writable = await run(binaries.mount, [...hostNamespace, "-o", "remount,rw", source.mountpoint], { timeout: 60_000 });
      if (!writable.ok) notBack.push(`${source.mountpoint} is still read-only (${tail(writable.stderr)})`);
    }
    // A drive that dropped off was unmounted by systemd, not here: an app started now would write to
    // the empty folder left in its place, on the system disk.
    if (sourceMount && !unmounted.source && !(await hostMountAt(run, source.mountpoint))) notBack.push(`${source.mountpoint} (its drive dropped off)`);
    if (notBack.length) {
      return new Error(`${reason}. Nothing was swapped and fstab is as it was, but not everything is mounted as it was: ${listOf(notBack)}${bound.length ? `, so ${listOf(bound)} ${bound.length === 1 ? "was" : "were"} left stopped` : ""}. Mount the drives again under Storage${bound.length ? ", then start the apps" : ""}.`);
    }
    await startApps();
    return new Error(`${reason}. Nothing was swapped: both drives are mounted where they were${started.length ? ` and ${listOf(started)} started again` : ""}.${notStarted()}`);
  };

  // 2. The last pass, with the old drive read-only so nothing changes on it after.
  let lastPass = null;
  if (sourceMount && sourceReads) {
    const madeReadOnly = await run(binaries.mount, [...hostNamespace, "-o", "remount,ro", source.mountpoint], { timeout: 60_000 });
    readOnly = madeReadOnly.ok;
    if (!readOnly) log?.(`${source.mountpoint} could not be made read-only (${tail(madeReadOnly.stderr) || "no reason given"}); going on with it writable`, "stderr");
    const options = rsyncOptions({ sourceType: sourceMount.fstype, targetType: targetMount.fstype, keepsAside: true });
    const listed = await readList(files, target.mountpoint);
    const unreadable = new Set(listed);
    const both = [`${source.mountpoint}/`, `${target.mountpoint}/`];
    /** One pass with every file known unreadable left out, which also keeps what the copy has of it. */
    const passWithout = async (args, passOptions) => {
      const leftOut = await exclusionFile(files, [...unreadable].sort());
      try {
        const pass = await rsyncPass(run, [...options, ...args, ...(leftOut ? ["--from0", `--exclude-from=${leftOut.file}`] : []), ...both], { log, clock, ...passOptions });
        const errors = parseRsyncErrors(pass.errors, { sourceRoot: source.mountpoint, destinationRoot: target.mountpoint });
        return { ...pass, errors, more: [...errors.unreadable.keys()].filter((name) => !unreadable.has(name)) };
      } finally {
        await leftOut?.remove();
      }
    };
    const finished = (result) => !result.timedOut && (result.ok || result.code === 23 || result.code === 24);
    /**
     * A drive that drops off is unmounted by systemd, and the folder left there is empty and reads
     * well: a pass from it would set aside every file the copy has, and the comparison would match.
     * So the drive itself must be mounted there, right before each pass and after it.
     */
    const checkStillThere = async (errors = null) => {
      const there = await hostMountAt(run, source.mountpoint);
      if (errors?.sourceGone || there?.source !== sourceMount.source || there?.majMin !== sourceMount.majMin || !(await files.readable(source.mountpoint))) throw await putBack(`${source.mountpoint} stopped answering during the last pass: its drive may have dropped off`);
    };
    log?.(`Bringing over what changed on ${source.mountpoint} since the copy`, "stdout");
    let transferred = null;
    const passesFrom = clock();
    // What is no longer on the drive goes off the copy too, or the copy is not the drive: an app's
    // database closed cleanly has no write-ahead log, and the one from the first copy, left beside it,
    // is replayed over it at the next open. Set aside, not deleted: on a failing drive a file can be
    // missing because it was lost. rsync leaves all of them where they are once a read has failed, so
    // a pass that met new unreadable files is made again without those.
    for (let tries = 0; tries < lastPassTries; tries += 1) {
      await checkStillThere();
      const timeout = Math.max(60_000, Math.min(lastPassMs, lastPassesMs - (clock() - passesFrom)));
      const pass = await passWithout(["--delete", "--backup", `--backup-dir=${setAsideName}`, "--info=progress2,stats2"], { timeout });
      await checkStillThere(pass.errors);
      if (!finished(pass.result) || pass.errors.noSpace) {
        throw await putBack(`The last pass stopped (${pass.result.timedOut ? "it ran out of time" : pass.errors.noSpace ? `${target.mountpoint} ran out of room` : tail(pass.result.stderr) || `rsync exit ${pass.result.code ?? "?"}`})`);
      }
      const stats = parseTransferStats(pass.output);
      transferred = { files: transferred ? (transferred.files ?? 0) + (stats.files ?? 0) : stats.files, bytes: transferred ? (transferred.bytes ?? 0) + (stats.bytes ?? 0) : stats.bytes };
      for (const name of pass.more) unreadable.add(name);
      if (!pass.more.length) break;
    }
    await checkStillThere();
    const check = await passWithout(["--delete", "--dry-run", "--itemize-changes"], { timeout: compareMs, compare: true });
    await checkStillThere(check.errors);
    if (!finished(check.result)) throw await putBack(`The comparison after the last pass did not finish (${check.result.timedOut ? "it ran out of time" : tail(check.result.stderr) || `rsync exit ${check.result.code ?? "?"}`})`);
    if (check.more.length) throw await putBack(`${plural(check.more.length, "more file")} stopped reading while ${source.mountpoint} was compared with the copy, so it is not known whether the two match: ${sample(check.more)}. Try again; once the old drive no longer reads at all, the copy goes in without this pass`);
    const { count: differingCount, names: differing } = check.differing;
    if (differingCount) throw await putBack(`${differingCount === 1 ? "1 file still differs" : `${differingCount} files still differ`} between ${source.mountpoint} and the copy after the last pass: ${sample(differing, sampleSize, differingCount)}`);
    log?.(`The copy matches ${source.mountpoint}${unreadable.size ? `, but for the files that could not be read (${target.mountpoint}/${unreadableListName})` : ""}`, "stdout");
    const newly = [...unreadable].filter((name) => !listed.includes(name));
    lastPass = { ...transferred, unreadable: newly };
    if (newly.length) {
      await writeList(files, target.mountpoint, [...unreadable].sort());
      warnings.push(`${plural(newly.length, "more file")} could not be read in the last pass: ${sample(newly)}. All are listed in ${target.mountpoint}/${unreadableListName}.`);
    }
    if (await files.exists(path.posix.join(target.mountpoint, setAsideName))) warnings.push(`Files that were changed or deleted on the old drive since the copy are kept as the copy had them, in ${source.mountpoint}/${setAsideName}. Delete that folder once your apps are as you left them.`);
  } else {
    const why = sourceMount ? `${source.mountpoint} does not read` : `${source.mountpoint} is not mounted`;
    log?.(`${why}, so the copy goes in as it is, without a last pass`, "stderr");
    warnings.push(`${why}, so the copy went in as it was when it was last compared (${record.updatedAt ?? "date unknown"}), without a last pass. Anything written to the old drive after that is only on the old drive, and a file deleted from it while it was being copied may still be on the copy.${record.differing ? ` That comparison found ${plural(record.differing, "file")} on the copy that differed from the drive.` : ""}`);
    if (asideAlready) warnings.push(`An earlier last pass set files aside, in ${source.mountpoint}/${setAsideName}: look there for anything that is missing.`);
  }

  // 3. Both drives off the host.
  if (sourceMount) {
    const off = await unmountFromHost(source.mountpoint, { run, log, files, sleep });
    // A copy started by hand, a shell in the folder: said by name, and everything put back.
    if (!off.ok && sourceReads) {
      const holding = sourceMount.majMin ? await processesUsing(sourceMount.majMin, processes) : [];
      throw await putBack(`${source.mountpoint} is still in use${holding.length ? ` by ${listOf(holding.map((holder) => `${holder.command} (${holder.pid})`))}` : ""}: ${tail(off.result?.stderr) || "target is busy"}`);
    }
    if (!off.ok) {
      // A drive that no longer reads and will not let go is detached lazily: nothing can write to it anyway.
      const lazy = await run(binaries.umount, [...hostNamespace, "-l", source.mountpoint], { timeout: 60_000 });
      if (!lazy.ok) throw await putBack(`${source.mountpoint} will not let go: ${tail(lazy.stderr)}`);
    }
    unmounted.source = true;
  }
  const targetOff = await unmountFromHost(target.mountpoint, { run, log, files, sleep });
  if (!targetOff.ok) {
    const holding = targetMount.majMin ? await processesUsing(targetMount.majMin, processes) : [];
    throw await putBack(`${target.mountpoint} is still in use${holding.length ? ` by ${listOf(holding.map((holder) => `${holder.command} (${holder.pid})`))}` : ""}: ${tail(targetOff.result?.stderr) || "target is busy"}`);
  }
  unmounted.target = true;

  // 4. fstab.
  const swapped = planDriveSwap(content, { from, to, keepAs });
  const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const backup = `${fstabPath}.boxpilot-${stamp}`;
  await files.writeFile(backup, content, { mode: 0o644, flag: "wx" });
  log?.(`Saved the current fstab as ${backup}`, "stdout");
  await files.writeFile(candidatePath, swapped, { mode: 0o644 });
  const current = await verifyFstab(run, fstabPath);
  const proposed = await verifyFstab(run, candidatePath);
  if (!verificationAllows(current, proposed)) {
    await files.unlink(candidatePath).catch(() => {});
    throw await putBack(`findmnt --verify rejected the swapped fstab: ${proposed.text || "no details"}`);
  }
  await files.rename(candidatePath, fstabPath);
  fstabChanged = true;
  log?.(`fstab: ${to} now mounts at ${source.mountpoint}, and the old drive's entry is ${keepAs} at ${keepAt}`, "stdout");
  const reload = await run(binaries.systemctl, ["daemon-reload"], { timeout: 60_000 });
  if (!reload.ok) throw await putBack(`systemctl daemon-reload failed: ${tail(reload.stderr)}`);

  // 5. The copy, in the old drive's place.
  log?.(`$ mount ${source.mountpoint}`, "stdout");
  const mounted = await run(binaries.mount, [...hostNamespace, source.mountpoint], { timeout: 120_000 });
  const inPlace = await mountedFrom(run, source.mountpoint, [newDevice]);
  if (!inPlace.ok) {
    if (inPlace.mount) await run(binaries.umount, [...hostNamespace, source.mountpoint], { timeout: 60_000 });
    throw await putBack(`The copy did not mount at ${source.mountpoint}: ${mounted.ok ? inPlace.reason : tail(mounted.stderr) || inPlace.reason}`);
  }
  if (!(await files.readable(source.mountpoint))) {
    await run(binaries.umount, [...hostNamespace, source.mountpoint], { timeout: 60_000 });
    throw await putBack(`The copy mounted at ${source.mountpoint} from ${inPlace.mount.source} but does not read`);
  }
  log?.(`${source.mountpoint} is mounted from ${inPlace.mount.source}, the copy, and reads`, "stdout");

  // 6. The old drive.
  await files.mountpoint(keepAt);
  let oldState = "unmounted";
  if (old === "mounted") {
    log?.(`$ mount ${keepAt}`, "stdout");
    const again = await run(binaries.mount, [...hostNamespace, keepAt], { timeout: 120_000 });
    const there = await mountedFrom(run, keepAt, [oldDevice]);
    if (there.ok) { oldState = "mounted"; log?.(`The old drive is mounted at ${keepAt}`, "stdout"); }
    else warnings.push(`The old drive did not mount at ${keepAt} (${again.ok ? there.reason : tail(again.stderr) || there.reason}). Its entry is kept as ${keepAs}: mount it again under Storage when it is connected.`);
  } else if (oldDevice) {
    try {
      const parked = await park({ name: keepAs }, { run, log, files, sleep, processes, ...parkOptions });
      oldState = parked.safeToUnplug ? "asleep" : "unmounted";
      if (!parked.safeToUnplug) warnings.push(`The old drive is unmounted, but its disk may still spin: wait until it is quiet before switching it off or unplugging it. Its entry is kept as ${keepAs}.`);
    } catch (error) {
      warnings.push(`The old drive is unmounted, but its disk could not be put to sleep (${error.message}). Its entry is kept as ${keepAs}; Safely remove it under Storage before unplugging it.`);
    }
  } else {
    log?.(`The old drive is not connected; its entry is kept as ${keepAs}`, "stdout");
  }

  // 7. The apps, on the copy.
  await startApps();
  if (restartFailed.length) warnings.push(`${listOf(restartFailed)} did not start again: start ${restartFailed.length === 1 ? "it" : "them"} under Apps.`);
  if (record.unreadable) warnings.push(`${plural(record.unreadable, "file")} that could not be read from the old drive ${record.unreadable === 1 ? "is" : "are"} not on the copy; ${record.unreadable === 1 ? "it is" : "they are"} listed in ${source.mountpoint}/${unreadableListName}.`);
  log?.(`${to} is now ${from} at ${source.mountpoint}; the old drive is ${keepAs}${oldState === "mounted" ? ` at ${keepAt}` : oldState === "asleep" ? ", asleep and safe to unplug" : ", unmounted"}`, "stdout");
  return {
    swapped: true, name: from, mountpoint: source.mountpoint, source: inPlace.mount.source, copyWas: to,
    old: { name: keepAs, mountpoint: keepAt, state: oldState },
    lastPass, restarted: started, restartFailed, fstabBackup: backup, swappedAt: now().toISOString(),
    ...(warnings.length ? { warnings } : {}),
  };
}
