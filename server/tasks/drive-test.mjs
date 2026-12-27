import { constants } from "node:fs";
import { access, open, readdir, readFile, realpath } from "node:fs/promises";
import { fixedRun } from "../exec.mjs";
import { exfatFilesAt, extFilesAt } from "./damaged-files.mjs";
import { disksUnder } from "./drive-shutdown.mjs";
import { withDriveUnmounted } from "./storage.mjs";

/**
 * Test a drive BoxPilot mounted for sectors it cannot read, and say which of its errors are current.
 *
 * SMART counts everything a drive ever saw and never says which of it still holds: a drive can carry
 * errors from a year ago and read perfectly, or list no unreadable sector and fail at the next file.
 * So every place that is on record as having failed (the drive's own logs, this server's kernel log)
 * is read again now, and then blocks spread evenly over the whole disk are read, to find damage no
 * record names yet. What failed before and reads now is old; what does not read is current, and the
 * files on it are named.
 *
 * Nothing is written, and the drive is unmounted for it, as for storage.check. That is not only for
 * the reading: with a USB dock, a read that fails can take the commands queued beside it down too,
 * and a write lost that way is a file damaged by the test. Measured on an ASMedia dock (2026-12-27).
 *
 * The drive's own self-test cannot answer this. A disk that already lists unreadable sectors goes
 * back to those first and stops at the first one, whatever range it is asked for.
 */

const smartctl = "/usr/sbin/smartctl";
const lsblk = "/usr/bin/lsblk";
const journalctl = process.env.BOXPILOT_JOURNALCTL_BINARY ?? "/usr/bin/journalctl";
const blockBytes = 1024 * 1024;
const sectorBytes = 4096;
const daysBack = 30;

export const driveTestLimits = Object.freeze({
  /** Blocks read across the disk: at about 15 ms each, half a minute. Damage narrower than 1/2000 of the disk can lie between two. */
  samples: 2000,
  /** Places on record that are read again, newest first. */
  recorded: 48,
  /** Blocks that fail before the test stops: the answer is known, and every try puts a failing disk through its retries. */
  failingBlocks: 8,
  /** Sectors found in one failing block before the rest of it is left alone, for the same reason. */
  sectorsPerBlock: 4,
  /** How long it reads for, whatever it has found. */
  readMs: 8 * 60_000,
  /** A block that took this long was read, but only after the disk tried again and again; one read on the second try counts as one too. */
  slowMs: 1500,
});

const dateOf = (value) => (Number.isFinite(value) ? new Date(value).toISOString() : null);

/**
 * What the drive says about itself, from `smartctl --json=c -x`: the counts, and each place it has on
 * record as unreadable with about when, worked out from its hours counter. Null when it answered nothing.
 */
export function readSmartRecord(output, { now }) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { return null; }
  const table = parsed?.ata_smart_attributes?.table;
  const nvme = parsed?.nvme_smart_health_information_log;
  if (!Array.isArray(table) && !nvme) return null;
  const hours = Number.isFinite(parsed.power_on_time?.hours) ? parsed.power_on_time.hours : null;
  // The hours counter runs only while the drive has power, so this is the latest it can have been.
  const when = (at) => (hours !== null && Number.isFinite(at) && at <= hours ? now.getTime() - (hours - at) * 3_600_000 : null);
  const count = (id, name) => {
    const entry = (table ?? []).find((row) => row?.id === id && name.test(String(row.name ?? "")));
    const printed = /^\s*(\d{1,12})\b/.exec(String(entry?.raw?.string ?? ""));
    return printed ? Number(printed[1]) : null;
  };
  const unit = [512, 4096].includes(parsed.logical_block_size) ? parsed.logical_block_size : 512;
  const recorded = [];
  for (const row of parsed.ata_pending_defects_log?.table ?? []) {
    if (Number.isSafeInteger(row?.lba)) recorded.push({ byte: row.lba * unit, at: when(row.power_on_hours), from: "drive" });
  }
  for (const row of parsed.ata_smart_error_log?.extended?.table ?? []) {
    const registers = row?.completion_registers;
    // Bit 6 of the error register: the medium could not be read. A bad command or an abort is not a place on the disk.
    if (Number.isSafeInteger(registers?.lba) && registers.lba > 0 && (registers.error & 0x40)) recorded.push({ byte: registers.lba * unit, at: when(row.lifetime_hours), from: "drive" });
  }
  return {
    counts: {
      remapped: count(5, /Realloc/i),
      unreadable: count(197, /Pending_Sector/i),
      mediaErrors: Number.isFinite(nvme?.media_errors) ? nvme.media_errors : null,
    },
    recorded,
  };
}

