import { readdir, readFile, readlink, rename, unlink } from "node:fs/promises";
import { writeFileDurably as writeFile } from "../durable-file.mjs";
import { mountpointFor } from "../backup-mount.mjs";
import { fixedRun } from "../exec.mjs";
import { bindHolds, containersBoundTo, deviceFor, exfatVolumeFlags, hostMountAt, managedDrive, parseManagedFstab, processesUsing, readBootSector, sharesOnMount, smbConnections, unmountFromHost, withDockerOrder } from "./storage.mjs";
import { smbConfPath } from "./samba.mjs";
import { writeKernelSetting } from "./sysfs.mjs";
import { startMountUnit } from "./mount-agreement.mjs";

/**
 * Drives and shutdowns (M26): giving existing drive entries the Docker ordering new ones get, the
 * steps BoxPilot's own reboot takes before it reboots, and what each drive's filesystem says
 * about how it was last unmounted.
 *
 * Root-side, run by scripts/boxpilot-run.mjs inside boxpilot-run@.service. That unit has
 * PrivateTmp=, which gives it a mount namespace of its own whose unmounts do not reach the host,
 * so a drive is unmounted with unmountFromHost (umount -N /proc/1/ns/mnt) and everything about
 * what is mounted is asked of PID 1's namespace (findmnt --task 1).
 */

const fstabPath = "/etc/fstab";
const candidatePath = "/etc/fstab.boxpilot-new";
const binaries = {
  findmnt: process.env.BOXPILOT_FINDMNT_BINARY ?? "/usr/bin/findmnt",
  systemctl: process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl",
  docker: process.env.BOXPILOT_DOCKER_BINARY ?? "/usr/bin/docker",
  dumpe2fs: "/usr/sbin/dumpe2fs",
  blkid: "/usr/sbin/blkid",
  sync: "/usr/bin/sync",
  lsblk: "/usr/bin/lsblk",
  smartctl: "/usr/sbin/smartctl",
  sgStart: "/usr/bin/sg_start",
  sgSync: "/usr/bin/sg_sync",
};
const storageHealthPath = process.env.BOXPILOT_STORAGE_HEALTH_PATH ?? "/var/lib/boxpilot/storage-health.json";
const tail = (text) => String(text ?? "").split("\n").filter(Boolean).slice(-3).join(" ");
/** Filesystems reached over a network. Their entries are shares, with their own ordering (_netdev), and are left alone. */
const networkFilesystems = new Set(["cifs", "smb3", "smbfs", "nfs", "nfs4", "sshfs", "fuse.sshfs", "glusterfs", "ceph", "9p", "davfs"]);

/** The unit systemd names a mount at `mountpoint` (systemd-escape --path --suffix=mount). */
export function mountUnitName(mountpoint) {
  const trimmed = String(mountpoint ?? "").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "-.mount";
  const escaped = [...trimmed].map((char, index) => {
    if (char === "/") return "-";
    if (/[A-Za-z0-9:_]/.test(char) || (char === "." && index > 0)) return char;
    return [...Buffer.from(char, "utf8")].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
  });
  return `${escaped.join("")}.mount`;
}

/**
 * The drives BoxPilot manages, and why any other marked entry is not one. A marker owns the line
 * after it; shares (`share-<name>`) and the swap file have their own markers and their own
 * operations, and an entry that is not a local filesystem at its mount point (/mnt/<name>, or the
 * backup destination's: see mountpointFor) is somebody's hand edit.
 */
export function managedDriveEntries(content) {
  const lines = String(content ?? "").split("\n");
  return parseManagedFstab(content).map(({ name, markerIndex }) => {
    const index = markerIndex + 1;
    const tokens = lines[index].split(/(\s+)/);
    const fieldAt = tokens.map((token, position) => (token && !/^\s+$/.test(token) ? position : -1)).filter((position) => position >= 0);
    const [source, mountpoint, fstype, options] = fieldAt.map((position) => tokens[position]);
    const entry = { name, index, tokens, optionsAt: fieldAt[3], source, mountpoint: mountpoint ?? null, fstype: fstype ?? null, options: options ?? null };
    const skipped = (reason) => ({ ...entry, drive: false, reason });
    if (name.startsWith("share-")) return skipped("a network share");
    if (name === "swap") return skipped("the swap file");
    if (lines[index].trim().startsWith("#") || fieldAt.length < 4) return skipped("not an fstab entry");
    if (mountpoint !== mountpointFor(name)) return skipped(`not mounted at ${mountpointFor(name)}`);
    if (networkFilesystems.has(fstype) || options.split(",").includes("_netdev")) return skipped("a network filesystem");
    if (fstype === "swap") return skipped("swap");
    return { ...entry, drive: true, reason: null };
  });
}

/**
 * The fstab with the Docker ordering added to every managed drive entry that lacks it. Only the
 * options field of those lines changes; every other byte, the spacing between fields included,
 * is kept, and running it on its own output changes nothing.
 */
export function planDockerOrder(content) {
  const lines = String(content ?? "").split("\n");
  const drives = managedDriveEntries(content).map((entry) => {
    if (!entry.drive) return { name: entry.name, mountpoint: entry.mountpoint, status: "skipped", reason: entry.reason };
    const options = withDockerOrder(entry.options);
    if (options === entry.options) return { name: entry.name, mountpoint: entry.mountpoint, status: "current" };
    const tokens = [...entry.tokens];
    tokens[entry.optionsAt] = options;
    lines[entry.index] = tokens.join("");
    return { name: entry.name, mountpoint: entry.mountpoint, status: "updated", previousOptions: entry.options, options };
  });
  const changed = drives.some((drive) => drive.status === "updated");
  return { changed, content: changed ? lines.join("\n") : String(content ?? ""), drives };
}

/** findmnt --verify's closing count ("0 parse errors, 1 error, 2 warnings"), or null when there is none. */
export function parseVerifySummary(text) {
  const match = String(text ?? "").match(/(\d+) parse errors?, (\d+) errors?, (\d+) warnings?/);
  return match ? { parseErrors: Number(match[1]), errors: Number(match[2]), warnings: Number(match[3]) } : null;
}

