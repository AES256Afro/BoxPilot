const fixedMountOptionNames = new Set(["async", "compress", "discard", "errors", "lazytime", "noatime", "nodev", "nodiratime", "noexec", "nosuid", "relatime", "ro", "rw", "sync"]);
const fixedDevicePattern = /^\/dev\/(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

function numberOrNull(value) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function counterOrNull(value) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function percentOrNull(value) {
  const parsed = Number.parseInt(String(value ?? "").replace("%", ""), 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function parseJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function flatten(items, parent = null) {
  return (Array.isArray(items) ? items : []).flatMap((item) => [
    { item, parent },
    ...flatten(item?.children, item),
  ]);
}

function sanitizeMountTarget(value) {
  const target = String(value ?? "");
  if (!target.startsWith("/")) return "[unavailable]";
  if (target === "/root" || target.startsWith("/root/")) return "/root/[redacted]";
  if (target.startsWith("/home/")) return "/home/[redacted]";
  if (target.startsWith("/run/user/")) return "/run/user/[redacted]";
  return target.slice(0, 256);
}

function sanitizeMountSource(value) {
  const source = String(value ?? "");
  if (source.length <= 128 && /^\/dev\/(?:mapper\/[a-zA-Z0-9+_.-]+|[a-zA-Z0-9+_.-]+)$/.test(source)) return source;
  if (["tmpfs", "overlay", "none"].includes(source)) return source;
  return "[remote-or-virtual-source]";
}

function mountOptionNames(value) {
  return [...new Set(String(value ?? "").split(",").map((item) => item.split("=", 1)[0]).filter((item) => fixedMountOptionNames.has(item)))].sort();
}

/** The used share a mount is called nearly full at. */
export const mountWarningPercent = 85;

function capacityState(usedPercent) {
  if (usedPercent === null) return "unavailable";
  if (usedPercent >= 95) return "critical";
  if (usedPercent >= mountWarningPercent) return "warning";
  return "healthy";
}

function mountSummary(mounts) {
  return {
    healthy: mounts.filter((item) => item.capacityState === "healthy").length,
    warning: mounts.filter((item) => item.capacityState === "warning").length,
    critical: mounts.filter((item) => item.capacityState === "critical").length,
    unavailable: mounts.filter((item) => item.capacityState === "unavailable").length,
  };
}

function normalizeFilesystemErrorEvidence(value, filesystem) {
  if (filesystem !== "ext4") return { supported: false, state: "unsupported", errorsCount: null, source: null, reason: "unsupported-filesystem" };
  const errorsCount = counterOrNull(value?.errorsCount);
  if (value?.supported !== true || value?.source !== "ext4-sysfs-errors-count" || errorsCount === null) return { supported: true, state: "unavailable", errorsCount: null, source: "ext4-sysfs-errors-count", reason: "counter-unavailable" };
  return { supported: true, state: errorsCount > 0 ? "critical" : "healthy", errorsCount, source: "ext4-sysfs-errors-count", reason: errorsCount > 0 ? "errors-recorded" : "ok" };
}

function filesystemErrorSummary(mounts) {
  return {
    healthy: mounts.filter((item) => item.errorEvidence.state === "healthy").length,
    critical: mounts.filter((item) => item.errorEvidence.state === "critical").length,
    unavailable: mounts.filter((item) => item.errorEvidence.state === "unavailable").length,
    unsupported: mounts.filter((item) => item.errorEvidence.state === "unsupported").length,
  };
}

export function parseMountInventory(output) {
  const parsed = parseJson(output);
  if (!parsed || !Array.isArray(parsed.filesystems)) return { available: false, namespace: "collector", mounts: [], summary: mountSummary([]) };
  const mounts = flatten(parsed.filesystems).map(({ item }) => {
    const usedPercent = percentOrNull(item?.["use%"]);
    const optionNames = mountOptionNames(item?.options);
    return {
      target: sanitizeMountTarget(item?.target),
      source: sanitizeMountSource(item?.source),
      filesystem: typeof item?.fstype === "string" ? item.fstype.slice(0, 32) : "unknown",
      totalBytes: numberOrNull(item?.size),
      usedBytes: numberOrNull(item?.used),
      availableBytes: numberOrNull(item?.avail),
      usedPercent,
      capacityState: capacityState(usedPercent),
      readOnly: optionNames.includes("ro") && !optionNames.includes("rw"),
      optionNames,
    };
  }).slice(0, 128);
  return {
    available: true,
    namespace: "collector",
    mounts,
    summary: mountSummary(mounts),
  };
}

export function normalizeMountEvidence(value, { schemaVersion = null, generatedAt = null, now = () => new Date() } = {}) {
  const generatedTime = typeof generatedAt === "string" ? Date.parse(generatedAt) : Number.NaN;
  const stale = !Number.isFinite(generatedTime) || now().getTime() - generatedTime > 24 * 60 * 60 * 1000 || generatedTime - now().getTime() > 5 * 60 * 1000;
  if (schemaVersion !== 2 || stale || !value || value.namespace !== "host-pid1" || value.available !== true || !Array.isArray(value.mounts)) {
    return { available: false, namespace: "unavailable", mounts: [], summary: mountSummary([]), errors: filesystemErrorSummary([]) };
  }
  const mounts = value.mounts.map((item) => {
    const usedPercent = percentOrNull(item?.usedPercent);
    const optionNames = mountOptionNames(Array.isArray(item?.optionNames) ? item.optionNames.join(",") : "");
    const filesystem = typeof item?.filesystem === "string" ? item.filesystem.slice(0, 32) : "unknown";
    return {
      target: sanitizeMountTarget(item?.target),
      source: sanitizeMountSource(item?.source),
      filesystem,
      totalBytes: numberOrNull(item?.totalBytes),
      usedBytes: numberOrNull(item?.usedBytes),
      availableBytes: numberOrNull(item?.availableBytes),
      usedPercent,
      capacityState: capacityState(usedPercent),
      readOnly: optionNames.includes("ro") && !optionNames.includes("rw"),
      optionNames,
      errorEvidence: normalizeFilesystemErrorEvidence(item?.errorEvidence, filesystem),
    };
  }).slice(0, 128);
  return { available: true, namespace: "host-pid1", mounts, summary: mountSummary(mounts), errors: filesystemErrorSummary(mounts) };
}

export function parseBlockInventory(output) {
  const parsed = parseJson(output);
  if (!parsed || !Array.isArray(parsed.blockdevices)) return { available: false, devices: [] };
  const devices = flatten(parsed.blockdevices).map(({ item, parent }) => ({
    name: typeof item?.name === "string" && /^\/dev\/[a-zA-Z0-9+_./-]+$/.test(item.name) ? item.name.slice(0, 128) : "[unavailable]",
    parent: typeof parent?.name === "string" && /^\/dev\/[a-zA-Z0-9+_./-]+$/.test(parent.name) ? parent.name.slice(0, 128) : null,
    type: typeof item?.type === "string" ? item.type.slice(0, 24) : "unknown",
    filesystem: typeof item?.fstype === "string" ? item.fstype.slice(0, 32) : null,
    sizeBytes: numberOrNull(item?.size),
    mountTargets: (Array.isArray(item?.mountpoints) ? item.mountpoints : []).filter(Boolean).map(sanitizeMountTarget).slice(0, 16),
    rotational: typeof item?.rota === "boolean" ? item.rota : null,
    readOnly: typeof item?.ro === "boolean" ? item.ro : null,
    transport: typeof item?.tran === "string" ? item.tran.slice(0, 24) : null,
    model: typeof item?.model === "string" ? item.model.trim().slice(0, 96) : null,
  })).slice(0, 256);
  return { available: true, devices };
}

/**
 * `usb-bridge-unsupported`: the USB enclosure passes no SMART through, even with -d sat.
 * `asleep`: the disk was in standby, and the scan left it asleep rather than wake it (M36).
 */
const ataFields = Object.freeze(["reallocated", "reportedUncorrectable", "pending", "offlineUncorrectable"]);
const smartReasons = Object.freeze(["ok", "smartctl-read-failed", "unsupported-device", "usb-bridge-unsupported", "asleep"]);
const isoOrNull = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null);

function normalizedSelfTest(value) {
  if (!value || typeof value !== "object") return null;
  const latest = value.latest && typeof value.latest === "object" && ["passed", "failed", "interrupted"].includes(value.latest.result) ? {
    kind: ["short", "long", "other"].includes(value.latest.kind) ? value.latest.kind : "other",
    result: value.latest.result,
    hours: numberOrNull(value.latest.hours),
  } : null;
  const running = value.running && typeof value.running === "object" ? { remainingPercent: percentOrNull(value.running.remainingPercent) } : null;
  return { latest, running };
}

function normalizedSmartDisk(item) {
  const device = typeof item?.device === "string" && fixedDevicePattern.test(item.device) ? item.device : null;
  if (!device) return null;
  return {
    device,
    health: ["healthy", "warning", "critical", "unavailable"].includes(item.health) ? item.health : "unavailable",
    passed: typeof item.passed === "boolean" ? item.passed : null,
    temperatureCelsius: numberOrNull(item.temperatureCelsius),
    powerOnHours: numberOrNull(item.powerOnHours),
    percentageUsed: percentOrNull(item.percentageUsed),
    criticalWarning: numberOrNull(item.criticalWarning),
    mediaErrors: numberOrNull(item.mediaErrors),
    // A SATA disk's bad sectors by kind (ATA attributes 5, 187, 197, 198), which `mediaErrors` sums.
    ataErrors: item.ataErrors && typeof item.ataErrors === "object" ? {
      reallocated: numberOrNull(item.ataErrors.reallocated),
      reportedUncorrectable: numberOrNull(item.ataErrors.reportedUncorrectable),
      pending: numberOrNull(item.ataErrors.pending),
      offlineUncorrectable: numberOrNull(item.ataErrors.offlineUncorrectable),
      // The ones this drive names as something else (an MX500's 197): shown, not read as bad sectors.
      notSectorCounts: Array.isArray(item.ataErrors.notSectorCounts) ? ataFields.filter((field) => item.ataErrors.notSectorCounts.includes(field)) : [],
    } : null,
    unsafeShutdowns: numberOrNull(item.unsafeShutdowns),
    // The drive's latest self-test and whether one is running (M64); null before the scan read it.
    selfTest: normalizedSelfTest(item.selfTest),
    reason: smartReasons.includes(item.reason) ? item.reason : "smartctl-read-failed",
    // How the disk is attached, and whether it answered only when asked through its USB bridge
    // with -d sat. Absent from evidence written before the scanner asked; null then.
    transport: typeof item.transport === "string" && /^[a-z0-9]{1,16}$/.test(item.transport) ? item.transport : null,
    deviceType: ["auto", "sat"].includes(item.deviceType) ? item.deviceType : null,
    // Read by waking it, because the owner allows a weekly read of a disk that sleeps through every check.
    wokenForWeeklyRead: item.wokenForWeeklyRead === true,
    // When this reading was taken; for a disk left asleep, what it said the last time it was read.
    readAt: isoOrNull(item.readAt),
    lastHealth: ["healthy", "warning", "critical"].includes(item.lastHealth) ? item.lastHealth : null,
    lastReadAt: isoOrNull(item.lastReadAt),
  };
}

export function normalizeSmartEvidence(value, { now = () => new Date() } = {}) {
  if (!value || ![1, 2].includes(value.schemaVersion) || !Array.isArray(value.disks) || typeof value.generatedAt !== "string") {
    return { available: false, status: "unavailable", reason: "storage-scan-evidence-missing", generatedAt: null, stale: true, disks: [], summary: { healthy: 0, warning: 0, critical: 0, unavailable: 0 } };
  }
  const generatedTime = Date.parse(value.generatedAt);
  const stale = !Number.isFinite(generatedTime) || now().getTime() - generatedTime > 24 * 60 * 60 * 1000 || generatedTime - now().getTime() > 5 * 60 * 1000;
  const disks = value.disks.map(normalizedSmartDisk).filter(Boolean).slice(0, 16);
  const available = value.available === true && disks.some((item) => item.health !== "unavailable");
  const summary = {
    healthy: disks.filter((item) => item.health === "healthy").length,
    warning: disks.filter((item) => item.health === "warning").length,
    critical: disks.filter((item) => item.health === "critical").length,
    unavailable: disks.filter((item) => item.health === "unavailable").length,
  };
  // A disk behind a USB enclosure that passes no SMART through will never have a reading, and no
  // amount of looking changes that. It is still listed, and still counted as unavailable, but it
  // does not hold the whole reading at "needs a look" forever.
  // A disk left asleep is the same: nothing is wrong with it, it was just not woken to be asked.
  const unexplained = disks.filter((item) => item.health === "unavailable" && !["usb-bridge-unsupported", "asleep"].includes(item.reason)).length;
  return {
    available,
    status: !available ? "unavailable" : stale ? "stale" : summary.critical > 0 ? "critical" : summary.warning > 0 || unexplained > 0 ? "warning" : "healthy",
    reason: available ? (stale ? "storage-scan-evidence-stale" : "fixed-root-scan") : ["smartctl-not-installed", "no-supported-disks", "storage-scan-failed", "disks-asleep"].includes(value.reason) ? value.reason : "storage-scan-unavailable",
    generatedAt: Number.isFinite(generatedTime) ? new Date(generatedTime).toISOString() : null,
    stale,
    disks,
    summary,
    boundary: { mutationPerformed: false, serialsIncluded: false, rawOutputIncluded: false, browserTriggered: false },
  };
}