/**
 * What this server's kernel log says about one disk: the reads of it that failed, and the times its
 * USB link was reset or lost. A disk's name moves between boots (sda one day, sdb the next), so a
 * line counts only while the name belonged to a disk of exactly this size. With another disk of the
 * same size here (`onlyOfItsSize` false) that proves nothing, and only the lines since this disk last
 * took its present name count.
 *
 * @param {string} text
 * @param {{ name: string, diskBytes: number, port?: string | null, onlyOfItsSize?: boolean }} disk name as the kernel has it now: sda
 */
export function readKernelRecord(text, { name, diskBytes, port = null, onlyOfItsSize = true }) {
  // One entry each time a disk took a name; a name with no such line in the log has had its disk since before the log begins.
  const attachments = [];
  const current = new Map();
  const attach = (/** @type {string} */ to, /** @type {number | null} */ bytes) => { const entry = { bytes, failed: [] }; attachments.push(entry); current.set(to, entry); return entry; };
  const link = { resets: 0, disconnects: 0, lastAt: null };
  for (const line of String(text ?? "").split("\n")) {
    const parts = /^(\S+)\s+\S+\s+kernel:\s+(.*)$/.exec(line);
    const at = parts ? Date.parse(parts[1]) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    const attached = /\[(sd[a-z]+)\] (\d+) (\d+)-byte logical blocks/.exec(parts[2]);
    if (attached) { attach(attached[1], Number(attached[2]) * Number(attached[3])); continue; }
    // "critical target error" is how a USB dock's garbled answer to a bad sector reads: a medium error under another name.
    const failed = /(?:I\/O|critical (?:medium|target)) error, dev (sd[a-z]+), sector (\d+) op 0x0:\(READ\)/.exec(parts[2]);
    if (failed) { (current.get(failed[1]) ?? attach(failed[1], null)).failed.push({ byte: Number(failed[2]) * 512, at, from: "server" }); continue; }
    const usb = port ? /^usb (\S+): (reset |USB disconnect)/.exec(parts[2]) : null;
    if (usb?.[1] === port) { link[usb[2] === "reset " ? "resets" : "disconnects"] += 1; link.lastAt = at; }
  }
  const now = current.get(name);
  const mine = attachments.filter((entry) => (entry === now && (entry.bytes ?? diskBytes) === diskBytes) || (onlyOfItsSize && entry.bytes === diskBytes));
  return { recorded: mine.flatMap((entry) => entry.failed), link: { ...link, lastAt: dateOf(link.lastAt) } };
}

/**
 * Reads from a disk past the page cache, so what is read is on the disk now and not what Linux kept.
 * Such a read needs its buffer aligned in memory, and Node does not say where a buffer is, so places
 * in one are tried until the kernel takes it. (dd would do it with a shell of its own per read, and
 * the dd of Ubuntu 26.04 refuses an aligned 4 KiB read of a healthy disk with "Invalid input".)
 *
 * @param {string} device
 */
async function openDisk(device) {
  const handle = await open(device, constants.O_RDONLY | constants.O_DIRECT);
  const pool = Buffer.allocUnsafeSlow(blockBytes + sectorBytes);
  let start = null;
  for (let place = 0; place < sectorBytes && start === null; place += 8) {
    try { await handle.read(pool, place, blockBytes, 0); start = place; } catch (error) { if (error.code !== "EINVAL") start = place; }
  }
  if (start === null) { await handle.close(); throw new Error(`${device} could not be read directly`); }
  return {
    /** Whether `length` bytes at `offset` can be read; throws only for what is not the disk's fault. */
    async readable(offset, length) {
      try { await handle.read(pool, start, length, offset); return true; } catch (error) {
        if (["EIO", "EREMOTEIO", "ENODATA", "EILSEQ", "ETIMEDOUT", "EBADE"].includes(error.code)) return false;
        throw new Error(`${device} stopped answering during the test (${error.code}). Check its cable and its power, then test it again.`);
      }
    },
    /** The bytes at `offset`, for reading the filesystem's own tables. */
    async bytes(offset, length) {
      const first = Math.floor(offset / sectorBytes) * sectorBytes;
      const out = [];
      for (let at = first; at < offset + length; at += blockBytes) {
        const want = Math.min(blockBytes, Math.ceil((offset + length - at) / sectorBytes) * sectorBytes);
        const { bytesRead } = await handle.read(pool, start, want, at);
        out.push(Buffer.from(pool.subarray(start, start + bytesRead)));
      }
      return Buffer.concat(out).subarray(offset - first, offset - first + length);
    },
    close: () => handle.close(),
  };
}

