import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fixedRun } from "../exec.mjs";
import { isDeniedHostPath } from "../catalog/schema.mjs";
import { backupMountName } from "../backup-mount.mjs";
import { hostMountAt, managedDrive } from "./storage.mjs";

/**
 * Copy an app's data folder onto another drive (M64), as root: the half of "move this app's data"
 * that writes outside the helper's sandbox. The helper stops the app, asks for this, then points the
 * app at the copy (app-helper.mjs moveData), so nothing here starts or stops anything.
 *
 * The copy goes into a new or empty folder on a drive BoxPilot manages, never the backup drive, and
 * is proven before it is used: every file is there with its size, counted from both sides. The source
 * is never written or removed; it stays as the way back until the owner removes it. A copy that fails
 * or does not match is taken away again, and only when this task made its folder.
 */

const binaries = { cp: "/usr/bin/cp", find: "/usr/bin/find", df: "/usr/bin/df", rm: "/usr/bin/rm", findmnt: "/usr/bin/findmnt" };
const folderPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/;
// The runner stops a task at its budget and systemd then kills what it started, which would leave a
// half copy that blocks the next try. So the copy is bounded inside the budget, leaving this much for
// the count afterwards and for taking a failed copy away again.
const budgetBounds = { least: 10 * 60_000, most: 12 * 60 * 60_000 - 60_000 };
const reserveFor = (budgetMs) => Math.max(10 * 60_000, Math.round(budgetMs / 5));
const defaultFiles = { lstat, mkdir, readdir, realpath, managedDrive: (name) => managedDrive(name, { readFile }) };

/** Milliseconds since the task began. */
function startTimer() {
  const began = Date.now();
  return () => Date.now() - began;
}

