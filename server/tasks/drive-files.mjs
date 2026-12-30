import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, rename, rmdir, unlink } from "node:fs/promises";
import { fixedRun } from "../exec.mjs";
import { humanBytes } from "../housekeeping.mjs";
import {
  driveNamePattern, eachOf, emptyingName, enter, goneCodes, holdsBackups, itemFolder, itemsPerRequest, keptPlaces, kindOf, lists, measure, mountedDrive, nameProblem, namesIn,
  openDrive, partsOf, readTrashItem, recordName, refusal, reservedReason, roomOn, stillMounted, trashIdPattern, trashItemsPerRequest, trashName, walkTo,
} from "../drive-files.mjs";
import { diskUsage } from "../tree-scan.mjs";

/**
 * Deleting files from a drive (ADR-027), as root: the helper's sandbox cannot write to a drive, so
 * each of these is a task. Deleting renames an item into the drive's own trash folder; restoring
 * renames it back; only emptying the trash removes anything. All three work in folders held open on
 * the drive itself (server/drive-files.mjs), so nothing they do can land anywhere else.
 *
 * In the trash, `.boxpilot-trash/<id>/` holds one item: `files/<its name>`, and `record.json` with
 * where it was.
 */

const seconds = (value) => value * 1000;
const words = (names) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const itemsWord = (count) => `${count} ${count === 1 ? "item" : "items"}`;
/** Milliseconds, for elapsed time. */
const elapsedClock = () => Date.now();

/** Why an item stayed, in words: what the filesystem answered, for the errors a person can act on. */
function failureWords(error) {
  if (error.code === "EXDEV") return "it is on another filesystem than the drive's own folders (a separate volume or snapshot), so it cannot be moved";
  if (error.code === "EROFS") return "the drive is read-only";
  if (error.code === "EACCES" || error.code === "EPERM") return "the drive refused it: the item is protected, or this server's account on the NAS may not change it";
  if (error.code === "ENOENT") return "it is no longer there";
  if (error.code === "ENOTEMPTY") return "something was added to it meanwhile, or the drive lists a name in it that it cannot open";
  if (error.code === "EBUSY" || error.code === "ETXTBSY") return "something is using it";
  if (error.code === "ENOSPC" || error.code === "EDQUOT") return "the drive is completely full, and moving an item to the trash needs a little room. Empty the trash first; on the backup drive, deleting old backups on the Backups page makes room too";
  return error.syscall ? `the drive answered ${error.code}` : error.message;
}

/** The drive, checked for what every task here needs, and its top folder held open. */
async function openForChange(drive, { run, files, isEntry, prove }) {
  if (typeof drive !== "string" || !driveNamePattern.test(drive)) throw new Error("Name the drive as Storage lists it");
  const found = await mountedDrive(drive, { run, ...(files ? { files } : {}), ...(isEntry ? { isEntry } : {}) });
  if (found.readOnly) throw new Error(`${found.mountpoint} is mounted read-only, so nothing on it can be changed`);
  return { found, top: await openDrive(found, { prove }) };
}

const notMounted = (found, done) => new Error(`${found.mountpoint} is no longer mounted, so this stopped. ${done}`);

function idsFrom(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > trashItemsPerRequest || !ids.every((id) => typeof id === "string" && trashIdPattern.test(id))) throw new Error("Choose the items in the trash");
  return [...new Set(ids)];
}