export async function verifyFstab(run, file) {
  const result = await run(binaries.findmnt, ["--verify", "--tab-file", file], { timeout: 30_000 });
  return { ok: result.ok, summary: parseVerifySummary(`${result.stdout}\n${result.stderr}`), text: tail(`${result.stdout}\n${result.stderr}`) };
}

/**
 * Whether the rewritten fstab may replace the current one. A clean verification always may. One
 * that complains may only when the current file already complained as much: a drive that is
 * unplugged right now is reported the same before and after, and must not make this impossible.
 */
export function verificationAllows(current, proposed) {
  if (proposed.ok) return true;
  if (!proposed.summary || !current.summary || current.ok) return false;
  return proposed.summary.parseErrors === 0 && proposed.summary.errors <= current.summary.errors;
}

/**
 * Give every managed drive entry the Docker ordering (the migration for entries written before
 * v1.132). Backed up first, the rewritten file is verified before it replaces anything, replaced
 * by a rename so fstab is never half-written, and put back if systemd does not take the ordering.
 * Nothing is mounted, unmounted or restarted: the options are read by systemd's fstab generator,
 * so the change is in effect from the daemon-reload, for the next shutdown and the next boot.
 */
export async function storageDockerOrder(_parameters = {}, { run = fixedRun, log = null, files = { readFile, writeFile, rename, unlink }, now = () => new Date() } = {}) {
  const before = await files.readFile(fstabPath, "utf8");
  const plan = planDockerOrder(before);
  for (const drive of plan.drives) {
    if (drive.status === "skipped") log?.(`${drive.name}: left alone, ${drive.reason}`, "stdout");
    if (drive.status === "current") log?.(`${drive.mountpoint}: already ordered around Docker`, "stdout");
  }
  const updated = plan.drives.filter((drive) => drive.status === "updated");
  if (updated.length === 0) {
    log?.("Nothing to change; /etc/fstab was not touched", "stdout");
    return { changed: false, backup: null, drives: plan.drives };
  }
  const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const backup = `${fstabPath}.boxpilot-${stamp}`;
  await files.writeFile(backup, before, { mode: 0o644, flag: "wx" });
  log?.(`Saved the current fstab as ${backup}`, "stdout");
  await files.writeFile(candidatePath, plan.content, { mode: 0o644 });
  const current = await verifyFstab(run, fstabPath);
  const proposed = await verifyFstab(run, candidatePath);
  if (!verificationAllows(current, proposed)) {
    await files.unlink(candidatePath).catch(() => {});
    throw new Error(`findmnt --verify rejected the new fstab, so the current one was left as it is: ${proposed.text || "no details"}`);
  }
  if (!proposed.ok) log?.(`findmnt --verify reports what it reported before this change: ${proposed.text}`, "stderr");
  await files.rename(candidatePath, fstabPath);
  for (const drive of updated) log?.(`${drive.mountpoint}: ${drive.previousOptions} -> ${drive.options}`, "stdout");
  try {
    const reload = await run(binaries.systemctl, ["daemon-reload"], { timeout: 60_000 });
    if (!reload.ok) throw new Error(`systemctl daemon-reload failed: ${tail(reload.stderr)}`);
    // What systemd made of it, not what was written: the generator reads these options, and a
    // spelling it does not understand would leave the drive exactly as unordered as before.
    for (const drive of updated) {
      const unit = mountUnitName(drive.mountpoint);
      const shown = await run(binaries.systemctl, ["show", "--property=Before", "--value", unit], { timeout: 15_000 });
      if (!shown.ok || !shown.stdout.split(/\s+/).includes("docker.service")) throw new Error(`systemd did not order ${unit} before docker.service`);
      log?.(`${unit} is ordered before docker.service`, "stdout");
    }
  } catch (error) {
    await files.writeFile(candidatePath, before, { mode: 0o644 });
    await files.rename(candidatePath, fstabPath);
    // M73: the message says whether systemd reread the old file too; fstab itself is back either way.
    const reloaded = await run(binaries.systemctl, ["daemon-reload"], { timeout: 60_000 });
    if (!reloaded.ok) log?.(`systemctl daemon-reload failed after putting fstab back: ${tail(reloaded.stderr)}`, "stderr");
    throw new Error(`${error.message}; /etc/fstab was put back as it was (the copy taken first is ${backup})${reloaded.ok ? "" : ", but systemd could not reload it, so it keeps the new order until the next reload or boot"}`);
  }
  return { changed: true, backup, drives: plan.drives };
}

// ---- before a reboot ---------------------------------------------------------------------------

/**
 * Running containers with the folders they bind, from `docker inspect`'s JSON. Not a --format
 * template: Docker drops empty fields such as Config.StopSignal from what the template sees, and
 * naming one that is absent fails the whole command (found on the Linux runner).
 */
