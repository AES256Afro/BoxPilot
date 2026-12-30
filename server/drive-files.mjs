/**
 * The files on a mounted drive (ADR-027): what a folder holds, how much room each item takes, and
 * what BoxPilot refuses to delete. The three tasks that change anything are in tasks/drive-files.mjs
 * and use the same functions.
 *
 * Everything here goes through folders held open, never through a path looked up twice. The drive's
 * own top folder is opened once and proven to be the mounted drive: by the mount it was opened on
 * (/proc/self/fdinfo and mountinfo), compared with the host's own mount table. Each folder below is
 * opened from the one above it, without following a link, and must be on that same mount. So a link
 * put in the way ends in an error, another drive mounted inside is not entered, and a drive that is
 * unmounted meanwhile leaves the open folder pointing at the drive, never at the empty folder on the
 * system disk where it was mounted.
 */
import { constants as fsConstants } from "node:fs";
import { lstat, open, opendir, readdir, readFile, realpath, statfs } from "node:fs/promises";
import path from "node:path";
import { isEntryOf, parseManagedFstab } from "./tasks/storage.mjs";
import { parseContainers } from "./tasks/drive-shutdown.mjs";
import { copyRecordName } from "./tasks/drive-copy.mjs";
import { parseSmbConf, smbConfPath } from "./tasks/samba.mjs";
import { exportsPath, parseExports } from "./tasks/nfs.mjs";
import { diskUsage } from "./tree-scan.mjs";

const binaries = {
  findmnt: process.env.BOXPILOT_FINDMNT_BINARY ?? "/usr/bin/findmnt",
  docker: process.env.BOXPILOT_DOCKER_BINARY ?? "/usr/bin/docker",
  stat: "/usr/bin/stat",
};
const tail = (text) => String(text ?? "").split("\n").filter(Boolean).slice(-2).join(" ");

/** A drive's managed name in fstab; a network share's is `share-<name>`. */
export const driveNamePattern = /^(?:share-)?[a-z0-9][a-z0-9-]{0,31}$/;
/** The name a person knows it by: `media` for both the drive `media` and the share `share-media`. */
export const driveLabel = (name) => String(name ?? "").replace(/^share-/, "");
/** Where deleted items wait, at the top of the drive they were on. */
export const trashName = ".boxpilot-trash";
/** One deleted item's folder in the trash: when it was deleted, and eight random digits. */
export const trashIdPattern = /^\d{8}T\d{6}Z-[a-f0-9]{8}$/;
export const recordName = "record.json";
/** What the record is called once deleting the item for good has begun: what is left of it cannot be restored. */
export const emptyingName = "record-emptying.json";
export const itemFolder = "files";
export const itemsPerRequest = 200;
export const trashItemsPerRequest = 500;

const maxListed = 20_000;
const maxShown = 2_000;
const maxDepth = 100;
/** A drive that answers with one of these is gone or not answering: the next file will not fare better. */
export const goneCodes = new Set(["EIO", "ENODEV", "ENXIO", "ESTALE", "ENOTCONN", "ENETDOWN", "ENETUNREACH", "EHOSTDOWN", "EHOSTUNREACH", "ETIMEDOUT", "ECONNABORTED", "ECONNRESET", "ESHUTDOWN"]);
const networkFilesystems = new Set(["cifs", "smb3", "nfs", "nfs4", "fuse.sshfs"]);

/** Two names a drive may treat as one: exFAT, NTFS and most NAS boxes ignore case. */
const fold = (name) => String(name).normalize("NFC").toLowerCase();
const sameParts = (left, right) => left.length === right.length && left.every((part, index) => fold(part) === fold(right[index]));
const startsWithParts = (parts, prefix) => prefix.length <= parts.length && prefix.every((part, index) => fold(part) === fold(parts[index]));

/** What is wrong with one name in a folder, or null. */
export function nameProblem(name) {
  if (typeof name !== "string" || !name) return "a name is missing";
  if (name === "." || name === "..") return `"${name}" is not the name of an item`;
  if (/[/\0]/.test(name)) return "a name cannot hold a slash";
  if (Buffer.byteLength(name) > 255) return "a name is longer than a drive can hold";
  return null;
}

