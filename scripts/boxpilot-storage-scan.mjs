#!/usr/bin/env node
import { execFile as execFileCallback } from "node:child_process";
import { access, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseMountInventory } from "../server/storage-evidence.mjs";

const execFile = promisify(execFileCallback);
const fixedDevicePattern = /^\/dev\/(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
const defaultOutputPath = "/var/lib/boxpilot/storage-health.json";
const defaultSmartctl = "/usr/sbin/smartctl";
const defaultLsblk = "/usr/bin/lsblk";
const defaultFindmnt = "/usr/bin/findmnt";
const fixedFilesystemSourcePattern = /^\/dev\/(?:mapper\/[a-zA-Z0-9+_.-]+|[a-zA-Z0-9+_.-]+)$/;
const fixedKernelNamePattern = /^[a-zA-Z0-9+_.-]{1,64}$/;
const fixedTransportPattern = /^[a-z0-9]{1,16}$/;

async function fixedRun(binary, args, { timeout = 30000 } = {}) {
  try {
    const result = await execFile(binary, args, { timeout, maxBuffer: 1024 * 1024, encoding: "utf8", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" } });
    return { ok: true, stdout: result.stdout.trim() };
  } catch (error) {
    return { ok: false, stdout: typeof error.stdout === "string" ? error.stdout.trim() : "" };
  }
}

function safeNumber(value) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function safeCounter(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseDisks(value) {
  try {
    const parsed = JSON.parse(value);
    return (Array.isArray(parsed.blockdevices) ? parsed.blockdevices : [])
      .filter((item) => item?.type === "disk" && typeof item.name === "string" && fixedDevicePattern.test(item.name))
      .map((item) => ({ device: item.name, transport: typeof item.tran === "string" && fixedTransportPattern.test(item.tran) ? item.tran : null }))
      .slice(0, 16);
  } catch {
    return [];
  }
}

function filesystemErrorSummary(mounts) {
  return {
    healthy: mounts.filter((item) => item.errorEvidence?.state === "healthy").length,
    critical: mounts.filter((item) => item.errorEvidence?.state === "critical").length,
    unavailable: mounts.filter((item) => item.errorEvidence?.state === "unavailable").length,
    unsupported: mounts.filter((item) => item.errorEvidence?.state === "unsupported").length,
  };
}

export async function collectFilesystemErrors(filesystems, { run = fixedRun, loadFile = readFile, lsblkBinary = defaultLsblk } = {}) {
  if (!filesystems?.available || !Array.isArray(filesystems.mounts)) return { ...filesystems, errors: filesystemErrorSummary([]) };
  const cache = new Map();
  async function inspectExt4(source) {
    if (source.length > 128 || !fixedFilesystemSourcePattern.test(source)) return { supported: true, state: "unavailable", errorsCount: null, source: "ext4-sysfs-errors-count", reason: "local-device-unavailable" };
    if (!cache.has(source)) {
      cache.set(source, (async () => {
        const lookup = await run(lsblkBinary, ["--noheadings", "--nodeps", "--output", "KNAME", source], { timeout: 10000 });
        const names = lookup.ok ? lookup.stdout.split("\n").map((item) => item.trim()).filter(Boolean) : [];
        const kernelName = names.length === 1 && fixedKernelNamePattern.test(names[0]) ? names[0] : null;
        if (!kernelName) return { supported: true, state: "unavailable", errorsCount: null, source: "ext4-sysfs-errors-count", reason: "kernel-device-unavailable" };
        let counter = null;
        try { counter = safeCounter((await loadFile(`/sys/fs/ext4/${kernelName}/errors_count`, "utf8")).trim()); } catch { counter = null; }
        if (counter === null) return { supported: true, state: "unavailable", errorsCount: null, source: "ext4-sysfs-errors-count", reason: "counter-unavailable" };
        return { supported: true, state: counter > 0 ? "critical" : "healthy", errorsCount: counter, source: "ext4-sysfs-errors-count", reason: counter > 0 ? "errors-recorded" : "ok" };
      })());
    }
    return cache.get(source);
  }
  const mounts = [];
  for (const mount of filesystems.mounts.slice(0, 128)) {
    const errorEvidence = mount.filesystem === "ext4"
      ? await inspectExt4(mount.source)
      : { supported: false, state: "unsupported", errorsCount: null, source: null, reason: "unsupported-filesystem" };
    mounts.push({ ...mount, errorEvidence });
  }
  return { ...filesystems, mounts, errors: filesystemErrorSummary(mounts) };
}

/**
 * Every read asks smartctl to leave a sleeping disk alone (M36): `-n standby` answers "Device is in
 * STANDBY mode" instead of spinning it up, which a check every six hours otherwise did to every
 * idle drive. NVMe ignores it; nothing else about the read changes.
 */
export const smartReadArgs = Object.freeze(["--json=c", "--all", "-n", "standby"]);

/** The same read, allowed to spin a sleeping disk up: the owner's weekly read (wakeAfterMs). */
export const wakingReadArgs = Object.freeze(["--json=c", "--all"]);

/** How long a disk may sleep through every check before the owner's weekly read wakes it. */
export const wakeAfterMs = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether the owner turned the weekly read on (Storage → Drives, the `storageWeeklyWake` setting).
 * Read straight from the database, read-only, the way the job-log cleanup reads it: this scan opens
 * no state store and runs no migration. Off when the database or the setting cannot be read.
 */
export function weeklyWakeEnabled(databasePath = process.env.BOXPILOT_CONTROLLER_DATABASE ?? path.join(process.env.BOXPILOT_STATE_DIRECTORY ?? "/var/lib/boxpilot", "boxpilot.sqlite3")) {
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const row = database.prepare("SELECT value_json FROM settings WHERE key = 'storageWeeklyWake'").get();
    return JSON.parse(String(row?.value_json ?? "null"))?.enabled === true;
  } catch {
    return false;
  } finally {
    database?.close();
  }
}

/** When a disk was last read awake, from the evidence this scan replaces; null when never. */
export function lastReadAwake(previous, device) {
  const disk = (Array.isArray(previous?.disks) ? previous.disks : []).find((entry) => entry?.device === device);
  const at = disk?.reason === "asleep" ? disk.lastReadAt : disk?.readAt ?? null;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null;
}

/** When the weekly read last tried to wake a disk, whether or not the drive answered; null when never. */
export function lastWakeTry(previous, device) {
  const at = (Array.isArray(previous?.disks) ? previous.disks : []).find((entry) => entry?.device === device)?.wakeTriedAt;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null;
}

/**
 * Whether a week has passed since `at`. A time ahead of the clock (written while it ran fast, then
 * corrected) counts as passed: otherwise the read would stay off until the clock caught up.
 */
export function weekPassed(at, nowMs) {
  if (at === null) return true;
  const then = Date.parse(at);
  return then > nowMs || nowMs - then >= wakeAfterMs;
}

/** smartctl skipped the disk because it was asleep (standby or sleep), which says nothing about its health. */
export function diskAsleep(output) {
  return smartctlMessages(output).some((line) => /Device is in [A-Z_ ]*(?:STANDBY|SLEEP)[A-Z_ ]* mode/i.test(line));
}

/**
 * What each of the four attributes is called when it means what we read it as. smartctl names an
 * attribute from its drive database, so a vendor that reuses an id for something else shows under
 * another name: a Crucial MX500's 197 is `Current_Pending_ECC_Cnt`, which its firmware flips between
 * 0 and 1 on a healthy drive, not a count of sectors waiting to be remapped.
 */
const ataAttributes = Object.freeze({
  reallocated: { id: 5, name: /Realloc/i },
  reportedUncorrectable: { id: 187, name: /Uncorrect/i },
  pending: { id: 197, name: /Pending_Sector/i },
  offlineUncorrectable: { id: 198, name: /Uncorrect/i },
});

/**
 * The bad-sector counts of a SATA disk (or one behind a USB-SATA bridge), from smartctl's
 * `ata_smart_attributes` table: 5 Reallocated_Sector_Ct, 187 Reported_Uncorrect, 197
 * Current_Pending_Sector and 198 Offline_Uncorrectable, each as its raw count. Null when the disk
 * reports none of the four (an NVMe drive, or a bridge that passes only pass/fail through).
 *
 * The raw count is the leading number of `raw.string`: a few vendors pack other figures into the
 * high bytes of `raw.value`, and smartctl's printed form already separates them ("8 (0 2)").
 * `notSectorCounts` names the ones the drive calls something else: kept, so the breakdown shows
 * what the drive said, but neither summed into its error count nor read as failing sectors.
 */
function ataErrorCounts(parsed) {
  const table = Array.isArray(parsed?.ata_smart_attributes?.table) ? parsed.ata_smart_attributes.table.slice(0, 256) : [];
  const counts = {};
  const notSectorCounts = [];
  for (const [field, { id, name }] of Object.entries(ataAttributes)) {
    const entry = table.find((item) => item?.id === id);
    if (!entry) { counts[field] = null; continue; }
    const printed = /^\s*(\d{1,12})\b/.exec(String(entry.raw?.string ?? ""));
    counts[field] = printed ? safeNumber(printed[1]) : safeNumber(entry.raw?.value);
    if (typeof entry.name === "string" && entry.name && !name.test(entry.name)) notSectorCounts.push(field);
  }
  return Object.values(counts).some((value) => value !== null) ? { ...counts, notSectorCounts } : null;
}

/** A count of the breakdown that means bad sectors on this drive, or 0 where it means something else or is unknown. */
const sectorCount = (ata, field) => (ata && !(Array.isArray(ata.notSectorCounts) && ata.notSectorCounts.includes(field)) && Number.isFinite(ata[field]) ? ata[field] : 0);

/**
 * Sectors the disk could not read and has not remapped: pending (197) or offline uncorrectable (198).
 * The two list the same sectors, 198 only those its own scan has been over, so the larger is the count.
 */
function unreadableSectors(ata) {
  return Math.max(sectorCount(ata, "pending"), sectorCount(ata, "offlineUncorrectable"));
}

/**
 * Whether the reading this one replaces saw unreadable sectors too. One reading is not enough to
 * call a disk failing on them: a firmware that flips a count for one scan would otherwise raise the
 * high-priority alert at every flip. A disk asleep at that reading counts by what it said when last
 * read awake: critical, or the first sight of such sectors, which a disk that sleeps between scans
 * was never held to (B1: it read healthy at every scan).
 */
function unreadableBefore(before, device) {
  if (!before || typeof before !== "object" || before.device !== device) return false;
  if (before.reason === "asleep") return before.lastHealth === "critical" || before.lastUnreadable === true;
  return unreadableSectors(before.ataErrors) > 0;
}

/**
 * @param {string} device
 * @param {string} output smartctl's JSON
 * @param {{ before?: any }} [options] this disk's entry in the evidence the scan replaces
 */
/**
 * The disk's latest self-test (M64), from the log smartctl --all reads: SATA's standard log or
 * NVMe's, whichever the drive keeps, and whether one is running now. `result` is passed, failed or
 * interrupted (aborted, or cut short by a reset or the drive's power going). `hours` is the
 * drive's power-on hours when it ran, all either log records of when.
 */
function parseSelfTest(parsed) {
  const kindOf = (text) => (/short/i.test(text) ? "short" : /extended|long/i.test(text) ? "long" : "other");
  const ata = parsed?.ata_smart_self_test_log?.standard?.table?.[0];
  const nvme = parsed?.nvme_self_test_log?.table?.[0];
  let latest = null;
  if (ata && typeof ata === "object") {
    const passed = ata.status?.passed;
    latest = { kind: kindOf(String(ata.type?.string ?? "")), result: passed === true ? "passed" : passed === false ? "failed" : "interrupted", hours: safeNumber(ata.lifetime_hours) };
  } else if (nvme && typeof nvme === "object") {
    // NVMe result codes: 0 completed without error; 1 to 4 and 8 aborted; 5 to 7 failed; 15 unused.
    const code = safeNumber(nvme.self_test_result?.value);
    if (code !== null && code !== 15) latest = { kind: kindOf(String(nvme.self_test_code?.string ?? "")), result: code === 0 ? "passed" : [5, 6, 7].includes(code) ? "failed" : "interrupted", hours: safeNumber(nvme.power_on_hours) };
  }
  // SATA says a test in progress as status 241 to 249 with the share still to read; NVMe as a
  // current operation other than 0, with a completion percentage.
  const ataNow = parsed?.ata_smart_data?.self_test?.status;
  const ataRunning = safeNumber(ataNow?.value) !== null && ataNow.value >= 241 && ataNow.value <= 249;
  const nvmeRunning = (safeNumber(parsed?.nvme_self_test_log?.current_self_test_operation?.value) ?? 0) > 0;
  const remaining = ataRunning ? safeNumber(ataNow.remaining_percent) : nvmeRunning ? (() => { const done = safeNumber(parsed.nvme_self_test_log.current_self_test_completion_percent); return done === null ? null : 100 - done; })() : null;
  return { latest, running: ataRunning || nvmeRunning ? { remainingPercent: remaining } : null };
}

export function parseSmartctlEvidence(device, output, { before = null } = {}) {
  let parsed;
  try { parsed = JSON.parse(output); } catch {
    return { device, health: "unavailable", passed: null, temperatureCelsius: null, powerOnHours: null, percentageUsed: null, criticalWarning: null, mediaErrors: null, ataErrors: null, unsafeShutdowns: null, reason: "smartctl-read-failed" };
  }
  if (diskAsleep(output)) {
    return { device, health: "unavailable", passed: null, temperatureCelsius: null, powerOnHours: null, percentageUsed: null, criticalWarning: null, mediaErrors: null, ataErrors: null, unsafeShutdowns: null, reason: "asleep" };
  }
  const passed = typeof parsed.smart_status?.passed === "boolean" ? parsed.smart_status.passed : null;
  const temperatureCelsius = safeNumber(parsed.temperature?.current ?? parsed.nvme_smart_health_information_log?.temperature);
  const powerOnHours = safeNumber(parsed.power_on_time?.hours);
  const percentageUsed = safeNumber(parsed.nvme_smart_health_information_log?.percentage_used);
  const criticalWarning = safeNumber(parsed.nvme_smart_health_information_log?.critical_warning);
  const nvmeMediaErrors = safeNumber(parsed.nvme_smart_health_information_log?.media_errors);
  const ataErrors = ataErrorCounts(parsed);
  // One error count a drive of either kind is trended and charted by (server/smart-trends.mjs): an
  // NVMe drive's media errors, or a SATA disk's bad sectors, remapped, pending and unreadable.
  // A count the drive gives another meaning (notSectorCounts) stays out: an MX500's flipping 197 would
  // otherwise read as errors that climb.
  const mediaErrors = nvmeMediaErrors ?? (ataErrors ? sectorCount(ataErrors, "reallocated") + sectorCount(ataErrors, "reportedUncorrectable") + unreadableSectors(ataErrors) : null);
  const unsafeShutdowns = safeNumber(parsed.nvme_smart_health_information_log?.unsafe_shutdowns);
  // Sectors the disk could not read and has not remapped (pending, offline uncorrectable) are data
  // already lost or about to be; the overall pass/fail flips much later. They fail the disk once two
  // readings in a row show them. Remapped sectors (5) and reported-uncorrectable errors (187) are not
  // on their own a failure, since plenty of old disks carry a few for years: those count when they
  // climb, through the trend (server/smart-trends.mjs).
  const unreadable = unreadableSectors(ataErrors) > 0 && unreadableBefore(before, device);
  // A drive whose own latest self-test failed has found a place it cannot read: that is the drive
  // saying it is failing, earlier than the overall pass/fail does.
  const selfTest = parseSelfTest(parsed);
  const critical = passed === false || (criticalWarning !== null && criticalWarning > 0) || (nvmeMediaErrors !== null && nvmeMediaErrors > 0) || unreadable || selfTest.latest?.result === "failed";
  const warning = (temperatureCelsius !== null && temperatureCelsius >= 70) || (percentageUsed !== null && percentageUsed >= 90);
  const readable = passed !== null || [temperatureCelsius, powerOnHours, percentageUsed, criticalWarning, mediaErrors, unsafeShutdowns].some((item) => item !== null);
  return {
    device,
    health: !readable ? "unavailable" : critical ? "critical" : warning ? "warning" : "healthy",
    passed,
    temperatureCelsius,
    powerOnHours,
    percentageUsed,
    criticalWarning,
    mediaErrors,
    ataErrors,
    unsafeShutdowns,
    selfTest,
    reason: readable ? "ok" : "unsupported-device",
  };
}

/** The lines smartctl wrote about why it could not read a device, from its JSON `messages`. */
function smartctlMessages(output) {
  try {
    const messages = JSON.parse(output)?.smartctl?.messages;
    return Array.isArray(messages) ? messages.slice(0, 16).map((entry) => String(entry?.string ?? "").slice(0, 256)) : [];
  } catch {
    return [];
  }
}

/** smartctl did not know the USB bridge in front of this disk and asked to be told the device type. */
export function usbBridgeUnrecognized(output) {
  return smartctlMessages(output).some((line) => /Unknown USB bridge|specify device type with the -d option/i.test(line));
}

/** smartctl could not open the device at all, which says nothing about what the bridge passes through. */
function deviceOpenFailed(output) {
  return smartctlMessages(output).some((line) => /open device: .* failed|No such device|Permission denied/i.test(line));
}

/**
 * Whether a disk that did not answer is worth asking once more with `-d sat`.
 *
 * smartctl recognises many USB-SATA bridges by their USB id and speaks SAT (ATA commands wrapped in
 * SCSI) to them on its own. One it does not recognise answers "Unknown USB bridge" and nothing
 * else, and plenty of those pass ATA commands through perfectly well when asked. Only USB disks are
 * asked again: an internal disk that did not answer has no bridge to blame.
 */
export function needsSatRetry(transport, directOutput) {
  if (transport !== "usb" && !usbBridgeUnrecognized(directOutput)) return false;
  // Asleep is an answer: the bridge passed the power check through, and asking again would wake it.
  if (diskAsleep(directOutput)) return false;
  return parseSmartctlEvidence("", directOutput).health === "unavailable";
}

/**
 * One disk's SMART evidence from the reading as smartctl chose to do it and, for a USB disk that
 * did not answer, the second reading through `-d sat`. Both are reads; nothing is enabled or
 * written on the drive. A USB disk that answers neither way sits behind a bridge that does not pass
 * SMART through, and is recorded as exactly that: a limit of the enclosure, not a failed reading.
 */
export function smartEvidenceFor(device, { transport = null, direct = "", sat = null, before = null } = {}) {
  const onUsb = transport === "usb" || usbBridgeUnrecognized(direct);
  const first = { ...parseSmartctlEvidence(device, direct, { before }), transport: onUsb ? "usb" : transport, deviceType: "auto" };
  if (first.health !== "unavailable" || !onUsb || sat === null) return first;
  const second = parseSmartctlEvidence(device, sat, { before });
  if (second.health !== "unavailable" || second.reason === "asleep") return { ...second, transport: "usb", deviceType: "sat" };
  return { ...first, deviceType: "sat", reason: deviceOpenFailed(direct) || deviceOpenFailed(sat) ? "smartctl-read-failed" : "usb-bridge-unsupported" };
}

export function createStorageScanner({
  run = fixedRun,
  checkAccess = access,
  now = () => new Date(),
  smartctlBinary = defaultSmartctl,
  lsblkBinary = defaultLsblk,
  findmntBinary = defaultFindmnt,
  loadFile = readFile,
} = {}) {
  /**
   * `wake`: whether the owner allows waking a disk that has slept through every check for a week,
   * and the evidence this scan replaces, which says when each disk was last read awake.
   */
  async function scan({ wake = false, previous = null } = {}) {
    const mountResult = await run(findmntBinary, ["--json", "--bytes", "--real", "--tab-file", "/proc/1/mountinfo", "--output", "TARGET,SOURCE,FSTYPE,SIZE,USED,AVAIL,USE%,OPTIONS"], { timeout: 10000 });
    let filesystems = parseMountInventory(mountResult.ok ? mountResult.stdout : "");
    filesystems.namespace = mountResult.ok ? "host-pid1" : "unavailable";
    filesystems = await collectFilesystemErrors(filesystems, { run, loadFile, lsblkBinary });
    try {
      await checkAccess(smartctlBinary);
    } catch {
      return { schemaVersion: 2, generatedAt: now().toISOString(), available: false, reason: "smartctl-not-installed", filesystems, disks: [], boundary: { mutationPerformed: false, serialsIncluded: false, rawOutputIncluded: false, browserTriggered: false, filesystemCheckTriggered: false } };
    }
    const deviceResult = await run(lsblkBinary, ["--json", "--paths", "--nodeps", "--output", "NAME,TYPE,TRAN"], { timeout: 10000 });
    const devices = deviceResult.ok ? parseDisks(deviceResult.stdout) : [];
    if (devices.length === 0) return { schemaVersion: 2, generatedAt: now().toISOString(), available: false, reason: "no-supported-disks", filesystems, disks: [], boundary: { mutationPerformed: false, serialsIncluded: false, rawOutputIncluded: false, browserTriggered: false, filesystemCheckTriggered: false } };
    const disks = [];
    for (const { device, transport } of devices) {
      const direct = await run(smartctlBinary, [...smartReadArgs, device], { timeout: 30000 });
      const sat = needsSatRetry(transport, direct.stdout) ? await run(smartctlBinary, [...smartReadArgs, "-d", "sat", device], { timeout: 30000 }) : null;
      const before = (Array.isArray(previous?.disks) ? previous.disks : []).find((entry) => entry?.device === device) ?? null;
      let reading = smartEvidenceFor(device, { transport, direct: direct.stdout, sat: sat ? sat.stdout : null, before });
      // Asleep at every check for a week, and the owner allows it: read once more, letting it spin up.
      // A wake that did not get a reading (the drive took too long, or answered nothing usable) counts
      // too, so a drive that never answers is tried once a week, not at every scan.
      const nowMs = now().getTime();
      if (wake && reading.reason === "asleep" && weekPassed(lastReadAwake(previous, device), nowMs) && weekPassed(lastWakeTry(previous, device), nowMs)) {
        const viaSat = reading.deviceType === "sat";
        const woken = await run(smartctlBinary, [...wakingReadArgs, ...(viaSat ? ["-d", "sat"] : []), device], { timeout: 60000 });
        const awake = viaSat
          ? { ...parseSmartctlEvidence(device, woken.stdout, { before }), transport: "usb", deviceType: "sat" }
          : smartEvidenceFor(device, { transport, direct: woken.stdout, sat: null, before });
        reading = awake.health !== "unavailable" ? { ...awake, wokenForWeeklyRead: true } : reading;
        reading = { ...reading, wakeTriedAt: now().toISOString() };
      }
      disks.push(reading.health === "unavailable" ? reading : { ...reading, readAt: now().toISOString() });
    }
    const read = disks.some((item) => item.health !== "unavailable");
    // Every disk that was not read was asleep: not a failed scan, just a quiet server.
    const allAsleep = !read && disks.every((item) => item.reason === "asleep");
    return { schemaVersion: 2, generatedAt: now().toISOString(), available: read, reason: read ? "fixed-root-scan" : allAsleep ? "disks-asleep" : "storage-scan-failed", filesystems, disks, boundary: { mutationPerformed: false, serialsIncluded: false, rawOutputIncluded: false, browserTriggered: false, filesystemCheckTriggered: false } };
  }
  return { scan };
}

/**
 * A disk that was asleep keeps what it last said (M36): its health and when it was read, from the
 * evidence this scan replaces, so a drive that sleeps through every check is not reported as never
 * read, and one that was failing is not reported as fixed. Its other figures are not carried: they
 * were true then, not now.
 */
export function carryLastReadings(evidence, previous) {
  const before = new Map((Array.isArray(previous?.disks) ? previous.disks : []).map((disk) => [disk?.device, disk]));
  const disks = (evidence.disks ?? []).map((disk) => {
    const last = before.get(disk.device);
    // When the weekly read last tried this disk stays until it tries again.
    if (!disk.wakeTriedAt && typeof last?.wakeTriedAt === "string") disk = { ...disk, wakeTriedAt: last.wakeTriedAt };
    if (disk.reason !== "asleep") return disk;
    if (!last) return disk;
    const health = last.reason === "asleep" ? last.lastHealth : last.health;
    const readAt = last.reason === "asleep" ? last.lastReadAt : last.readAt ?? previous.generatedAt;
    if (!["healthy", "warning", "critical"].includes(health) || typeof readAt !== "string") return disk;
    const unreadable = last.reason === "asleep" ? last.lastUnreadable === true : unreadableSectors(last.ataErrors) > 0;
    return { ...disk, lastHealth: health, lastReadAt: readAt, ...(unreadable ? { lastUnreadable: true } : {}) };
  });
  return { ...evidence, disks };
}

export async function writeStorageEvidence({ outputPath = process.env.BOXPILOT_STORAGE_HEALTH_PATH ?? defaultOutputPath, stateDirectory = process.env.BOXPILOT_STATE_DIRECTORY ?? "/var/lib/boxpilot", scanner = createStorageScanner(), wake = () => weeklyWakeEnabled() } = {}) {
  const resolved = path.resolve(outputPath);
  const resolvedStateDirectory = path.resolve(stateDirectory);
  if (resolved !== path.join(resolvedStateDirectory, "storage-health.json")) throw new Error("Storage evidence path must remain the fixed file in the BoxPilot state directory");
  const partial = `${resolved}.partial`;
  const previous = await readFile(resolved, "utf8").then(JSON.parse).catch(() => null);
  const evidence = carryLastReadings(await scanner.scan({ wake: wake(), previous }), previous);
  await mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  await writeFile(partial, `${JSON.stringify(evidence)}\n`, { encoding: "utf8", mode: 0o640 });
  await rename(partial, resolved);
  await chmod(resolved, 0o640);
  return evidence;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  writeStorageEvidence().then((evidence) => {
    process.stdout.write(`BoxPilot storage evidence: ${evidence.available ? "available" : evidence.reason}\n`);
  }).catch((error) => {
    process.stderr.write(`BoxPilot storage evidence failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