export function parseContainers(text) {
  let list;
  try { list = JSON.parse(String(text ?? "")); } catch { return []; }
  return (Array.isArray(list) ? list : []).filter((entry) => entry?.Id).map((entry) => ({
    id: entry.Id,
    name: String(entry.Name ?? "").replace(/^\//, ""),
    pid: Number(entry.State?.Pid) || null,
    stopSignal: entry.Config?.StopSignal || "SIGTERM",
    stopTimeout: Number.isInteger(entry.Config?.StopTimeout) ? entry.Config.StopTimeout : 10,
    sources: (entry.Mounts ?? []).map((mount) => mount?.Source).filter((source) => typeof source === "string" && source),
  }));
}

/** A container's StopSignal as process.kill takes it: Docker accepts "SIGQUIT", "QUIT" and "3" alike. */
export function stopSignalOf(container) {
  const value = String(container?.stopSignal ?? "").trim().toUpperCase();
  if (/^\d{1,2}$/.test(value)) return Number(value);
  if (/^(SIG)?[A-Z0-9+-]{2,12}$/.test(value)) return value.startsWith("SIG") ? value : `SIG${value}`;
  return "SIGTERM";
}

/** What the reboot preparation reads from the host itself: /proc and the drives' first sector. */
export const hostView = {
  /** Processes whose mount namespace, other than the host's, still has the filesystem `majMin`: a container with it bound, or a service's private copy. */
  async namespaceHolders(majMin, { proc = "/proc", fs = { readdir, readlink, readFile } } = {}) {
    const host = await fs.readlink(`${proc}/1/ns/mnt`).catch(() => null);
    const seen = new Set();
    const holders = [];
    for (const entry of await fs.readdir(proc).catch(() => [])) {
      if (!/^\d+$/.test(entry)) continue;
      const namespace = await fs.readlink(`${proc}/${entry}/ns/mnt`).catch(() => null);
      if (!namespace || namespace === host || seen.has(namespace)) continue;
      seen.add(namespace);
      const mountinfo = await fs.readFile(`${proc}/${entry}/mountinfo`, "utf8").catch(() => "");
      if (mountinfo.split("\n").some((line) => line.split(" ")[2] === majMin)) {
        holders.push({ pid: Number(entry), command: (await fs.readFile(`${proc}/${entry}/comm`, "utf8").catch(() => "?")).trim() });
      }
    }
    return holders;
  },
  /** Whether the container's first process is still alive: the pid exists and is still in that container's cgroup. */
  async running(container) {
    if (!container.pid) return false;
    const cgroup = await readFile(`/proc/${container.pid}/cgroup`, "utf8").catch(() => "");
    return cgroup.includes(container.id);
  },
  signal(pid, signal) {
    try { process.kill(pid, signal); return true; } catch { return false; }
  },
  /** Processes with something open on the filesystem, from /proc: fuser is not on every server. */
  processesUsing: (majMin) => processesUsing(majMin),
  /** A kernel file (sysfs, /proc), trimmed, or null when it cannot be read. */
  read: (file) => readFile(file, "utf8").then((text) => text.trim(), () => null),
  /** The entries of a sysfs folder; none when it cannot be read. */
  list: (folder) => readdir(folder).catch(() => []),
  /** Writes a sysfs setting; false when the kernel refuses it. */
  write: writeKernelSetting,
  bootSector: readBootSector,
};

/** The longest BoxPilot's reboot waits for apps and drives before it reboots regardless. */
export const rebootPreparationBudgetMs = 150_000;
/** What is kept of that budget for syncing and unmounting, when a container with a long stop timeout would use it all. */
const drivesReserveMs = 20_000;

/**
 * Stop what uses BoxPilot's drives and unmount them, then say how each went, before a reboot.
 *
 * Docker is stopped rather than its containers one by one: `docker stop` marks a container as
 * stopped by hand, and every BoxPilot app is `restart: unless-stopped`, so after the reboot they
 * would all stay down. A daemon that is shutting down stops its containers without that mark, and
 * starts them again when it starts - exactly what a shutdown does. With live-restore on, the daemon
 * leaves its containers running as it stops; those that use a drive are then sent their own stop
 * signal, given their own stop timeout, and killed after it, again without the mark. A drive that
 * is also a file share is let go by its clients first (unmountFromHost).
 *
 * Every wait is bounded and the whole is bounded by `budgetMs`: this is the belt, the reboot that
 * follows is the braces, and nothing here may keep the server from rebooting.
 *
 * The UPS's shutdown on a low battery (M39.1) runs the same steps with `allContainers` and
 * `occasion: "shutdown"`: every app is stopped the way a shutdown stops it, not only those on a
 * drive, because the power is about to go and a database on the system disk is as much at risk
 * as one on a drive; and the log says "the shutdown" rather than "the reboot". The power-off from
 * System → Power (M63) runs them with `occasion: "shutdown"` too. Before either, the disks under
 * the drives are put to sleep once they are free (putDisksToSleep), and `summary.disks` says how
 * each went.
 */
export async function prepareDrivesForReboot(_parameters = {}, {
  run = fixedRun, log = null, files = { readFile }, host = hostView,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  clock = () => Date.now(), budgetMs = rebootPreparationBudgetMs,
  allContainers = false, occasion = "reboot",
} = {}) {
  const deadline = clock() + budgetMs;
  const left = (cap) => Math.max(1_000, Math.min(cap, deadline - clock()));
  const outOfTime = () => clock() >= deadline;
  const the = occasion === "shutdown" ? "the shutdown" : "the reboot";
  const finish = async () => {
    if (occasion === "shutdown") summary.disks = await putDisksToSleep(summary.drives, { run, log, host, outOfTime, left, sleep });
    return summary;
  };
  const content = await files.readFile(fstabPath, "utf8").catch(() => "");
  const drives = [];
  for (const entry of managedDriveEntries(content).filter((candidate) => candidate.drive)) {
    const where = await run(binaries.findmnt, ["--task", "1", "-n", "-o", "SOURCE,FSTYPE,MAJ:MIN", "--mountpoint", entry.mountpoint], { timeout: 15_000 });
    const [source, fstype, majMin] = where.ok ? where.stdout.trim().split(/\s+/) : [];
    drives.push({ name: entry.name, mountpoint: entry.mountpoint, unit: mountUnitName(entry.mountpoint), entrySource: entry.source ?? null, source: source ?? null, fstype: fstype ?? entry.fstype, majMin: majMin ?? null, mounted: Boolean(source), state: source ? "mounted" : "not-mounted", holders: [], volumeDirty: null });
  }
  const mounted = drives.filter((drive) => drive.mounted);
  /** @type {{ drives: any[], containers: { stopped: string[], signalled: string[], killed: string[], stillRunning: string[] }, dockerStopped: boolean, disks?: any[] }} */
  const summary = { drives, containers: { stopped: [], signalled: [], killed: [], stillRunning: [] }, dockerStopped: false };
  if (mounted.length === 0) {
    log?.(drives.length ? `No BoxPilot drive is mounted; nothing to unmount before ${the}` : `BoxPilot manages no drives here; nothing to unmount before ${the}`, "stdout");
    if (!allContainers) return finish();
  }

  // 1. The containers using the drives, and Docker.
  const ids = await run(binaries.docker, ["ps", "-q", "--no-trunc"], { timeout: 15_000 });
  let containers = [];
  if (!ids.ok) log?.(`Docker did not answer, so no container was stopped: ${tail(ids.stderr) || "docker ps failed"}`, "stderr");
  else if (ids.stdout.trim()) {
    const inspected = await run(binaries.docker, ["inspect", ...ids.stdout.trim().split(/\s+/)], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    if (inspected.ok) containers = parseContainers(inspected.stdout);
    else log?.(`Could not read the running containers, so none was stopped: ${tail(inspected.stderr)}`, "stderr");
  }
  // A container bound to a folder above a drive (/mnt, or /) holds it as surely as one bound inside it;
  // before a power-off (M39.1) every container is stopped, whatever it holds.
  const bound = allContainers ? containers : containers.filter((container) => container.sources.some((source) => mounted.some((drive) => bindHolds(source, drive.mountpoint))));
  if (bound.length) {
    log?.(`Stopping Docker so ${bound.map((container) => container.name).join(", ")} stop the way they do at shutdown; their restart policies start them again ${occasion === "shutdown" ? "when the server starts" : "after the reboot"}`, "stdout");
    const stopped = await run(binaries.systemctl, ["stop", "docker.socket", "docker.service"], { timeout: left(90_000) });
    summary.dockerStopped = stopped.ok;
    if (!stopped.ok) log?.(`Docker did not stop: ${tail(stopped.stderr)}`, "stderr");
    const stillRunning = async (list) => (await Promise.all(list.map(async (container) => ((await host.running(container)) ? container : null)))).filter(Boolean);
    const waitFor = async (list, until) => {
      let remaining = await stillRunning(list);
      while (remaining.length && clock() < until) { await sleep(250); remaining = await stillRunning(remaining); }
      return remaining;
    };
    const alive = await stillRunning(bound);
    const names = (list) => list.map((container) => container.name);
    summary.containers.stopped.push(...names(bound.filter((container) => !alive.includes(container))));
    if (alive.length && summary.dockerStopped) {
      // live-restore: the daemon is gone and its containers are not. Nothing restarts them now, so
      // they are stopped the way `docker stop` would, without its "stopped by hand" mark.
      log?.(`${names(alive).join(", ")} kept running after Docker stopped (live-restore is on); sending each its stop signal`, "stdout");
      for (const container of alive) if (host.signal(container.pid, stopSignalOf(container))) summary.containers.signalled.push(container.name);
      // Their own stop timeout, as Docker gives it: one that asks for two minutes to write out is not killed at
      // thirty seconds. The budget still binds, less what the drives need after it; thirty seconds is never taken away.
      const grace = Math.max(...alive.map((container) => container.stopTimeout)) * 1000;
      const stubborn = await waitFor(alive, Math.min(clock() + grace, Math.max(clock() + Math.min(grace, 30_000), deadline - drivesReserveMs), deadline));
      summary.containers.stopped.push(...names(alive.filter((container) => !stubborn.includes(container))));
      for (const container of stubborn) { host.signal(container.pid, "SIGKILL"); log?.(`${container.name} did not stop within its stop timeout; killed it`, "stderr"); }
      const survivors = await waitFor(stubborn, clock() + 5_000);
      summary.containers.killed.push(...names(stubborn.filter((container) => !survivors.includes(container))));
      summary.containers.stillRunning.push(...names(survivors));
    } else {
      summary.containers.stillRunning.push(...names(alive));
    }
    if (summary.containers.stillRunning.length) log?.(`Still running: ${summary.containers.stillRunning.join(", ")}`, "stderr");
  } else {
    log?.(containers.length ? `None of the ${containers.length} running container${containers.length === 1 ? "" : "s"} uses a BoxPilot drive; Docker was left running` : "No container is running; Docker was left as it is", "stdout");
  }

  // 2. Everything written so far, on the drives.
  if (!outOfTime() && (mounted.length || allContainers)) {
    log?.("$ sync", "stdout");
    const synced = await run(binaries.sync, [], { timeout: left(60_000) });
    if (!synced.ok) log?.(`sync did not finish: ${tail(synced.stderr)}`, "stderr");
  }

  // 3. Each drive, unmounted in the host's namespace (file-sharing clients let go of it first
  // when they are what holds it), and whether it really let go.
  for (const drive of mounted) {
    if (outOfTime()) { drive.state = "out-of-time"; log?.(`Out of time before ${drive.mountpoint}; ${the} unmounts it`, "stderr"); continue; }
    const unmounted = await unmountFromHost(drive.mountpoint, { run, log, files, sleep, tries: outOfTime() ? 1 : 30 });
    const still = await run(binaries.findmnt, ["--task", "1", "-n", "--mountpoint", drive.mountpoint], { timeout: 15_000 });
    if (still.ok && still.stdout.trim()) {
      drive.state = "busy";
      drive.holders = drive.majMin ? await host.processesUsing(drive.majMin) : [];
      log?.(`${drive.mountpoint} did not unmount (${tail(unmounted.result?.stderr).replace(/\.+$/, "") || "still mounted"}); it is in use${drive.holders.length ? ` by ${drive.holders.map((holder) => `${holder.command} (${holder.pid})`).join(", ")}` : ""}. ${occasion === "shutdown" ? "The shutdown" : "The reboot"} stops those and unmounts it`, "stderr");
      continue;
    }
    // Gone from the host is not gone: a container, or a service with a private copy of the
    // mount, keeps the filesystem alive in its own namespace, and it is unmounted for real only
    // when the last of them lets go.
    drive.holders = drive.majMin ? await host.namespaceHolders(drive.majMin) : [];
    if (drive.holders.length) {
      drive.state = "busy";
      log?.(`${drive.mountpoint} is unmounted here but still open in ${drive.holders.map((holder) => `${holder.command} (${holder.pid})`).join(", ")}; ${the} stops those`, "stderr");
      continue;
    }
    drive.state = "unmounted";
    const flags = drive.fstype === "exfat" && drive.source ? exfatVolumeFlags(await host.bootSector(drive.source)) : null;
    drive.volumeDirty = flags ? flags.dirty : null;
    log?.(`${drive.mountpoint} unmounted cleanly`, "stdout");
    if (flags?.dirty) log?.(`${drive.mountpoint} is still marked as not properly unmounted: it was marked before this ${occasion === "shutdown" ? "shutdown" : "reboot"}, by an earlier unplug or drop mid-write, and Linux keeps that mark until a repairing check clears it, so the kernel will warn about it at every boot until then. Repair offers the check, and then clearing the mark`, "stderr");
  }
  return finish();
}

/** The kernel's settings that make it stop a disk itself as the power goes; all 0 for a disk behind a USB bridge. */
const kernelStopSettings = ["manage_shutdown", "manage_system_start_stop", "manage_start_stop"];

/** The whole disks under a block device (a partition, or a mapping on one), by `lsblk --inverse`. */
export async function disksUnder(run, device) {
  const tree = await run(binaries.lsblk, ["-nrpso", "NAME,TYPE", device], { timeout: 15_000 });
  if (!tree.ok) return [];
  return [...new Set(tree.stdout.split("\n").map((line) => line.trim().split(/\s+/)).filter(([name, type]) => type === "disk" && name?.startsWith("/dev/")).map(([name]) => name))];
}

/** Every device in PID 1's mount table and in use as swap: a disk with any of these on it is not free to sleep. */
async function devicesInUse(run, host) {
  const mounts = await run(binaries.findmnt, ["--task", "1", "-rn", "-o", "SOURCE"], { timeout: 15_000 });
  const sources = mounts.ok ? mounts.stdout.split("\n").map((line) => line.trim().replace(/\[.*\]$/, "")).filter((line) => line.startsWith("/dev/")) : [];
  const swaps = String((await host.read("/proc/swaps")) ?? "").split("\n").slice(1).map((line) => line.split(/\s+/)[0]).filter((line) => line?.startsWith("/dev/"));
  return new Set([...sources, ...swaps]);
}

/**
 * What the power-off does about a disk, read from sysfs: "solid-state" (nothing to park), "kernel"
 * (the kernel stops it itself: a SATA disk on the board), "sleep" (BoxPilot puts it to sleep first:
 * a spinning disk the kernel never stops, which is every one behind a USB bridge), or "unknown" (not
 * a SCSI disk, or sysfs could not be read).
 */
async function powerOffPlan(disk, host) {
  const name = disk.replace(/^\/dev\//, "");
  const rotational = await host.read(`/sys/block/${name}/queue/rotational`);
  if (rotational === "0") return { plan: "solid-state", settings: null };
  const scsi = (await host.list(`/sys/block/${name}/device/scsi_disk`))[0];
  if (!scsi || rotational !== "1") return { plan: "unknown", settings: null };
  const settings = `/sys/block/${name}/device/scsi_disk/${scsi}`;
  const stops = await Promise.all(kernelStopSettings.map((setting) => host.read(`${settings}/${setting}`)));
  return { plan: stops.includes("1") ? "kernel" : "sleep", settings };
}

/** Whether the disk says it is in standby or asleep, asked so that a sleeping disk is not woken to answer. */
async function diskAsleep(run, disk, timeout) {
  const read = await run(binaries.smartctl, ["-n", "standby", "-i", disk], { timeout });
  return /Device is in [A-Z_ ]*(?:STANDBY|SLEEP)[A-Z_ ]* mode/i.test(read.stdout);
}

/** How long a disk is left after its cache is written out before it is told to sleep (see sleepDisk). */
const flushSettleMs = 6_000;

/**
 * Put one spinning disk to sleep, and confirm it from the disk itself.
 *
 * A disk that is already asleep is left alone: it wrote its cache out as it went to sleep, and a
 * flush now would only spin it up. Otherwise its cache is written out (sg_sync, when sg3-utils is
 * installed), then ATA STANDBY IMMEDIATE, which smartctl passes through a USB bridge to the disk,
 * parks the heads and spins it down. The pause between the two is measured, not cautious: on
 * 2026-12-19, through an ASMedia 174c:55aa dock to a Seagate Exos, a standby sent straight after a
 * flush (SCSI SYNCHRONIZE CACHE or ATA FLUSH CACHE EXT alike) was undone within a second and the
 * disk stayed awake, while one sent 6 s later, or with no flush at all, held. A standby that does
 * not hold is sent once more after another pause. A SCSI stop (sg_start) is the last resort, for a
 * disk smartctl cannot reach: some bridges accept it and leave the disk spinning.
 * @param {typeof fixedRun} run
 * @param {string} disk the whole disk, such as /dev/sda
 * @param {{ wait?: (ms: number) => Promise<void>, left?: (cap: number) => number, outOfTime?: () => boolean, settleMs?: number }} [options]
 * @returns {Promise<{ asleep: boolean, already: boolean, reason: string | null }>}
 */
async function sleepDisk(run, disk, { wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), left = (cap) => cap, outOfTime = () => false, settleMs = flushSettleMs } = {}) {
  if (await diskAsleep(run, disk, left(15_000))) return { asleep: true, already: true, reason: null };
  const flush = await run(binaries.sgSync, [disk], { timeout: left(30_000) });
  let standby = null;
  for (let attempt = 0; attempt < 2 && !outOfTime(); attempt += 1) {
    if (attempt > 0 || flush.ok) await wait(left(settleMs));
    standby = await run(binaries.smartctl, ["-s", "standby,now", disk], { timeout: left(30_000) });
    if (!standby.ok) break;
    if (await diskAsleep(run, disk, left(15_000))) return { asleep: true, already: false, reason: null };
  }
  if (!outOfTime()) {
    await run(binaries.sgStart, ["--stop", disk], { timeout: left(30_000) });
    if (await diskAsleep(run, disk, left(15_000))) return { asleep: true, already: false, reason: null };
  }
  const reason = standby && !standby.ok ? tail(standby.stderr || standby.stdout).replace(/\.+$/, "") || "smartctl failed"
    : standby ? "it does not say it is in standby"
    : "out of time";
  return { asleep: false, already: false, reason };
}

/**
 * Put each spinning disk under BoxPilot's drives to sleep before the power goes, once nothing on it
 * is mounted, when the kernel will not stop it itself.
 *
 * The kernel stops a SATA disk on the board as it powers off. A disk behind a USB bridge it never
 * stops (its scsi_disk manage_* settings are all 0), so the power drops while it spins and it
 * retracts its heads in an emergency, which it counts in SMART attribute 192, Power-off retract
 * count. sleepDisk parks it first. Before it powers off, the kernel sends every disk whose cache it
 * takes for write-back a SYNCHRONIZE CACHE, and on a USB disk that command spins a sleeping disk up
 * again. "temporary write through" changes only the kernel's view of the cache, until the next
 * start, so that last flush is not sent; nothing about the disk itself changes.
 *
 * Every step is bounded, and a disk that will not sleep is said in the log and left as it is: the
 * power-off goes ahead regardless.
 * @param {any[]} drives the drives as prepareDrivesForReboot found and left them
 * @param {{ run: typeof fixedRun, log: ((line: string, stream: string) => void) | null, host: typeof hostView, outOfTime: () => boolean, left: (cap: number) => number, sleep: (ms: number) => Promise<void> }} options
 */
async function putDisksToSleep(drives, { run, log, host, outOfTime, left, sleep }) {
  const held = new Set();
  const wanted = new Map();
  for (const drive of drives) {
    const device = drive.source ?? (drive.entrySource ? (await deviceFor(run, drive.entrySource)).device : null);
    if (!device) continue;
    for (const disk of await disksUnder(run, device)) {
      if (drive.state === "busy" || drive.state === "out-of-time") held.add(disk);
      wanted.set(disk, [...(wanted.get(disk) ?? []), drive.mountpoint]);
    }
  }
  const disks = [];
  if (!wanted.size) return disks;
  const inUse = await devicesInUse(run, host);
  for (const [disk, mountpoints] of wanted) {
    const entry = { disk, mountpoints, state: "awake", cache: null, cachePath: null };
    disks.push(entry);
    const which = `${disk} (${mountpoints.join(", ")})`;
    const { plan, settings } = await powerOffPlan(disk, host);
    if (plan === "solid-state" || plan === "unknown") { entry.state = plan; continue; }
    if (plan === "kernel") { entry.state = "kernel-stops"; log?.(`The kernel stops ${which} itself as the power goes`, "stdout"); continue; }
    const members = await run(binaries.lsblk, ["-nrpo", "NAME", disk], { timeout: 15_000 });
    const busy = held.has(disk) || (members.ok && members.stdout.split("\n").map((line) => line.trim()).some((member) => inUse.has(member)));
    if (busy) { entry.state = "in-use"; log?.(`${which} still has something on it in use, so it was left spinning: the power goes while it spins`, "stderr"); continue; }
    if (outOfTime()) { entry.state = "out-of-time"; log?.(`Out of time before ${which} could be put to sleep; the power goes while it spins`, "stderr"); continue; }
    const slept = await sleepDisk(run, disk, { wait: sleep, left, outOfTime });
    if (!slept.asleep) {
      log?.(`Could not put ${which} to sleep (${slept.reason}); the power goes while it spins`, "stderr");
      continue;
    }
    entry.state = "asleep";
    const cachePath = `${settings}/cache_type`;
    const cache = await host.read(cachePath);
    if (cache?.startsWith("write back") && (await host.write(cachePath, "temporary write through"))) {
      entry.cache = cache;
      entry.cachePath = cachePath;
    }
    const kept = entry.cache ? "; until the next start the kernel treats its cache as write-through, so its last cache flush does not spin it up again" : "";
    log?.(slept.already ? `${which} was already asleep with its heads parked, so it was left asleep${kept}` : `Put ${which} to sleep with its heads parked${kept}`, "stdout");
  }
  return disks;
}

/**
 * What a power-off would meet, read without changing anything (system.poweroff.inspect): each drive
 * BoxPilot manages, the apps the power-off stops first because they use it, the file-sharing
 * clients it disconnects, any other program with a file open on it, its disk's last health reading,
 * and what the power-off does about that disk (putDisksToSleep).
 *
 * The apps and the share clients the power-off deals with itself. Another program with a file open
 * on the drive is what keeps it from unmounting, and then the power-off stops and says so.
 * @param {Record<string, unknown>} [_parameters]
 * @param {{ run?: typeof fixedRun, files?: { readFile: (file: string, encoding: "utf8") => Promise<string> }, host?: typeof hostView, readHealth?: () => Promise<string>, now?: () => Date }} [options]
 */
export async function powerOffCheck(_parameters = {}, { run = fixedRun, files = { readFile }, host = hostView, readHealth = () => readFile(storageHealthPath, "utf8"), now = () => new Date() } = {}) {
  const content = await files.readFile(fstabPath, "utf8").catch(() => "");
  const evidence = await readHealth().then((text) => JSON.parse(text), () => null);
  const readings = Array.isArray(evidence?.disks) ? evidence.disks : [];
  const ids = await run(binaries.docker, ["ps", "-q", "--no-trunc"], { timeout: 15_000 });
  const inspected = ids.ok && ids.stdout.trim() ? await run(binaries.docker, ["inspect", ...ids.stdout.trim().split(/\s+/)], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }) : null;
  const containers = inspected?.ok ? parseContainers(inspected.stdout) : [];
  const smbConf = await files.readFile(smbConfPath, "utf8").catch(() => "");
  const connections = smbConf.trim() ? await smbConnections(run) : [];
  let smartctl = null;
  const drives = [];
  for (const entry of managedDriveEntries(content).filter((candidate) => candidate.drive)) {
    const where = await run(binaries.findmnt, ["--task", "1", "-n", "-o", "SOURCE,FSTYPE,MAJ:MIN", "--mountpoint", entry.mountpoint], { timeout: 15_000 });
    const [source, , majMin] = where.ok ? where.stdout.trim().split(/\s+/) : [];
    const device = source ?? (entry.source ? (await deviceFor(run, entry.source)).device : null);
    const apps = containers.filter((container) => container.sources.some((bind) => bindHolds(bind, entry.mountpoint)));
    const shares = sharesOnMount(smbConf, entry.mountpoint);
    const clients = [...new Set(connections.filter((row) => shares.includes(row.service)).map((row) => row.machine))];
    const others = [];
    for (const holder of source && majMin ? await host.processesUsing(majMin) : []) {
      if (holder.command === "smbd") continue;
      const cgroup = (await host.read(`/proc/${holder.pid}/cgroup`)) ?? "";
      if (!containers.some((container) => cgroup.includes(container.id))) others.push(holder);
    }
    const disks = [];
    for (const disk of device ? await disksUnder(run, device) : []) {
      const reading = readings.find((candidate) => candidate?.device === disk);
      const asleep = reading?.reason === "asleep";
      const health = asleep ? reading?.lastHealth : reading?.health;
      const { plan } = await powerOffPlan(disk, host);
      if (plan === "sleep" && smartctl === null) smartctl = (await run(binaries.smartctl, ["--version"], { timeout: 10_000 })).ok;
      disks.push({
        disk,
        health: ["healthy", "warning", "critical"].includes(health) ? health : "unknown",
        readAt: (asleep ? reading?.lastReadAt : reading?.readAt) ?? null,
        atPowerOff: plan === "sleep" && !smartctl ? "spinning" : plan,
      });
    }
    drives.push({ name: entry.name, mountpoint: entry.mountpoint, mounted: Boolean(source), connected: Boolean(device), apps: apps.map((container) => container.name), shares, clients, others, disks });
  }
  return { readAt: now().toISOString(), drives };
}

/** "Filesystem state:" from `dumpe2fs -h`: clean, not clean, clean with errors, not clean with errors. */
export function parseExtState(text) {
  return String(text ?? "").match(/^Filesystem state:\s*(.+?)\s*$/m)?.[1] ?? null;
}

/**
 * A timestamp property from `systemctl show --timestamp=utc` ("Tue 2026-09-29 16:53:05 UTC"), as
 * an ISO string; null when the unit has never been active (systemd 249 says "n/a", later ones
 * nothing) or for anything else.
 *
 * Not --timestamp=unix, which is systemd 251's: Ubuntu 22.04's 249 refuses it ("Invalid value:
 * unix."). utc reads the same on 249, 255 and 259, whatever the server's time zone.
 */
export function parseSystemdUtcTimestamp(text) {
  const match = String(text ?? "").trim().match(/^[A-Z][a-z]{2} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/);
  return match ? new Date(`${match[1]}T${match[2]}Z`).toISOString() : null;
}

const listOf = (names) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * Safely remove a drive BoxPilot mounted (storage.safely-remove): unmount it, keep its fstab entry,
 * and put its disk to sleep, so its dock can be switched off or its cable pulled without the disk
 * losing power while it spins. Storage's Unmount removes the entry; this is the one for hardware
 * work, or for carrying a drive away and bringing it back.
 *
 * Refused while an app uses the drive: stopping the app here would leave it stopped with nothing to
 * say when to start it again. File-sharing clients are let go of it as for a check
 * (unmountFromHost). A disk with another of its filesystems still mounted is left spinning, and the
 * result says it is not safe to unplug. The drive mounts again at the next start, or now with
 * storage.remount, which mounts it from the same entry.
 * @param {{ name?: string }} [parameters]
 */
export async function storageSafelyRemove({ name } = {}, { run = fixedRun, log = null, files = { readFile }, host = hostView, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), processes = undefined, settleMs = flushSettleMs } = {}) {
  const drive = await managedDrive(name, files);
  const { mountpoint } = drive;
  const mounted = await hostMountAt(run, mountpoint);
  let device = mounted?.source ?? null;
  let sharingClosedFor = [];
  if (mounted) {
    const apps = await containersBoundTo(run, mountpoint);
    if (apps.length) throw new Error(`${listOf(apps)} ${apps.length === 1 ? "uses" : "use"} ${mountpoint}, so nothing was changed. Stop ${apps.length === 1 ? "it" : "them"} first, then safely remove the drive.`);
    const unmounted = await unmountFromHost(mountpoint, { run, log, files, sleep });
    if (!unmounted.ok) {
      const holders = mounted.majMin ? await processesUsing(mounted.majMin, processes) : [];
      throw new Error(`${mountpoint} is still in use${holders.length ? ` by ${holders.map((holder) => `${holder.command} (${holder.pid})`).join(", ")}` : ""}, so it was left mounted: ${tail(unmounted.result?.stderr) || "target is busy"}. Close whatever is using it (a copy in progress, a shell sitting in the folder) and try again.`);
    }
    sharingClosedFor = unmounted.clients ?? [];
    log?.(`Unmounted ${mountpoint}. Its fstab entry is kept, so it mounts again at the next start, or now with Mount again`, "stdout");
  } else {
    device = (await deviceFor(run, drive.source)).device;
    if (!device) throw new Error(`${mountpoint} is not mounted and its drive (${drive.source}) is not connected, so there is nothing to remove.`);
    log?.(`${mountpoint} was not mounted`, "stdout");
  }

  const inUse = await devicesInUse(run, host);
  const disks = [];
  for (const disk of await disksUnder(run, device)) {
    const entry = { disk, state: "awake" };
    disks.push(entry);
    const { plan } = await powerOffPlan(disk, host);
    if (plan === "solid-state") { entry.state = "solid-state"; log?.(`${disk} is solid-state, so it has no heads to park`, "stdout"); continue; }
    const members = await run(binaries.lsblk, ["-nrpo", "NAME", disk], { timeout: 15_000 });
    const others = members.ok ? members.stdout.split("\n").map((line) => line.trim()).filter((member) => inUse.has(member)) : [];
    if (others.length) { entry.state = "in-use"; log?.(`${disk} still has ${listOf(others)} mounted or in use, so it was left spinning`, "stderr"); continue; }
    if (plan === "unknown") { entry.state = "unknown"; log?.(`BoxPilot cannot tell whether ${disk} spins, so it was left as it is`, "stderr"); continue; }
    const slept = await sleepDisk(run, disk, { wait: sleep, settleMs });
    entry.state = slept.asleep ? "asleep" : "awake";
    log?.(slept.asleep ? `${disk} is asleep with its heads parked` : `Could not put ${disk} to sleep (${slept.reason})`, slept.asleep ? "stdout" : "stderr");
  }
  const safeToUnplug = disks.length > 0 && disks.every((disk) => disk.state === "asleep" || disk.state === "solid-state");
  log?.(safeToUnplug
    ? `Safe to switch off or unplug the drive for ${mountpoint}`
    : `${mountpoint} is unmounted, but its disk may still spin: wait until it is quiet before switching it off or unplugging it`, safeToUnplug ? "stdout" : "stderr");
  return { removed: true, name: drive.name, mountpoint, wasMounted: Boolean(mounted), disks, safeToUnplug, sharingClosedFor };
}