/**
 * The places on record, newest first and each once, with the blocks that hold it. A kernel line names
 * where a request began, and the bad sector is somewhere in it, so the block after is read as well.
 */
function recordedPlaces(recorded, diskBytes) {
  const places = new Map();
  for (const entry of [...recorded].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))) {
    const first = Math.floor(entry.byte / blockBytes) * blockBytes;
    const blocks = (entry.from === "server" ? [first, first + blockBytes] : [first]).filter((byte) => byte + blockBytes <= diskBytes);
    const known = places.get(first);
    if (!known && blocks.length) places.set(first, { at: entry.at, blocks });
    else if (known && blocks.length > known.blocks.length) known.blocks = blocks;
  }
  return [...places.values()];
}

/**
 * Read the places on record, then blocks spread over the disk.
 *
 * @param {{ readable: (offset: number, length: number) => Promise<boolean> }} disk
 * @param {{ diskBytes: number, recorded?: any[], limits?: typeof driveTestLimits, clock?: () => number, log?: ((line: string, stream?: string) => void) | null }} options
 */
export async function readSurface(disk, { diskBytes, recorded = [], limits = driveTestLimits, clock = () => performance.now(), log = null }) {
  const places = recordedPlaces(recorded, diskBytes).slice(0, limits.recorded);
  const onRecord = new Set(places.flatMap((place) => place.blocks));
  const last = Math.floor(diskBytes / blockBytes) - 1;
  const samples = Math.min(limits.samples, last + 1);
  const spread = Array.from({ length: samples }, (_value, index) => Math.round((index * last) / Math.max(1, samples - 1)) * blockBytes).filter((byte) => !onRecord.has(byte));
  const order = [...onRecord, ...spread];
  const startedAt = clock();
  const late = () => clock() - startedAt > limits.readMs;
  const answers = new Map();
  const failing = [];
  let good = 0;
  /** Whether the disk still answers at all: with its USB link gone every read fails, and that is no damage. */
  const answersStill = async () => {
    for (const byte of new Set([good, 0, Math.floor(last / 2) * blockBytes])) if (await disk.readable(byte, sectorBytes)) return true;
    return false;
  };
  let stopped = /** @type {null | "damage" | "time"} */ (null);
  let slowBlocks = 0; let failingBlocks = 0;
  for (const [index, byte] of order.entries()) {
    if (late()) { stopped = "time"; break; }
    const began = clock();
    const read = await disk.readable(byte, blockBytes);
    answers.set(byte, read);
    if (read) {
      good = byte;
      if (clock() - began > limits.slowMs) slowBlocks += 1;
    } else {
      if (!await answersStill()) throw new Error("The drive stopped answering during the test, so nothing is known about its sectors. Check its cable and its power, then test it again.");
      const bad = [];
      for (let offset = byte; offset < byte + blockBytes && bad.length < limits.sectorsPerBlock && !late(); offset += sectorBytes) {
        if (!await disk.readable(offset, sectorBytes)) bad.push(offset);
      }
      // Every sector of it read on the second try: a moment's trouble on the link reads the same, so it is not called damage.
      if (!bad.length && !late()) { answers.set(byte, true); slowBlocks += 1; continue; }
      failingBlocks += 1;
      for (const offset of bad.length ? bad : [byte]) failing.push({ byte: offset, onRecord: onRecord.has(byte) });
      log?.(`Cannot read ${bad.length || 1}${bad.length >= limits.sectorsPerBlock ? " or more" : ""} ${bad.length > 1 ? "sectors" : "sector"} at ${(byte / 1e9).toFixed(1)} GB${onRecord.has(byte) ? ", where it failed before" : ", which no record named"}`, "stderr");
      if (failingBlocks >= limits.failingBlocks) { stopped = "damage"; break; }
    }
    if ((index + 1) % 500 === 0) log?.(`Read ${index + 1} of ${order.length} places`, "stdout");
  }
  const old = places.filter((place) => place.blocks.every((byte) => answers.get(byte) === true));
  const dates = old.map((place) => place.at).filter((at) => at !== null);
  return {
    blocksRead: answers.size, sampled: [...answers.keys()].filter((byte) => !onRecord.has(byte)).length, slowBlocks, failingBlocks, stopped, failing,
    recordedPlaces: places.length, oldPlaces: old.length, oldLastAt: dates.length ? Math.max(...dates) : null,
  };
}