/** Whether `inner` is `outer` or inside it. */
const within = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`);

/**
 * The files under a folder, by relative path, with their sizes, and the count of everything else.
 * `-xdev`: a drive mounted below the folder is that drive's, not this folder's, and is not copied.
 */
async function inventory(run, folder, timeout) {
  if (timeout < 1000) throw new Error(`There was no time left to count ${folder}. Try again with more time`);
  const listed = await run(binaries.find, [folder, "-xdev", "-mindepth", "1", "-printf", "%y %s %P\\0"], { timeout, maxBuffer: 512 * 1024 * 1024 });
  if (!listed.ok) throw new Error(`Could not list ${folder}: ${listed.stderr || "find failed"}`);
  let files = 0; let bytes = 0; let other = 0;
  for (const entry of listed.stdout.split("\0")) {
    if (!entry) continue;
    const [kind, size] = entry.split(" ", 2);
    if (kind === "f") { files += 1; bytes += Number(size) || 0; } else other += 1;
  }
  return { files, bytes, other };
}

/**
 * @param {{ source?: unknown, drive?: unknown, folder?: unknown, budgetMs?: unknown }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: typeof defaultFiles, elapsed?: () => number }} [dependencies]
 */
export async function appDataMove({ source, drive, folder, budgetMs } = {}, { run = fixedRun, log = null, files = defaultFiles, elapsed = startTimer() } = {}) {
  if (typeof budgetMs !== "number" || !Number.isInteger(budgetMs) || budgetMs < budgetBounds.least || budgetMs > budgetBounds.most) throw new Error("The copy needs a time budget between ten minutes and twelve hours");
  const budget = budgetMs;
  const remaining = () => budget - reserveFor(budget) - elapsed();
  if (typeof source !== "string" || !path.isAbsolute(source) || path.resolve(source) !== source) throw new Error("The folder to copy must be a plain absolute path");
  if (typeof drive !== "string" || drive === backupMountName) throw new Error("The copy goes onto a drive BoxPilot manages, and never onto the backup drive");
  // A network share drops with the network, and its server decides owners and modes: an app's data
  // goes onto a drive in this server.
  if (drive.startsWith("share-")) throw new Error("The copy goes onto a drive in this server, not a network share");
  if (typeof folder !== "string" || !folderPattern.test(folder) || folder.split("/").some((part) => part === "." || part === "..")) throw new Error("Name the new folder with letters, digits, dots, dashes and underscores, up to four levels deep");
  const target = await files.managedDrive(drive);
  if (!target.readWrite) throw new Error(`${target.mountpoint} is mounted read-only, so nothing can be copied onto it`);
  // Unmounted, the drive's folder is an empty one on the root disk, and the copy would fill that.
  const mounted = await hostMountAt(run, target.mountpoint);
  if (!mounted) throw new Error(`Nothing is mounted at ${target.mountpoint} now. Mount the drive under Storage, then try again`);
  if (mounted.readOnly) throw new Error(`${target.mountpoint} is mounted read-only, so nothing can be copied onto it`);
  const destination = path.join(target.mountpoint, folder);

  // The source is the app's own folder as its settings name it, checked again here: a real folder,
  // reached through no link, outside every protected location, and not where the copy would go.
  const sourceInfo = await files.lstat(source).catch(() => null);
  if (!sourceInfo?.isDirectory?.() || sourceInfo.isSymbolicLink?.()) throw new Error(`${source} is not a folder, so there is nothing to copy`);
  if (await files.realpath(source) !== source) throw new Error(`${source} goes through a link, so it was not copied`);
  if (isDeniedHostPath(source)) throw new Error(`${source} is a protected system location`);
  if (within(destination, source) || within(source, destination)) throw new Error("The new folder cannot be inside the old one, nor the old one inside it");

  // Every existing step from the drive down is a real folder on that drive: a link placed there
  // would send root's copy wherever it points.
  let made = null;
  let current = target.mountpoint;
  for (const part of folder.split("/")) {
    current = path.join(current, part);
    const info = await files.lstat(current).catch(() => null);
    if (!info) { made ??= current; continue; }
    if (made) throw new Error(`${current} appeared while the folder was being checked`);
    if (info.isSymbolicLink?.() || !info.isDirectory?.()) throw new Error(`${current} is not a plain folder, so nothing was copied`);
  }
  if (!made && (await files.readdir(destination)).length > 0) throw new Error(`${destination} already holds files. Choose a new folder, or empty that one first`);
  if (await files.realpath(target.mountpoint) !== target.mountpoint) throw new Error(`${target.mountpoint} goes through a link, so nothing was copied`);

  // A drive mounted inside the folder is not this folder's: the count leaves it out, so its copy could
  // only end in "does not match", hours later. Said now instead.
  const mounts = await run(binaries.findmnt, ["--task", "1", "-rn", "-o", "TARGET"], { timeout: 15_000 });
  if (!mounts.ok) throw new Error(`Could not read what is mounted inside ${source}, so nothing was copied`);
  const nested = mounts.stdout.split("\n").map((line) => line.trim().replace(/\\x([0-9a-f]{2})/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)))).filter((target) => target !== source && within(target, source));
  if (nested.length) throw new Error(`${nested.slice(0, 3).join(", ")} ${nested.length === 1 ? "is a drive" : "are drives"} mounted inside ${source}, which this move does not carry, so nothing was copied`);

  const before = await inventory(run, source, remaining());
  const space = await run(binaries.df, ["--output=avail", "-B1", target.mountpoint], { timeout: 30_000 });
  const last = String(space.stdout ?? "").trim().split("\n").at(-1)?.trim() ?? "";
  // Read only a plain count: an empty answer is not "0 bytes free".
  const free = /^\d+$/.test(last) ? Number(last) : null;
  // A tenth more than the files: folders, and a filesystem's own blocks, take room too.
  if (space.ok && free !== null && free < before.bytes * 1.1) throw new Error(`${target.mountpoint} has ${free} bytes free and the folder holds ${before.bytes}, so nothing was copied`);
  log?.(`Copying ${before.files} files (${before.bytes} bytes) from ${source} to ${destination}`, "stdout");

  const undo = async () => {
    if (!made) return;
    const removed = await run(binaries.rm, ["-rf", "--one-file-system", "--", made], { timeout: reserveFor(budget) / 2 });
    log?.(removed.ok ? `Removed the partial copy at ${made}` : `Could not remove the partial copy at ${made}: ${removed.stderr}`, removed.ok ? "stdout" : "stderr");
  };
  try {
    await files.mkdir(destination, { recursive: true, mode: 0o755 });
    // Checked again once made: a link put in place between the walk above and the mkdir is refused.
    if (await files.realpath(destination) !== destination) throw new Error(`${destination} resolves somewhere else, so nothing was copied`);
    // -a keeps owners, modes, times and links; the trailing /. copies what is in the folder, not the folder.
    const left = remaining();
    if (left < 60_000) throw new Error("Counting the folder used up the time for the copy, so nothing was copied. Try again with more time");
    const copied = await run(binaries.cp, ["-a", "--", `${source}/.`, destination], { timeout: left, maxBuffer: 8 * 1024 * 1024 });
    if (!copied.ok) throw new Error(copied.timedOut ? "The copy did not finish in the time it had. Try again with more time" : `The copy stopped: ${copied.stderr || "cp failed"}`);
    const after = await inventory(run, destination, reserveFor(budget) / 2);
    if (after.files !== before.files || after.bytes !== before.bytes) throw new Error(`The copy does not match: ${after.files} files and ${after.bytes} bytes against ${before.files} and ${before.bytes}`);
    log?.(`Copied and counted: ${after.files} files, ${after.bytes} bytes`, "stdout");
    return { source, destination, files: after.files, bytes: after.bytes };
  } catch (error) {
    await undo();
    throw error;
  }
}