/**
 * What each managed drive's own filesystem says about how it was last unmounted, read without
 * writing anything: the exFAT VolumeDirty mark from the boot sector, and an ext2/3/4 superblock's
 * state from dumpe2fs -h. With when each drive's current mount began, so a kernel warning can be
 * told apart from one printed at a mount that has since been undone (a check, a repair by hand, a
 * reconnect): this boot's log keeps every warning it ever printed.
 *
 * On a mounted exFAT drive a set mark is not conclusive: a write sets it, and it stays set until
 * the unmount (before Linux 6.16, until the next sync). A clear one is conclusive: a mark the drive
 * carried when it was mounted stays set through writes and syncs, on every kernel, until a
 * repairing check clears it (tests/ubuntu/drive-shutdown-order.sh, part 3).
 */
export async function storageVolumeState(_parameters = {}, { run = fixedRun, files = { readFile }, readSector = readBootSector, now = () => new Date() } = {}) {
  const content = await files.readFile(fstabPath, "utf8").catch(() => "");
  const drives = [];
  for (const entry of managedDriveEntries(content).filter((candidate) => candidate.drive)) {
    const where = await run(binaries.findmnt, ["--task", "1", "-n", "-o", "SOURCE,FSTYPE", "--mountpoint", entry.mountpoint], { timeout: 15_000 });
    const [mountedFrom, mountedType] = where.ok ? where.stdout.trim().split(/\s+/) : [];
    let device = mountedFrom ?? null;
    if (!device && /^UUID=[0-9A-Fa-f-]{4,40}$/.test(entry.source ?? "")) {
      const found = await run(binaries.blkid, ["-U", entry.source.slice("UUID=".length)], { timeout: 15_000 });
      device = found.ok && found.stdout.trim().startsWith("/dev/") ? found.stdout.trim() : null;
    }
    const fstype = mountedType ?? entry.fstype;
    let mountedAt = null;
    if (mountedFrom) {
      const shown = await run(binaries.systemctl, ["show", "--timestamp=utc", "--property=ActiveEnterTimestamp", "--value", mountUnitName(entry.mountpoint)], { timeout: 15_000 });
      mountedAt = shown.ok ? parseSystemdUtcTimestamp(shown.stdout) : null;
    }
    let exfat = null;
    let ext = null;
    if (device && fstype === "exfat") {
      const flags = exfatVolumeFlags(await readSector(device));
      if (flags) exfat = { dirty: flags.dirty };
    }
    if (device && /^ext[234]$/.test(fstype ?? "")) {
      const dumped = await run(binaries.dumpe2fs, ["-h", device], { timeout: 30_000 });
      const state = dumped.ok ? parseExtState(dumped.stdout) : null;
      if (state) ext = { state };
    }
    drives.push({ name: entry.name, mountpoint: entry.mountpoint, device, fstype, mounted: Boolean(mountedFrom), mountedAt, exfat, ext });
  }
  return { available: true, readAt: now().toISOString(), drives };
}