/**
 * What the test comes to.
 * - failing: something does not read now, the drive remapped sectors while it was read, or it still lists some it cannot read.
 * - link: everything reads, and the USB link was reset or lost in the last thirty days.
 * - old: everything reads, including every place that failed before.
 * - clean: everything reads, and nothing is on record.
 */
export function driveVerdict({ surface, before = null, after = null, link = null }) {
  const rose = (key) => (Number.isFinite(before?.[key]) && Number.isFinite(after?.[key]) ? after[key] - before[key] : 0);
  if (surface.failing.length || rose("remapped") > 0 || rose("mediaErrors") > 0 || (after?.unreadable ?? 0) > 0) return "failing";
  if ((link?.resets ?? 0) + (link?.disconnects ?? 0) > 0) return "link";
  return surface.oldPlaces > 0 ? "old" : "clean";
}

/** The USB port a disk hangs off (4-2), from its place in sysfs; null for one that is not on USB. */
const usbPortOf = (sysfsPath) => /\/(\d+-[\d.]+):\d+\.\d+\//.exec(String(sysfsPath ?? ""))?.[1] ?? null;

const defaultFiles = {
  readFile,
  readable: (/** @type {string} */ target) => readdir(target).then(() => true, () => false),
  exists: (/** @type {string} */ file) => access(file).then(() => true, () => false),
  realpath: (/** @type {string} */ target) => realpath(target).catch(() => null),
};
const pause = (/** @type {number} */ ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * @param {{ name?: string }} [parameters]
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: any, sleep?: (ms: number) => Promise<any>, processes?: any,
 *   now?: () => Date, clock?: () => number, limits?: typeof driveTestLimits, openDevice?: typeof openDisk }} [dependencies]
 */