/** A folder on the drive as the names that lead to it: "" is the top. Throws on anything but plain names. */
export function partsOf(folder) {
  if (folder === undefined || folder === null || folder === "") return [];
  if (typeof folder !== "string") throw new Error("The folder must be text");
  const parts = folder.split("/");
  if (parts.length > maxDepth) throw new Error(`The folder is more than ${maxDepth} levels deep`);
  for (const part of parts) { const problem = nameProblem(part); if (problem) throw new Error(`The folder is not one on this drive: ${problem}`); }
  return parts;
}

// ---- the host's mount table --------------------------------------------------------------------

/** findmnt -r writes a space or a control character as \x20. */
const unescaped = (field) => String(field ?? "").replace(/\\x([0-9a-f]{2})/gi, (_all, hex) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Everything mounted on the host (PID 1's table), in the order it was mounted, or null when it could not be read. */
async function hostMounts(run) {
  const listed = await run(binaries.findmnt, ["--task", "1", "-rn", "-o", "TARGET,FSTYPE,MAJ:MIN,FSROOT,OPTIONS,SOURCE"], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
  if (!listed.ok) return null;
  return listed.stdout.split("\n").map((line) => line.trim().split(/\s+/)).filter((fields) => fields.length >= 5)
    .map(([target, fstype, majMin, root, options, source = ""]) => ({ target: unescaped(target), fstype, majMin, root: unescaped(root), options: options.split(","), source: unescaped(source).replace(/\[.*\]$/, "") }));
}
const mountedAt = (table, mountpoint) => table.filter((mount) => mount.target === mountpoint && mount.fstype !== "autofs").at(-1) ?? null;

const defaultFiles = { readFile, readdir, realpath };

/**
 * A drive or share BoxPilot manages, as the host has it mounted now. Throws when there is no such
 * entry, when nothing is mounted for it, and when it is part of the system disk.
 *
 * @param {string} name its managed name in fstab
 * @param {{ run: Function, files?: { readFile: Function }, isEntry?: (name: string, line: string) => boolean }} dependencies
 */
export async function mountedDrive(name, { run, files = defaultFiles, isEntry = isEntryOf }) {
  const label = driveLabel(name);
  const entry = name === "swap" ? null : parseManagedFstab(await files.readFile("/etc/fstab", "utf8")).find((row) => row.name === name);
  if (!entry || !isEntry(name, entry.line)) throw new Error(`BoxPilot does not manage a drive named ${label}`);
  const mountpoint = entry.line.trim().split(/\s+/)[1];
  const read = async () => {
    const table = await hostMounts(run);
    if (table === null) throw new Error(`This server's list of mounted drives could not be read, so ${mountpoint} was left alone`);
    return table;
  };
  const nothing = () => new Error(`Nothing is mounted at ${mountpoint} now, so there is nothing to show or delete. Connect the drive, then try again`);
  if (!(await read()).some((mount) => mount.target === mountpoint)) throw nothing();
  // A network share is mounted when it is first used, and one whose NAS is off does not answer. A
  // process of its own asks first, so that wait never holds up BoxPilot's own file access.
  const answered = await run(binaries.stat, ["-c", "%d", `${mountpoint}/.`], { timeout: 40_000 });
  if (answered.timedOut) throw new Error(`${mountpoint} did not answer within 40 seconds. Check that the drive or the NAS is on, then try again`);
  const table = await read();
  const mount = mountedAt(table, mountpoint);
  if (!mount) throw nothing();
  if (mountpoint === "/" || mount.majMin === mountedAt(table, "/")?.majMin) throw new Error(`${mountpoint} is part of the system disk, so its files are not managed here`);
  return { name, label, mountpoint, source: mount.source, fstype: mount.fstype, majMin: mount.majMin, root: mount.root, readOnly: mount.options.includes("ro"), table };
}

/** Whether the drive is still mounted where it was, from the same device. */
export async function stillMounted(drive, run) {
  const table = await hostMounts(run);
  // An unread table is not "unmounted": the open folder is what keeps the work on the drive.
  if (table === null) return true;
  const mount = mountedAt(table, drive.mountpoint);
  return Boolean(mount && mount.majMin === drive.majMin && mount.source === drive.source);
}

// ---- folders held open -------------------------------------------------------------------------

const onLinux = process.platform === "linux";
const folderOnly = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;

/** The mount an open folder is on: its id on Linux; elsewhere (a developer's Mac) its device number. */
async function mountIdOf(handle) {
  if (!onLinux) return `dev:${(await handle.stat()).dev}`;
  const id = /^mnt_id:\s*(\d+)/m.exec(await readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8"))?.[1];
  if (!id) throw new Error("This server did not say which drive a folder is on, so nothing was done");
  return id;
}

function heldFolder(handle, literal, mountId) {
  const base = onLinux ? `/proc/self/fd/${handle.fd}` : literal;
  return {
    path: base, literal, mountId,
    /** An item in it, by its name as text or as the drive's own bytes. */
    at: (name) => (typeof name === "string" ? `${base}/${name}` : Buffer.concat([Buffer.from(`${base}/`), name])),
    close: () => handle.close().catch(() => {}),
  };
}

const linkOrFile = (literal) => Object.assign(new Error(`${literal} is a link or a file, so it was not opened`), { code: "ENOTDIR" });

/** Open the folder `name` in a held folder: never through a link, and never onto another mount. */
export async function enter(folder, name) {
  const literal = `${folder.literal}/${name}`;
  let handle;
  try { handle = await open(folder.at(name), folderOnly); } catch (error) {
    if (error.code === "ELOOP" || error.code === "ENOTDIR") throw linkOrFile(literal);
    throw error;
  }
  try {
    if (await mountIdOf(handle) !== folder.mountId) throw Object.assign(new Error(`Another drive is mounted at ${literal}, so it was not opened`), { code: "EXDEV" });
    return heldFolder(handle, literal, folder.mountId);
  } catch (error) { await handle.close().catch(() => {}); throw error; }
}

/** The mount an open folder is on is the drive the host has at that mount point. */
async function proveMounted(handle, drive) {
  if (!onLinux) throw new Error("Files on a drive are managed on Linux only");
  const id = await mountIdOf(handle);
  const line = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").map((row) => row.split(" ")).find((fields) => fields[0] === id);
  const at = line?.[4]?.replace(/\\([0-7]{3})/g, (_all, code) => String.fromCharCode(Number.parseInt(code, 8)));
  if (at !== drive.mountpoint || line[2] !== drive.majMin) throw new Error(`${drive.mountpoint} is not the mounted drive, so nothing was done. Reconnect the drive, then try again`);
}

/**
 * The drive's top folder, held open and proven to be the mounted drive.
 * @param {{ mountpoint: string, majMin: string }} drive
 * @param {{ prove?: (handle: any, drive: any) => Promise<void> }} [dependencies]
 */
export async function openDrive(drive, { prove = proveMounted } = {}) {
  const handle = await open(drive.mountpoint, folderOnly);
  try {
    await prove(handle, drive);
    return heldFolder(handle, drive.mountpoint, await mountIdOf(handle));
  } catch (error) { await handle.close().catch(() => {}); throw error; }
}

/** The names in a held folder as the drive's own bytes, up to `limit`, and whether there are more. */
export async function namesIn(folder, limit = maxListed) {
  const names = [];
  for await (const entry of await opendir(folder.path, { encoding: /** @type {any} */ ("buffer"), bufferSize: 256 })) {
    if (names.length >= limit) return { names, more: true };
    names.push(/** @type {any} */ (entry.name));
  }
  return { names, more: false };
}

/**
 * Whether the folder lists exactly this name. A drive that ignores case opens BOXPILOT-LOCAL-MIRROR,
 * and a Windows server its short name BOXPIL~1, as the folder the rules below protect by its real
 * name: only a name as the folder itself lists it is taken.
 */
export async function lists(folder, name) {
  const wanted = Buffer.from(name);
  for await (const entry of await opendir(folder.path, { encoding: /** @type {any} */ ("buffer"), bufferSize: 256 })) if (wanted.equals(/** @type {any} */ (entry.name))) return true;
  return false;
}

/** Walk from a held folder down `parts`, closing each folder on the way but the first. */
export async function walkTo(top, parts) {
  let folder = top;
  try {
    for (const part of parts) {
      if (!(await lists(folder, part))) throw Object.assign(new Error(`${folder.literal}/${part} is not there`), { code: "ENOENT" });
      const next = await enter(folder, part);
      if (folder !== top) await folder.close();
      folder = next;
    }
    return folder;
  } catch (error) { if (folder !== top) await folder.close(); throw error; }
}

export const kindOf = (info) => (info.isSymbolicLink() ? "link" : info.isDirectory() ? "folder" : info.isFile() ? "file" : "other");

/**
 * Run `task` over `items`, `width` at a time. After an error nothing new is started, and the error is
 * thrown only once every call under way has ended: the caller then closes the folder they work in,
 * and its number under /proc/self/fd is given to the next folder opened. A call still running would
 * then act on that one.
 */
export async function eachOf(items, task, width = 8) {
  let next = 0;
  const failed = [];
  const worker = async () => {
    while (next < items.length && !failed.length) {
      const index = next;
      next += 1;
      try { await task(items[index], index); } catch (error) { failed.push(error); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  if (failed.length) throw failed[0];
}

/**
 * How much room an item takes, counted until `deadline`: what was counted by then, and `finished`
 * false when there is more. A file with several names (hard links) counts once. Links are not
 * followed and other drives mounted inside are not counted.
 */
export async function measure(folder, name, { deadline, clock = () => Date.now() }) {
  const tally = { bytes: 0, files: 0, finished: true };
  const seen = new Set();
  const late = () => { if (clock() < deadline) return false; tally.finished = false; return true; };
  const count = (info) => {
    if (info.nlink > 1) { const key = `${info.dev}:${info.ino}`; if (seen.has(key)) return; seen.add(key); }
    tally.bytes += diskUsage(info);
    tally.files += 1;
  };
  const walk = async (current, depth) => {
    let batch = [];
    const flush = async () => {
      const below = [];
      await eachOf(batch, async (entry) => {
        const info = await lstat(current.at(entry)).catch((error) => { if (goneCodes.has(error.code)) throw error; return null; });
        if (!info) return;
        if (info.isDirectory()) below.push(entry); else if (!info.isSymbolicLink()) count(info);
      });
      batch = [];
      for (const entry of below) {
        if (late()) return;
        if (depth >= maxDepth) { tally.finished = false; continue; }
        const inside = await enter(current, entry).catch((error) => { if (goneCodes.has(error.code)) throw error; if (error.code !== "ENOENT" && error.code !== "EXDEV" && error.code !== "ENOTDIR") tally.finished = false; return null; });
        if (inside) await walk(inside, depth + 1).finally(() => inside.close());
      }
    };
    for await (const entry of await opendir(current.path, { encoding: /** @type {any} */ ("buffer"), bufferSize: 64 })) {
      if (late()) return;
      batch.push(/** @type {any} */ (entry.name));
      if (batch.length >= 16) await flush();
    }
    if (!late()) await flush();
  };
  if (late()) return tally;
  const info = await lstat(folder.at(name));
  if (info.isDirectory()) { const inside = await enter(folder, name); await walk(inside, 1).finally(() => inside.close()); } else if (!info.isSymbolicLink()) count(info);
  return tally;
}

// ---- what is not deleted here ------------------------------------------------------------------

const backupNames = new Set(["boxpilot-local-mirror", "restic-controller", "restic-vm"]);

/** BoxPilot's own files and the filesystem's on a drive, which these operations never touch. */
export function reservedReason(parts) {
  if (parts.some((part) => backupNames.has(fold(part)))) return { by: "backups", words: "BoxPilot keeps its backups here. Delete old ones on the Backups page." };
  const top = fold(parts[0] ?? "");
  if (top === ".boxpilot-snapshots") return { by: "snapshots", words: "Snapshots of this drive are kept here. Delete them under Storage, Snapshots." };
  if (top.startsWith(".boxpilot-")) return { by: "boxpilot", words: "BoxPilot keeps its own records of this drive here." };
  if (top === "lost+found") return { by: "filesystem", words: "The filesystem keeps this folder for repairs." };
  return null;
}

/** Whether a folder has one of BoxPilot's backup folders directly inside it: the same share can be mounted twice. */
export async function holdsBackups(folder, name) {
  const inside = await enter(folder, name);
  try {
    for (const kept of backupNames) if (await lstat(inside.at(kept)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; })) return true;
    return false;
  } finally { await inside.close(); }
}

/**
 * Folders something on this server uses, by absolute path: every app's chosen folders, what every
 * container mounts (running or stopped, BoxPilot's or not), the folders this server shares, and the
 * disks of its virtual machines. Throws when Docker or the apps cannot be read: "no app uses it" has
 * to be known, never assumed.
 *
 * @param {{ apps: { inspect: Function }, run: Function, files?: { readFile: Function, readdir: Function } }} dependencies
 */
export async function foldersInUse({ apps, run, files = defaultFiles }) {
  const unknown = (what) => new Error(`${what}, so BoxPilot cannot tell which folders the apps use and nothing on the drive was changed. Try again in a minute`);
  const uses = [];
  const read = await apps.inspect({}).catch(() => null);
  if (!read || (read.problems ?? []).some((problem) => /installed state is unknown/.test((problem.errors ?? []).join(" ")))) throw unknown("The installed apps could not be read");
  const names = new Map((read.applications ?? []).map((app) => [app.id, app.name ?? app.id]));
  for (const app of (read.applications ?? []).filter((entry) => entry.installed)) for (const folder of Object.values(app.state?.values?.volumes ?? {})) uses.push({ kind: "app", by: names.get(app.id), path: folder });
  const ids = await run(binaries.docker, ["ps", "-aq", "--no-trunc"], { timeout: 15_000 });
  // No Docker, or its service stopped, is an answer only when BoxPilot installed nothing in it either.
  const silent = !ids.ok && (ids.timedOut || uses.length > 0 || !/ENOENT|connect to the docker (?:daemon|api)|docker daemon running/i.test(ids.stderr ?? ""));
  if (silent) throw unknown(`Docker did not answer (${ids.timedOut ? "it took too long" : tail(ids.stderr) || "docker ps failed"})`);
  if (ids.ok && ids.stdout.trim()) {
    const inspected = await run(binaries.docker, ["inspect", ...ids.stdout.trim().split(/\s+/)], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
    // One removed since `ps` fails the command, with the others printed all the same.
    const onlyGone = !inspected.timedOut && String(inspected.stderr ?? "").trim() !== "" && String(inspected.stderr).trim().split("\n").every((line) => /no such (?:object|container)/i.test(line));
    if (!inspected.ok && !onlyGone) throw unknown("Docker did not say what its containers mount");
    for (const container of parseContainers(inspected.stdout)) for (const source of container.sources) uses.push({ kind: "app", by: names.get(container.name) ?? container.name, path: source });
  }
  for (const share of parseSmbConf(await files.readFile(smbConfPath, "utf8").catch(() => "")).shares) uses.push({ kind: "share", by: share.name, path: share.path });
  for (const entry of parseExports(await files.readFile(exportsPath, "utf8").catch(() => "")).exports) uses.push({ kind: "share", by: "NFS", path: entry.path });
  const machines = "/etc/libvirt/qemu";
  for (const file of (await files.readdir(machines).catch(() => [])).filter((name) => name.endsWith(".xml"))) {
    const definition = await files.readFile(`${machines}/${file}`, "utf8").catch(() => "");
    for (const match of definition.matchAll(/<source\s[^>]*?\b(?:file|dir|dev)=(?:'([^']+)'|"([^"]+)")/g)) uses.push({ kind: "vm", by: file.slice(0, -".xml".length), path: (match[1] ?? match[2]).replaceAll("&apos;", "'").replaceAll("&quot;", "\"").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&") });
  }
  return uses.filter((use) => typeof use.path === "string" && use.path.startsWith("/")).map((use) => ({ kind: use.kind, by: String(use.by).slice(0, 100), path: path.posix.normalize(use.path).replace(/(.)\/+$/, "$1") }));
}

const splitPath = (value) => value.split("/").filter(Boolean);
/** A network address as the names in it: `//nas/alex/Backup` and `nas:/volume1/x` alike. */
const addressParts = (source) => (/^\/\/|^[^/]+:\//.test(source) ? splitPath(source.replace(":/", "/")) : null);

/** The mount an absolute path is on: the deepest one at or above it, the last mounted when several are. */
const coveringMount = (table, target) => table.filter((mount) => startsWithParts(splitPath(target), splitPath(mount.target)))
  .reduce((best, mount) => (!best || splitPath(mount.target).length >= splitPath(best.target).length ? mount : best), null);

/** Where an absolute path on this server is on the drive, as names from its top, or null when it is elsewhere. */
function placeOnDrive(target, drive) {
  const covering = coveringMount(drive.table.filter((mount) => mount.fstype !== "autofs"), target);
  if (!covering) return null;
  const below = splitPath(target).slice(splitPath(covering.target).length);
  if (covering.target === drive.mountpoint) return below;
  // The same drive, or a folder of it, mounted a second time somewhere else.
  const [whole, base] = covering.majMin === drive.majMin ? [splitPath(covering.root), splitPath(drive.root)] : [addressParts(covering.source), addressParts(drive.source)];
  if (!whole || !base) return null;
  const full = [...whole, ...below];
  return startsWithParts(full, base) ? full.slice(base.length) : null;
}

/**
 * What stands on the drive that must stay: the folders in use, and every other mount in or of it.
 * A link on the system disk that leads onto the drive is resolved; a path on another network share is
 * taken as written, since asking would wake that share.
 */
export async function keptPlaces(drive, uses, { files = defaultFiles } = {}) {
  const places = [];
  for (const use of uses) {
    const mount = coveringMount(drive.table, use.path);
    const resolved = !mount || mount.fstype === "autofs" || networkFilesystems.has(mount.fstype) ? use.path : await files.realpath(use.path).catch(() => use.path);
    for (const candidate of new Set([use.path, resolved])) { const place = placeOnDrive(candidate, drive); if (place) places.push({ kind: use.kind, by: use.by, parts: place }); }
  }
  const top = splitPath(drive.mountpoint);
  for (const mount of drive.table) {
    if (mount.target === drive.mountpoint) continue;
    const at = splitPath(mount.target);
    const place = startsWithParts(at, top) ? at.slice(top.length) : placeOnDrive(mount.target, drive);
    if (place) places.push({ kind: "mount", by: mount.target, parts: place });
  }
  // A place at the drive's own top is the whole drive (File Browser with /mnt, a backup tool): the
  // top itself is never deleted, and it says nothing about any one item in it.
  return places.filter((place) => place.parts.length > 0);
}

const listed = (names) => { const all = [...new Set(names)]; return all.length <= 1 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`; };
const verb = (names, one, many) => (new Set(names).size === 1 ? one : many);

/** What is an app's or a virtual machine's all the way down; a shared folder is shared so people can change what is in it. */
const ownsAllBelow = new Set(["app", "vm"]);

/**
 * Why the item at `parts` is not deleted here, or null when it may be: `{ by, words }`.
 * @param {string[]} parts names from the drive's top to the item
 * @param {Array<{ kind: string, by: string, parts: string[] }>} places
 */
export function refusal(parts, places) {
  if (parts.length === 0) return { by: "drive", words: "This is the drive itself." };
  const reserved = reservedReason(parts);
  if (reserved) return reserved;
  const is = places.filter((place) => sameParts(place.parts, parts));
  const holds = places.filter((place) => place.parts.length > parts.length && startsWithParts(place.parts, parts));
  const inside = places.filter((place) => ownsAllBelow.has(place.kind) && place.parts.length < parts.length && startsWithParts(parts, place.parts));
  for (const [found, where] of [[is, "is"], [holds, "holds"], [inside, "inside"]]) {
    const first = /** @type {any[]} */ (found)[0];
    if (!first) continue;
    const by = /** @type {any[]} */ (found).filter((place) => place.kind === first.kind && sameParts(place.parts, first.parts)).map((place) => place.by);
    const folder = first.parts.join("/");
    if (first.kind === "app") return { by: "app", words: where === "is" ? `${listed(by)} ${verb(by, "uses", "use")} this.` : where === "holds" ? `It holds ${folder}, which ${listed(by)} ${verb(by, "uses", "use")}.` : `It is in ${folder}, which ${listed(by)} ${verb(by, "uses", "use")}.` };
    if (first.kind === "vm") return { by: "vm", words: `${where === "is" ? "It is" : where === "holds" ? `It holds ${folder},` : `It is in ${folder},`} a disk of the virtual machine ${listed(by)}.` };
    if (first.kind === "share") return { by: "share", words: `${where === "is" ? "It" : `It holds ${folder}, which`} is shared on your network (${listed(by)}). Stop sharing it first, under Storage, File sharing.` };
    return { by: "mount", words: where === "is" ? `It is mounted at ${listed(by)}.` : `It holds ${folder}, which is mounted at ${listed(by)}.` };
  }
  return null;
}

// ---- what the page reads -----------------------------------------------------------------------

/** How much room the drive has, or nulls when it did not say. */
export async function roomOn(top) {
  const room = await statfs(top.path).catch(() => null);
  return { sizeBytes: room ? room.blocks * room.bsize : null, freeBytes: room ? room.bavail * room.bsize : null };
}

/**
 * What one folder on the drive holds: the folders first, then the largest files. Files have their
 * size; a folder's has to be counted (measureItems).
 */
export async function listFolder(drive, folder, { uses, clock = () => Date.now(), files = defaultFiles, prove = undefined }) {
  const parts = partsOf(folder);
  const deadline = clock() + 25_000;
  const top = await openDrive(drive, { prove });
  let current = null;
  try {
    const own = reservedReason(parts);
    if (own?.by === "boxpilot") throw new Error(own.words);
    const places = await keptPlaces(drive, uses, { files });
    current = await walkTo(top, parts);
    const { names, more } = await namesIn(current);
    const entries = [];
    let finished = true;
    await eachOf(names, async (raw) => {
      const name = raw.toString("utf8");
      if (parts.length === 0 && fold(name) === trashName) return;
      const readable = Buffer.from(name).equals(raw);
      const late = clock() >= deadline;
      if (late) finished = false;
      const info = late ? null : await lstat(current.at(raw)).catch((error) => { if (goneCodes.has(error.code)) throw error; return null; });
      const kind = info ? kindOf(info) : "other";
      const blocked = readable ? refusal([...parts, name], places) : { by: "name", words: "Its name has characters BoxPilot cannot read." };
      entries.push({ name, kind, bytes: kind === "file" ? diskUsage(info) : null, modifiedAt: info ? new Date(info.mtimeMs).toISOString() : null, blocked });
    });
    entries.sort((left, right) => Number(right.kind === "folder") - Number(left.kind === "folder") || (right.bytes ?? 0) - (left.bytes ?? 0) || (left.name < right.name ? -1 : 1));
    return {
      drive: { name: drive.name, mountpoint: drive.mountpoint, source: drive.source, fstype: drive.fstype, readOnly: drive.readOnly, ...(await roomOn(top)) },
      folder: parts.join("/"), entries: entries.slice(0, maxShown), left: Math.max(0, entries.length - maxShown), more, finished,
      // Said once for the folder when nothing in it may be deleted.
      blocked: parts.length ? refusal(parts, places.filter((place) => ownsAllBelow.has(place.kind) && startsWithParts(parts, place.parts))) : null,
    };
  } finally { if (current && current !== top) await current.close(); await top.close(); }
}

/**
 * How much room items take, within `seconds`: every folder in the folder, or the named items. Each
 * gets its share of the time, so one large folder does not leave the others uncounted. An item that
 * ran out of time has what was counted so far and `finished` false.
 */
export async function measureItems(drive, { folder, names = null, seconds = 20 }, { uses, clock = () => Date.now(), files = defaultFiles, prove = undefined }) {
  const parts = partsOf(folder);
  const began = clock();
  const width = 4;
  const top = await openDrive(drive, { prove });
  let current = null;
  try {
    const places = await keptPlaces(drive, uses, { files });
    current = await walkTo(top, parts);
    let wanted = names;
    if (!wanted) {
      wanted = [];
      for (const raw of (await namesIn(current)).names) {
        const name = raw.toString("utf8");
        if ((parts.length === 0 && fold(name) === trashName) || !Buffer.from(name).equals(raw)) continue;
        if ((await lstat(current.at(name)).catch(() => null))?.isDirectory()) wanted.push(name);
        if (wanted.length >= maxShown || clock() - began > seconds * 500) break;
      }
    }
    const each = Math.max(2_000, (seconds * 1000 * width) / Math.max(width, wanted.length));
    const items = new Array(wanted.length);
    await eachOf(wanted, async (name, index) => {
      const problem = nameProblem(name);
      if (problem) throw new Error(problem);
      const deadline = Math.min(began + seconds * 1000, clock() + each);
      const info = await lstat(current.at(name)).catch((error) => { if (goneCodes.has(error.code)) throw error; return null; });
      if (!info) { items[index] = { name, kind: null, bytes: null, files: null, finished: true, blocked: { by: "gone", words: "It is no longer there." }, copyOf: null }; return; }
      const kind = kindOf(info);
      const failed = (error) => { if (goneCodes.has(error.code)) throw error; return { bytes: 0, files: 0, finished: false }; };
      const size = clock() >= deadline ? { bytes: null, files: null, finished: false } : await measure(current, name, { deadline, clock }).catch(failed);
      const blocked = refusal([...parts, name], places) ?? (kind === "folder" && await holdsBackups(current, name).catch(() => false) ? { by: "backups", words: "It holds BoxPilot's backups. Delete old ones on the Backups page." } : null);
      items[index] = { name, kind, ...size, blocked, copyOf: kind === "folder" ? await copiedFrom(current, name) : null };
    }, width);
    return { folder: parts.join("/"), items, ...(await roomOn(top)) };
  } finally { if (current && current !== top) await current.close(); await top.close(); }
}

/** A small file in a held folder, or null: never through a link, and never a large one. */
async function readSmall(folder, name, limit = 64 * 1024) {
  const handle = await open(folder.at(name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    return info.isFile() && info.size <= limit ? await handle.readFile("utf8") : null;
  } catch { return null; } finally { await handle.close().catch(() => {}); }
}

/** The drive a folder is BoxPilot's copy of (Storage, Copy to another drive), or null. */
async function copiedFrom(folder, name) {
  const inside = await enter(folder, name).catch(() => null);
  if (!inside) return null;
  try {
    const record = JSON.parse(await readSmall(inside, copyRecordName) ?? "null");
    return typeof record?.copyOf === "string" ? record.copyOf.slice(0, 64) : null;
  } catch { return null; } finally { await inside.close(); }
}

/**
 * One item in the trash as its record has it. The record is a file on a drive other computers may
 * write to, so every field is checked, and `from` is null when it does not say where the item was.
 */
export async function readTrashItem(trash, id) {
  const held = await enter(trash, id).catch((error) => { if (goneCodes.has(error.code)) throw error; return null; });
  if (!held) return null;
  try {
    const inside = await enter(held, itemFolder).catch(() => null);
    const names = inside ? (await namesIn(inside, 2).finally(() => inside.close())).names : [];
    if (names.length === 0) return null;
    const partly = await lstat(held.at(emptyingName)).then(() => true, () => false);
    let record = null;
    try { record = JSON.parse(await readSmall(held, partly ? emptyingName : recordName) ?? "null"); } catch { /* the item is listed without it */ }
    const name = names[0].toString("utf8");
    const from = (() => { try { const parts = partsOf(record?.from); return names.length === 1 && parts.length > 0 && parts.at(-1) === name && Buffer.from(name).equals(names[0]) ? parts.join("/") : null; } catch { return null; } })();
    const count = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
    const deletedAt = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}:${id.slice(13, 15)}Z`;
    return {
      id, name, from, deletedAt: Number.isFinite(Date.parse(deletedAt)) ? deletedAt : null,
      kind: ["folder", "file", "link", "other"].includes(record?.kind) ? record.kind : null,
      bytes: count(record?.bytes), files: count(record?.files), finished: record?.finished === true,
      partly,
    };
  } finally { await held.close(); }
}

/** What is in the drive's trash, newest first. */
export async function listTrash(drive, { prove = undefined } = {}) {
  const top = await openDrive(drive, { prove });
  let trash = null;
  try {
    trash = await enter(top, trashName).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    const ids = trash ? (await namesIn(trash)).names.map((raw) => raw.toString("utf8")).filter((name) => trashIdPattern.test(name)).sort().reverse() : [];
    const items = new Array(Math.min(ids.length, trashItemsPerRequest));
    await eachOf(ids.slice(0, trashItemsPerRequest), async (id, index) => { items[index] = await readTrashItem(trash, id); });
    return { items: items.filter(Boolean), left: Math.max(0, ids.length - trashItemsPerRequest), readOnly: drive.readOnly, ...(await roomOn(top)) };
  } finally { if (trash) await trash.close(); await top.close(); }
}