/**
 * Put back what the preparation stopped, when the reboot it prepared for could not be scheduled:
 * every drive that was mounted before it, and then Docker.
 *
 * Every drive that was mounted is looked at, not only those it reports unmounted: one it calls busy
 * because a container still had it in its own namespace is gone from the host all the same. The
 * drive was unmounted outside systemd moments ago, so its unit may still say it is mounted, and
 * before systemd 252 a start then does nothing and exits 0 (mount-agreement.mjs). startMountUnit
 * waits for systemd first and proves the mount from PID 1's table, from the device it was
 * unmounted from.
 *
 * Docker starts every app by its restart policy, those with folders on the drives included, so it
 * is started only when every drive is back. With one missing it stays stopped, and says so: an app
 * started now would bind the empty folder and write to the system disk.
 *
 * Returns `{ drives, docker, dockerError, missing }`: each drive's outcome, what happened to Docker
 * ("started", "failed", "left-stopped", or "untouched" when the preparation did not stop it), and
 * the mount points that did not come back. A disk put to sleep for a power-off has the kernel's
 * view of its cache put back first, so the drive mounted on it again gets its cache flushes.
 * @param {{ drives?: any[], dockerStopped?: boolean, disks?: any[] }} summary what prepareDrivesForReboot returned
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, sleep?: (ms: number) => Promise<unknown>, clock?: () => number, settleMs?: number, host?: typeof hostView }} [options]
 */