/** The trash folder, held open. Made when it is missing; one that is a link or a file is refused. */
async function openTrash(top) {
  try {
    await mkdir(top.at(trashName), { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
    return await enter(top, trashName);
  } catch (error) { throw new Error(`Nothing was deleted. The drive's trash folder could not be opened: ${failureWords(error)}`); }
}

/** Write a new file in a held folder and see it onto the drive. Fails when the name is taken. */
async function writeNew(folder, name, text) {
  const handle = await open(folder.at(name), "wx", 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
}

/** Take away an item's folder in the trash once the item is out of it. One that still holds something keeps its record. */
async function dropFolder(trash, id) {
  const held = await enter(trash, id).catch(() => null);
  if (!held) return;
  try {
    if (await rmdir(held.at(itemFolder)).then(() => true, (error) => error.code === "ENOENT")) for (const name of [recordName, emptyingName]) await unlink(held.at(name)).catch(() => {});
  } finally { await held.close(); }
  await rmdir(trash.at(id)).catch(() => {});
}

/**
 * Move items from one folder on a drive to its trash.
 *
 * Everything is checked before anything moves: one item that may not be deleted refuses the whole
 * request, so what the owner approved is what happens or nothing does. The move is a rename on the
 * same filesystem: the files are not copied, and a link is moved as the link it is.
 *
 * @param {{ drive?: string, folder?: string, names?: string[], uses?: Array<{ kind: string, by: string, path: string }> }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, now?: () => Date, clock?: () => number, measureMs?: number, files?: any, isEntry?: any, prove?: any }} [dependencies]
 */
export async function driveFilesTrash({ drive, folder = "", names = [], uses } = {}, { run = fixedRun, log = null, now = () => new Date(), clock = elapsedClock, measureMs = seconds(60), files, isEntry, prove } = {}) {
  const parts = partsOf(folder);
  if (!Array.isArray(names) || names.length === 0 || names.length > itemsPerRequest || new Set(names).size !== names.length) throw new Error(`Choose 1 to ${itemsPerRequest} items`);
  for (const name of names) { const problem = nameProblem(name); if (problem) throw new Error(`Nothing was deleted: ${problem}`); }
  if (!Array.isArray(uses)) throw new Error("Which folders the apps use is not known, so nothing was deleted");
  const { found, top } = await openForChange(drive, { run, files, isEntry, prove });
  let parent = null; let trash = null;
  try {
    const places = await keptPlaces(found, uses, files ? { files } : {});
    parent = await walkTo(top, parts);
    const items = [];
    for (const name of names) {
      const where = [...parts, name];
      const refused = refusal(where, places);
      if (refused) throw new Error(`Nothing was deleted. ${where.join("/")} stays: ${refused.words}`);
      if (!(await lists(parent, name))) throw new Error(`Nothing was deleted. ${where.join("/")} is no longer there. Open the folder again and choose from what it holds now`);
      const kind = kindOf(await lstat(parent.at(name)));
      if (kind === "folder" && await holdsBackups(parent, name)) throw new Error(`Nothing was deleted. ${where.join("/")} holds BoxPilot's backups. Delete old ones on the Backups page`);
      items.push({ name, kind, from: where.join("/") });
    }

    trash = await openTrash(top);
    const deadline = clock() + measureMs;
    const moved = []; const failed = [];
    for (const [index, item] of items.entries()) {
      if (!(await stillMounted(found, run))) throw notMounted(found, moved.length ? `${itemsWord(moved.length)} had been moved to the trash: ${words(moved.map((entry) => entry.name))}.` : "Nothing was deleted.");
      // Each its share of the time, so one large folder does not leave the others without a size.
      const share = Math.max(seconds(2), (deadline - clock()) / (items.length - index));
      const size = await measure(parent, item.name, { deadline: Math.min(deadline, clock() + share), clock }).catch((error) => { if (goneCodes.has(error.code)) throw error; return { bytes: 0, files: 0, finished: false }; });
      const at = now();
      const id = `${at.toISOString().replace(/[-:]|\.\d+/g, "")}-${randomBytes(4).toString("hex")}`;
      let held = null; let inside = null;
      try {
        await mkdir(trash.at(id), { mode: 0o700 });
        held = await enter(trash, id);
        await mkdir(held.at(itemFolder), { mode: 0o700 });
        inside = await enter(held, itemFolder);
        await writeNew(held, recordName, `${JSON.stringify({ from: item.from, kind: item.kind, deletedAt: at.toISOString(), ...size }, null, 2)}\n`);
        await rename(parent.at(item.name), inside.at(item.name));
        moved.push({ id, name: item.name, from: item.from, kind: item.kind, ...size });
        log?.(`Moved ${item.from} to the trash (${size.finished ? "" : "at least "}${humanBytes(size.bytes)})`, "stdout");
      } catch (error) {
        await inside?.close(); await held?.close(); inside = null; held = null;
        await dropFolder(trash, id);
        if (goneCodes.has(error.code)) throw notMounted(found, moved.length ? `${itemsWord(moved.length)} had been moved to the trash: ${words(moved.map((entry) => entry.name))}.` : "Nothing was deleted.");
        failed.push({ name: item.name, reason: failureWords(error) });
        log?.(`${item.from} stays: ${failureWords(error)}`, "stderr");
      } finally { await inside?.close(); await held?.close(); }
    }
    if (moved.length === 0) throw new Error(`Nothing was deleted. ${failed.map((entry) => `${entry.name}: ${entry.reason}`).join("; ")}`);
    return {
      drive, folder: parts.join("/"), moved, failed,
      bytes: moved.reduce((sum, item) => sum + item.bytes, 0), finished: moved.every((item) => item.finished),
      ...(failed.length ? { warnings: failed.map((entry) => `${entry.name} was not deleted: ${entry.reason}.`) } : {}),
    };
  } finally { await trash?.close(); if (parent && parent !== top) await parent.close(); await top.close(); }
}

/**
 * The folder an item goes back into, opened level by level. A folder that is gone is made again,
 * owned as the one above it is, so an app or a person who could write there still can. One that is
 * in the trash itself is not: made again, it would be in the way of putting that one back.
 */
async function openOrMake(top, parts, inTrash) {
  let folder = top;
  try {
    for (const [index, part] of parts.entries()) {
      let next;
      try { next = await walkTo(folder, [part]); } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const missing = parts.slice(0, index + 1).join("/");
        if ((await inTrash()).has(missing)) throw new Error(`the folder it was in, ${missing}, is in the trash too. Put that back first`);
        const above = await lstat(`${folder.path}/.`);
        await mkdir(folder.at(part), { mode: above.mode & 0o777 });
        next = await enter(folder, part);
        // The mode again, past the umask; the owner where the filesystem keeps one.
        const handle = await open(`${next.path}/.`, "r");
        try { await handle.chmod(above.mode & 0o777).catch(() => {}); await handle.chown(above.uid, above.gid).catch(() => {}); } finally { await handle.close(); }
      }
      if (folder !== top) await folder.close();
      folder = next;
    }
    return folder;
  } catch (error) { if (folder !== top) await folder.close(); throw error; }
}

/**
 * Put items from the trash back where they were. An item whose place is taken stays in the trash:
 * nothing on the drive is replaced.
 *
 * @param {{ drive?: string, ids?: string[] }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: any, isEntry?: any, prove?: any }} [dependencies]
 */
export async function driveFilesRestore({ drive, ids = [] } = {}, { run = fixedRun, log = null, files, isEntry, prove } = {}) {
  const wanted = idsFrom(ids);
  const { found, top } = await openForChange(drive, { run, files, isEntry, prove });
  let trash = null;
  try {
    trash = await enter(top, trashName).catch((error) => { if (error.code === "ENOENT") throw new Error("The trash on this drive is empty"); throw error; });
    const restored = []; const failed = [];
    const soFar = () => (restored.length ? `${itemsWord(restored.length)} had been put back: ${words(restored.map((entry) => entry.from))}.` : "Nothing was put back.");
    // A folder goes back before what was deleted from it earlier.
    const chosen = [];
    for (const id of wanted) chosen.push({ id, item: await readTrashItem(trash, id) });
    chosen.sort((left, right) => (left.item?.from?.split("/").length ?? 0) - (right.item?.from?.split("/").length ?? 0));
    const inTrash = async () => {
      const from = new Set();
      for (const raw of (await namesIn(trash)).names) { const id = raw.toString("utf8"); const item = trashIdPattern.test(id) ? await readTrashItem(trash, id) : null; if (item?.from && !item.partly) from.add(item.from); }
      return from;
    };
    for (const { id, item } of chosen) {
      if (!(await stillMounted(found, run))) throw notMounted(found, soFar());
      const stays = (reason) => { failed.push({ id, name: item?.name ?? id, reason }); log?.(`${item?.name ?? id} stays in the trash: ${reason}`, "stderr"); };
      if (!item) { stays("it is no longer in the trash"); continue; }
      if (item.partly) { stays("part of it is already deleted for good"); continue; }
      if (!item.from) { stays("its record does not say where it was"); continue; }
      const parts = partsOf(item.from);
      if (reservedReason(parts)) { stays("its record names a folder BoxPilot keeps for itself"); continue; }
      let held = null; let inside = null; let target = null; let placeholder = false;
      try {
        held = await enter(trash, id);
        inside = await enter(held, itemFolder);
        target = await openOrMake(top, parts.slice(0, -1), inTrash);
        const kind = kindOf(await lstat(inside.at(item.name)));
        const taken = () => Object.assign(new Error("there is an item with that name in its old place now"), { code: "EEXIST" });
        if (kind === "folder") {
          // A rename puts a folder only onto an empty one, so a full one is never replaced.
          if (await lstat(target.at(item.name)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; })) throw taken();
        } else {
          // A rename replaces a file without a word. An empty file made first, which fails when the
          // name is taken, is the only thing this one can replace.
          await open(target.at(item.name), "wx", 0o600).then((handle) => handle.close(), (error) => { throw error.code === "EEXIST" ? taken() : error; });
          placeholder = true;
        }
        await rename(inside.at(item.name), target.at(item.name));
        placeholder = false;
        restored.push({ id, name: item.name, from: item.from });
        log?.(`Put ${item.from} back`, "stdout");
      } catch (error) {
        if (placeholder) await unlink(target.at(item.name)).catch(() => {});
        if (goneCodes.has(error.code)) throw notMounted(found, soFar());
        stays(error.code === "EEXIST" ? "there is an item with that name in its old place now" : failureWords(error));
      } finally { if (target && target !== top) await target.close(); await inside?.close(); await held?.close(); }
      if (restored.at(-1)?.id === id) await dropFolder(trash, id);
    }
    await trash.close(); trash = null;
    await rmdir(top.at(trashName)).catch(() => {});
    if (restored.length === 0) throw new Error(`Nothing was put back. ${failed.map((entry) => `${entry.name}: ${entry.reason}`).join("; ")}`);
    return { drive, restored, failed, ...(failed.length ? { warnings: failed.map((entry) => `${entry.name} stays in the trash: ${entry.reason}.`) } : {}) };
  } finally { await trash?.close(); await top.close(); }
}

/** Raised to end the whole emptying: the time is up, or the drive is gone. */
class Stopped extends Error {}

/**
 * Delete one item in a held folder with everything in it. Every folder is entered without following
 * a link and only on the drive's own mount; every file is removed through the folder it is in. What
 * cannot be removed is counted and left, and the rest goes on.
 */
async function removeItem(folder, name, job, known = null) {
  await job.pause();
  /** Whether it is gone after all; what stays is counted, with a few of the reasons. */
  const left = (error) => {
    if (goneCodes.has(error.code)) throw new Stopped("gone");
    if (error.code === "ENOENT") return true;
    job.left += 1;
    if (job.reasons.length < 5) job.reasons.push(`${folder.literal}/${name}: ${failureWords(error)}.`);
    return false;
  };
  let info;
  try { info = known ?? await lstat(folder.at(name)); } catch (error) { return left(error); }
  if (!info.isDirectory()) {
    try { await unlink(folder.at(name)); } catch (error) { return left(error); }
    job.files += 1;
    if (info.isFile() && info.nlink === 1) job.bytes += diskUsage(info);
    return true;
  }
  let inside;
  try { inside = await enter(folder, name); } catch (error) { return left(error); }
  const leftBefore = job.left;
  // What could not be deleted, so the next look at the folder passes it over.
  const kept = new Set();
  try {
    // Read a part, delete it, read again: a folder whose names change while it is read can skip some.
    let last = new Set();
    for (;;) {
      const found = (await namesIn(inside, 1_000 + kept.size)).names.filter((entry) => !kept.has(entry.toString("latin1")));
      // A drive can list a name it cannot find, or has just deleted: one look at each is enough.
      for (const entry of found) if (last.has(entry.toString("latin1"))) kept.add(entry.toString("latin1"));
      const fresh = found.filter((entry) => !kept.has(entry.toString("latin1")));
      if (fresh.length === 0) break;
      const below = [];
      const handle = async (entry, about) => { if (!(await removeItem(inside, entry, job, about))) kept.add(entry.toString("latin1")); };
      await eachOf(fresh, async (entry) => {
        const about = await lstat(inside.at(entry)).catch((error) => { left(error); return null; });
        if (about?.isDirectory()) below.push(entry); else if (about) await handle(entry, about);
      });
      // One folder at a time, so the number held open is how deep they go, not how many there are.
      for (const entry of below) await handle(entry);
      last = new Set(fresh.map((entry) => entry.toString("latin1")));
    }
  } catch (error) { if (error instanceof Stopped) throw error; return left(error); } finally { await inside.close(); }
  // Not empty because of what is counted already, or because something else was put in it meanwhile.
  try { await rmdir(folder.at(name)); return true; } catch (error) { return job.left > leftBefore && ["ENOTEMPTY", "EEXIST"].includes(error.code) ? false : left(error); }
}

/**
 * Delete items in the trash for good. Only the named ones, which are those the owner was shown.
 * Stops itself inside `budgetMs`, and when the drive is unmounted; run again, it goes on with what
 * is left. An item it has begun is marked, since what is left of it can no longer be restored.
 *
 * @param {{ drive?: string, ids?: string[], budgetMs?: number }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, clock?: () => number, checkEveryMs?: number, files?: any, isEntry?: any, prove?: any }} [dependencies]
 */
export async function driveFilesEmpty({ drive, ids = [], budgetMs = seconds(60) } = {}, { run = fixedRun, log = null, clock = elapsedClock, checkEveryMs = seconds(10), files, isEntry, prove } = {}) {
  const wanted = idsFrom(ids);
  const began = clock();
  const { found, top } = await openForChange(drive, { run, files, isEntry, prove });
  let trash = null;
  try {
    trash = await enter(top, trashName).catch((error) => { if (error.code === "ENOENT") throw new Error("The trash on this drive is empty"); throw error; });
    const before = await roomOn(top);
    let checkedAt = clock();
    let checking = null;
    const job = {
      files: 0, bytes: 0, left: 0, /** @type {string[]} */ reasons: [],
      /** Before every item: is there time left, and every few seconds, is the drive still there. */
      pause: async () => {
        if (clock() - began >= budgetMs) throw new Stopped("time");
        if (!checking && clock() - checkedAt >= checkEveryMs) {
          checking = stillMounted(found, run).then((there) => {
            checkedAt = clock();
            if (job.files) log?.(`Deleted ${job.files} files so far (${humanBytes(job.bytes)})`, "stdout");
            return there;
          }).finally(() => { checking = null; });
        }
        if (checking && !(await checking)) throw new Stopped("gone");
      },
    };
    const deleted = []; const failed = [];
    let stopped = null;
    for (const id of wanted) {
      let item;
      try { item = await readTrashItem(trash, id); } catch (error) { if (!goneCodes.has(error.code)) throw error; stopped = "gone"; break; }
      if (!item) continue;
      const leftBefore = job.left;
      let held = null;
      try {
        held = await enter(trash, id);
        await job.pause();
        // A rename, because it works on a drive with no room left for another file.
        await rename(held.at(recordName), held.at(emptyingName)).catch((error) => { if (error.code !== "ENOENT") throw error; });
        await removeItem(held, Buffer.from(itemFolder), job);
      } catch (error) {
        if (!(error instanceof Stopped) && !goneCodes.has(error.code)) { failed.push({ id, name: item.name, reason: failureWords(error) }); continue; }
        stopped = error instanceof Stopped ? error.message : "gone";
        break;
      } finally { await held?.close(); }
      if (job.left > leftBefore) { failed.push({ id, name: item.name, reason: `${job.left - leftBefore} of its files or folders could not be deleted` }); continue; }
      await dropFolder(trash, id);
      deleted.push(id);
      log?.(`Deleted ${item.name} from the trash`, "stdout");
    }
    const count = `${job.files} ${job.files === 1 ? "file was" : "files were"} deleted (${humanBytes(job.bytes)})`;
    if (stopped === "gone") throw notMounted(found, `${count} before that. The rest is still in the drive's trash.`);
    await trash.close(); trash = null;
    await rmdir(top.at(trashName)).catch(() => {});
    if (!deleted.length && !job.files && (failed.length || stopped)) throw new Error(`Nothing was deleted. ${[...failed.map((entry) => `${entry.name}: ${entry.reason}`), ...job.reasons].join("; ")}`);
    const after = await roomOn(top);
    const warnings = [
      ...(stopped === "time" ? ["The time for this ran out before the trash was empty. Empty it again to go on with the rest."] : []),
      ...failed.map((entry) => `${entry.name} is still in the trash: ${entry.reason}.`), ...job.reasons,
    ];
    return {
      drive, deleted, failed, files: job.files, bytes: job.bytes, finished: !stopped && failed.length === 0, freeBytes: after.freeBytes,
      freedBytes: before.freeBytes !== null && after.freeBytes !== null ? Math.max(0, after.freeBytes - before.freeBytes) : null,
      ...(warnings.length ? { warnings } : {}),
    };
  } finally { await trash?.close(); await top.close(); }
}