export async function storageTestDrive({ name } = {}, { run = fixedRun, log = null, files = defaultFiles, sleep = pause, processes = undefined, now = () => new Date(), clock = () => performance.now(), limits = driveTestLimits, openDevice = openDisk } = {}) {
  const numberIn = async (file) => { const value = Number(String(await files.readFile(file, "utf8").catch(() => "")).trim() || Number.NaN); return Number.isSafeInteger(value) ? value : null; };
  const done = await withDriveUnmounted(name, {
    verb: "test",
    purpose: "for the test",
    prepare: async ({ mountpoint, device }) => {
      const disks = await disksUnder(run, device);
      if (disks.length !== 1) throw new Error(`${mountpoint} is ${disks.length ? "spread over several disks" : "not on a disk of its own"}, so it cannot be tested this way; nothing was stopped or unmounted`);
      const [disk] = disks;
      const listed = await run(lsblk, ["-dnbpo", "NAME,SIZE"], { timeout: 15_000 });
      const sizes = new Map((listed.ok ? listed.stdout.split("\n") : []).map((line) => line.trim().split(/\s+/)).filter((row) => row.length === 2).map(([path, bytes]) => [path, Number(bytes)]));
      const diskBytes = sizes.get(disk);
      if (!Number.isSafeInteger(diskBytes) || diskBytes < blockBytes) throw new Error(`The size of ${disk} could not be read; nothing was stopped or unmounted`);
      const onlyOfItsSize = [...sizes.values()].filter((bytes) => bytes === diskBytes).length === 1;
      // Where the filesystem begins on the disk. A volume inside LVM or encryption has no single answer, so its files are not named.
      const start = device === disk ? 0 : await numberIn(`/sys/class/block/${device.slice(5)}/start`);
      return { disk, diskBytes, onlyOfItsSize, startsAt: start === null ? null : start * 512, port: usbPortOf(await files.realpath(`/sys/block/${disk.slice(5)}/device`)), hasSmartctl: await files.exists(smartctl) };
    },
    work: async ({ device, fstype, prepared }) => {
      const { disk, diskBytes, onlyOfItsSize, startsAt, port, hasSmartctl } = prepared;
      const smart = async () => {
        if (!hasSmartctl) return null;
        for (const type of [[], ["-d", "sat"]]) {
          const answer = readSmartRecord((await run(smartctl, ["--json=c", "-x", ...type, disk], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout, { now: now() });
          if (answer) return answer;
        }
        return null;
      };
      const before = await smart();
      // Not `journalctl -k`, which is this boot only: the errors worth asking about are often from before a restart.
      const journal = await run(journalctl, ["_TRANSPORT=kernel", "--since", `-${daysBack}days`, "-o", "short-iso", "--no-pager", "-g", "logical blocks|error, dev sd|usb [0-9.-]+: (reset|USB disconnect)"], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      const kernel = readKernelRecord(journal.stdout, { name: disk.slice(5), diskBytes, port, onlyOfItsSize });
      const recorded = [...(before?.recorded ?? []), ...kernel.recorded];
      log?.(recorded.length ? `${disk} has ${recorded.length} failed reads on record; reading those places again, then ${limits.samples} spread over the disk` : `${disk} has no failed read on record; reading ${limits.samples} places spread over it`, "stdout");

      const opened = await openDevice(disk);
      try {
        const surface = await readSurface(opened, { diskBytes, recorded, limits, clock, log });
        const after = await smart();
        let located = { found: surface.failing.map(({ byte }) => ({ offset: byte, path: null, use: "unknown" })), complete: false };
        const inside = surface.failing.filter(({ byte }) => startsAt !== null && byte >= startsAt);
        if (inside.length) {
          const offsets = inside.map(({ byte }) => byte - startsAt);
          log?.("Looking up which files are on the sectors that do not read", "stdout");
          located = fstype === "exfat" ? await exfatFilesAt(offsets, { read: (offset, length) => opened.bytes(startsAt + offset, length), clock })
            : /^ext[234]$/.test(fstype) ? await extFilesAt(offsets, { device, run })
              : { found: offsets.map((offset) => ({ offset, path: null, use: "unknown" })), complete: false };
          located.found = located.found.map((entry) => ({ ...entry, offset: entry.offset + startsAt }));
        }
        return { disk, diskBytes, surface, before: before?.counts ?? null, after: after?.counts ?? null, link: kernel.link, located, smartRead: before !== null };
      } finally { await opened.close(); }
    },
  }, { run, log, files, sleep, processes });

  const { mountpoint, outcome } = done;
  const { disk, diskBytes, surface, before, after, link, located, smartRead } = outcome;
  const verdict = driveVerdict({ surface, before, after, link });
  const damaged = [...new Set(located.found.filter((entry) => entry.path).map((entry) => entry.path))];
  const words = {
    failing: `${mountpoint} is failing: ${surface.failing.length ? `${surface.failing.length}${surface.stopped === "damage" ? " or more" : ""} ${surface.failing.length === 1 ? "sector does" : "sectors do"} not read now`
      : (after?.unreadable ?? 0) > 0 ? `it lists ${after.unreadable} it cannot read, in places this test did not reach` : "it found more bad sectors while it was read"}`,
    link: `${mountpoint} reads everywhere it was tested, but its USB connection was reset or lost ${link.resets + link.disconnects} time${link.resets + link.disconnects === 1 ? "" : "s"} in ${daysBack} days`,
    old: `${mountpoint} reads everywhere it was tested, including ${surface.oldPlaces === 1 ? "the place" : `the ${surface.oldPlaces} places`} that failed before`,
    clean: `${mountpoint} reads everywhere it was tested`,
  };
  log?.(words[verdict], verdict === "failing" ? "stderr" : "stdout");
  for (const path of damaged) log?.(`Damaged: ${mountpoint}${path}`, "stderr");
  return {
    tested: true, name, mountpoint, disk, diskBytes, verdict, testedAt: now().toISOString(),
    blocksRead: surface.blocksRead, sampled: surface.sampled, bytesRead: surface.blocksRead * blockBytes, slowBlocks: surface.slowBlocks, stopped: surface.stopped,
    failingSectors: surface.failing.length, newlyFound: surface.failing.filter((entry) => !entry.onRecord).length,
    oldPlaces: surface.oldPlaces, oldLastAt: dateOf(surface.oldLastAt ?? Number.NaN),
    damagedFiles: damaged, damagedFilesystem: located.found.some((entry) => entry.use === "filesystem"), filesComplete: located.complete || surface.failing.length === 0,
    smartRead, before, after, link,
    restarted: done.restarted, restartFailed: done.restartFailed,
  };
}