export async function resumeAfterCancelledReboot(summary, { run = fixedRun, log = null, sleep, clock, settleMs, host = hostView } = {}) {
  for (const disk of summary?.disks ?? []) {
    if (!disk.cache || !disk.cachePath) continue;
    if (!(await host.write(disk.cachePath, `temporary ${disk.cache}`))) log?.(`Could not set ${disk.disk}'s cache back to ${disk.cache} in the kernel's view; it is right again after the next start`, "stderr");
  }
  const drives = [];
  for (const drive of summary?.drives ?? []) {
    if (!drive.mounted) continue;
    const resolved = drive.entrySource ? (await deviceFor(run, drive.entrySource)).device : null;
    const back = await startMountUnit(run, drive.unit, drive.mountpoint, { sources: [drive.source, resolved], log, sleep, clock, timeoutMs: settleMs });
    if (back.ok && back.started) log?.(`Mounted ${drive.mountpoint} again, from ${back.mount.source}`, "stdout");
    if (!back.ok) log?.(`${drive.mountpoint} did not mount again: ${back.reason}`, "stderr");
    drives.push({ mountpoint: drive.mountpoint, ok: back.ok, remounted: back.ok && back.started, source: back.mount?.source ?? null, reason: back.reason });
  }
  const missing = drives.filter((drive) => !drive.ok).map((drive) => drive.mountpoint);
  let docker = "untouched";
  let dockerError = null;
  if (summary?.dockerStopped && missing.length) {
    docker = "left-stopped";
    log?.(`Docker was left stopped, so no app starts on the empty folder at ${missing.join(", ")} and writes to the system disk`, "stderr");
  } else if (summary?.dockerStopped) {
    const started = await run(binaries.systemctl, ["start", "docker.socket", "docker.service"], { timeout: 120_000 });
    docker = started.ok ? "started" : "failed";
    dockerError = started.ok ? null : tail(started.stderr) || "systemctl start failed";
    log?.(started.ok ? "Started Docker again; it starts its containers by their restart policies" : `Could not start Docker again: ${dockerError}`, started.ok ? "stdout" : "stderr");
  }
  return { drives, docker, dockerError, missing };
}
