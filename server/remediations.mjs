/**
 * Things that are wrong right now, each with the thing that fixes it.
 *
 * Every detector here exists because the failure it finds actually happened on a real server and
 * took a kernel-log dig or a shell session to explain. They share a shape: the server looks
 * healthy from every angle the owner can see, so nothing is reported, and the only symptom is
 * something further away being empty, read-only, or silently not running.
 *
 * Detection is pure — it reads a snapshot of facts and returns findings — so each of these is
 * checked against the situation that produced it rather than against a machine that has to be
 * broken on purpose first.
 *
 * M35, "Repair that fixes": a finding's fix must do everything needed to succeed, or the finding
 * says exactly why it cannot and the one thing the owner does (`manual`). A finding may offer more
 * than one fix (`fixes`, the first of which is `fix`): Reinstall or Uninstall, Back up now or Back up
 * nightly. Each preview names what it will stop, disconnect and restart, because the owner reads it
 * before approving and a fix that surprises them is one they stop halfway.
 */
import { createHash } from "node:crypto";
import { backupMountpoint, isBackupDestinationPath, legacyBackupMountpoint, mountpointFor } from "./backup-mount.mjs";
import { coversEveryAddress, findPortConflicts, freePortNear, holderWords, portHolders, serveTargetPort, serveUrl } from "./ports.mjs";
import { dnsAppIds } from "./dns-resilience.mjs";
import { nameLookupVerdict, stubAddress, stubLinkTarget, tailscaleBackupPath, tailscaleResolver } from "./name-lookups.mjs";
import { checkableFilesystems } from "./tasks/storage.mjs";
import { managedFileDrift } from "./managed-files.mjs";
import { humanBytes } from "./housekeeping.mjs";

export const severities = Object.freeze(["critical", "warning", "info"]);

/** The user apps run as, and the owner a drive or share folder is handed to (server/tasks/storage.mjs). */
const appUser = 1000;
/** Filesystems that keep no owners: their mount decides who owns every file on them. */
const ownerless = ["exfat", "vfat", "ntfs", "ntfs3", "msdos"];

/**
 * A finding, in the shape the Repair page renders. `fixes` are the registry operations that fix it,
 * best first; `fix` is the first, which Home and Ops offer. A fix of `kind: "schedule"` is a
 * schedule to create rather than a job to run (Back up nightly). `manual` is the one thing the owner
 * does when nothing here can do it, or says what a fix cannot.
 */
function finding({ id, severity, title, detail, evidence = [], fixes = [], manual = null, view = null }) {
  const offered = fixes.filter(Boolean);
  // `view`: the page that holds what the owner does about it, when that is not Repair (M39.2).
  return { id, severity, title, detail, evidence, fix: offered[0] ?? null, fixes: offered, manual, ...(view ? { view } : {}) };
}

/** "A", "A and B", "A, B and C". */
export function listOf(names) {
  const unique = [...new Set(names)];
  return unique.length <= 1 ? unique.join("") : `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`;
}

const under = (child, parent) => child === parent || child.startsWith(`${parent.replace(/\/+$/, "")}/`);

/** The apps with a folder at or under `target`, by name. */
function appsOn(target, containers = []) {
  return containers.filter((container) => (container.binds ?? []).some((bind) => under(bind, target))).map((container) => container.appName ?? container.name);
}

/** File shares that reach into `target`: served from a folder on it, or from one above it. */
function sharesOn(target, sambaShares = []) {
  return sambaShares.filter((share) => typeof share.path === "string" && (under(share.path, target) || under(target, share.path))).map((share) => share.name);
}

/**
 * What reconnecting a drive does, said about this drive: the apps it stops and starts, the shares it
 * disconnects. The same words for every fix that reconnects one (storage.remount, storage.writable).
 */
function reconnectSteps(target, facts, { readWrite = true } = {}) {
  const apps = appsOn(target, facts.containers);
  const shares = sharesOn(target, facts.sambaShares);
  const stops = apps.length ? `stops ${listOf(apps)} (${apps.length === 1 ? "it uses" : "they use"} this folder)` : "stops any app using this folder";
  const disconnects = shares.length
    ? `disconnects anyone using the ${listOf(shares)} share${shares.length === 1 ? "" : "s"} from other computers (they reconnect by themselves)`
    : "disconnects any file-sharing clients";
  return `First checks the drive is connected; if it is not, nothing is stopped. Then it ${stops}, ${disconnects}, unmounts ${target} and mounts it again from fstab, which finds the drive by its UUID wherever the kernel has put it. It checks the folder reads${readWrite ? " and is writable" : ""}, and starts ${apps.length ? listOf(apps) : "the apps"} again.`;
}

function remountFix(mount, facts, why) {
  return {
    operationId: "storage.remount",
    parameters: { name: mount.managedName },
    label: "Reconnect the drive",
    preview: `${why} ${reconnectSteps(mount.target, facts)} If something other than an app still holds the drive, it is left mounted as it was and the job names what holds it. Nothing on the drive is touched.`,
  };
}

function writableFix(mount, facts) {
  return {
    operationId: "storage.writable",
    parameters: { name: mount.managedName },
    label: "Let apps write to the drive",
    preview: `Adds uid=${appUser},gid=${appUser} to ${mount.target}'s fstab entry, so every file on this ${mount.fstype ?? "drive"} belongs to the user apps run as, then reconnects it. ${reconnectSteps(mount.target, facts)} fstab is copied first and checked with findmnt --verify, and the old entry is put back if the drive will not mount with the new one. Nothing on the drive is written.`,
  };
}

/**
 * A mount whose backing device has gone. The drive dropped off the bus (USB re-enumeration is the
 * usual cause) and came back under another kernel name; the old mount stayed, pointing at nothing.
 * findmnt still lists it and df still prints the size it cached, so every check short of a real
 * read passes, while shares and bind mounts serve an empty folder.
 */
export function staleMounts(facts = {}) {
  const { mounts = [], devices = [] } = facts;
  const present = new Set(devices.map((device) => device.path).filter(Boolean));
  return mounts
    .filter((mount) => mount.managedName && mount.source?.startsWith("/dev/") && !present.has(mount.source))
    .map((mount) => finding({
      id: `stale-mount:${mount.managedName}`,
      severity: "critical",
      title: `${mount.target} is mounted from a drive that is gone`,
      detail: `The mount still points at ${mount.source}, which no longer exists — the drive was disconnected and came back under a different name. Anything reading this folder gets an error or sees it empty, including network shares and any app that uses it.`,
      evidence: [`mounted from ${mount.source}`, `${mount.source} is not a device on this server`, ...(mount.sizeBytes ? [`${Math.round(mount.sizeBytes / 1024 ** 4 * 10) / 10} TiB filesystem`] : []), ...appsOn(mount.target, facts.containers).map((name) => `${name} uses it`)],
      fixes: [remountFix(mount, facts, `Detaches the dead mount at ${mount.target} and mounts the drive again.`)],
    }));
}

/**
 * A managed mount the kernel has turned read-only on its own. exFAT and ext4 both do this when the
 * device throws I/O errors (errors=remount-ro): the drive dropped off USB for a few seconds, or the
 * cable is marginal. The mount stays listed, df still prints numbers from cache, and every write
 * from a share or a container fails - the owner sees "I/O error" on their laptop and nothing at
 * all on the server. A mount fstab itself asked to be read-only is not this.
 */
export function readOnlyRemounts(facts = {}) {
  const { mounts = [] } = facts;
  return mounts
    .filter((mount) => mount.managedName && mount.readOnly === true && !(mount.options ?? "").split(",").includes("ro"))
    .map((mount) => (mount.managedName.startsWith("share-") ? readOnlyShare(mount, facts) : finding({
      id: `read-only-remount:${mount.managedName}`,
      severity: "critical",
      title: `${mount.target} has gone read-only`,
      detail: `The filesystem hit errors and protected itself by refusing every write since. That is what a drive dropping off USB for a moment does, and it is why saving to this folder from another computer fails with an I/O error while the folder still appears to be there. Reconnecting it mounts the drive afresh; if it keeps happening, the cable, port or enclosure is the thing to change.`,
      evidence: [`mounted from ${mount.source} with ro`, `fstab asks for it read-write`, ...(mount.fstype ? [`${mount.fstype} filesystem`] : []), ...appsOn(mount.target, facts.containers).map((name) => `${name} uses it`)],
      fixes: [remountFix(mount, facts, `Mounts ${mount.target} again, read-write, as a fresh filesystem: the apps holding the read-only one have to let go of it first, or the kernel hands the same read-only filesystem back.`)],
      manual: "If it comes back read-only, the kernel found errors on the drive while mounting it: check the drive next (Repair offers the check once it is mounted).",
    })));
}

/**
 * The same finding for a network share. A share is not a drive: nothing dropped off USB, the drive
 * operations refuse it, and it cannot be reconnected automatically. Its fix is share.reconnect,
 * which mounts it again from its own fstab line through systemd.
 */
function readOnlyShare(mount, facts) {
  const name = mount.managedName.slice("share-".length);
  const apps = appsOn(mount.target, facts.containers);
  return finding({
    id: `read-only-remount:${mount.managedName}`,
    severity: "critical",
    title: `${mount.target} has gone read-only`,
    detail: `The network share at ${mount.target} is mounted read-only although its fstab entry asks for read-write, so every write to it fails. That usually follows the NAS restarting or its connection dropping while the share was in use. Mounting it again from its fstab entry connects afresh.`,
    evidence: [`mounted from ${mount.source} with ro`, `fstab asks for it read-write`, ...(mount.fstype ? [`${mount.fstype} network share`] : []), ...apps.map((app) => `${app} uses it`)],
    fixes: [{
      operationId: "share.reconnect",
      parameters: { name },
      label: "Reconnect the share",
      preview: `Takes the share at ${mount.target} off this server and mounts it again from its fstab entry, read-write, with the stored credentials, then restarts ${apps.length ? listOf(apps) : "the apps using this folder"} so ${apps.length === 1 ? "it sees" : "they see"} it again. It is left alone if something other than an app is using it. Nothing on the NAS is touched.`,
    }],
    manual: "If it comes back read-only again, the NAS is serving it read-only to this server: check the share's permissions for this user on the NAS.",
  });
}

/**
 * The fix for a server that cannot check its drives: the same pinned drive-tools install the setup
 * checklist's "This server can check its drives" leads to (M26.3), at the exact versions the helper
 * found on offer. When the helper could not say - it was busy, or the package lists offer nothing
 * yet - the plain package install still works, since it refreshes the lists first.
 */
export function installDriveToolsFix(driveTools = null) {
  const offered = driveTools?.repairAvailable ? driveTools.candidatePackages ?? {} : {};
  if (Object.keys(offered).length) {
    const listed = Object.entries(offered).map(([name, version]) => `${name} ${version}`).join(" and ");
    return {
      operationId: "prerequisite.drive-tools.install",
      parameters: { expectedPackages: { ...offered } },
      label: "Install the drive check tools",
      preview: `Installs ${listed} from Ubuntu's archive, then confirms fsck.exfat and smartctl answer and reads every disk's SMART health again. No drive is touched or checked by this step.`,
    };
  }
  return {
    operationId: "apt.install",
    parameters: { packages: ["exfatprogs"] },
    label: "Install the exFAT checker",
    preview: "Installs the exfatprogs package (fsck.exfat, tune.exfat). No drive is touched or checked by this step.",
  };
}

/**
 * An exFAT drive on a server with no way to check it. exFAT is what every large external drive
 * ships with, and after an unclean disconnect it is the filesystem most worth checking before it
 * is written to again - but Ubuntu does not install fsck.exfat by default, so "check the drive"
 * is not something this server can do until it has exfatprogs.
 */
export function exfatCheckerMissing({ mounts = [], tools = null, driveTools = null } = {}) {
  if (!tools || tools.fsckExfat !== false) return [];
  const exfat = mounts.filter((mount) => mount.fstype === "exfat");
  if (!exfat.length) return [];
  return [finding({
    id: "exfat-checker-missing",
    severity: "warning",
    title: "This server cannot check its exFAT drives",
    detail: `${exfat.map((mount) => mount.target).join(", ")} ${exfat.length === 1 ? "is" : "are"} exFAT, and fsck.exfat is not installed. After a drive drops off and comes back, a check before writing to it again is the difference between a scare and a corrupted folder table. Installing exfatprogs adds the checker; it changes nothing on the drives.`,
    evidence: [`${exfat.length} exFAT mount${exfat.length === 1 ? "" : "s"}`, "fsck.exfat not found in /usr/sbin or /sbin"],
    fixes: [installDriveToolsFix(driveTools)],
  })];
}

/**
 * A drive that keeps dropping off USB. One drop is a knock; two in a month on the same port is a
 * cable, a port, or an enclosure that cannot hold the bus - and each one leaves a dead mount behind
 * until somebody notices. The kernel names the port and the device; this says it before the third.
 * No operation fixes a cable, so this is one of the few findings whose answer is a thing to do by
 * hand; Repair offers to reconnect the drive automatically in the meantime.
 */
export function flakyDrives({ usb = null } = {}) {
  if (!usb?.available || !Array.isArray(usb.ports)) return [];
  return usb.ports.filter((entry) => entry.drops.length >= 2).map((entry) => finding({
    id: `flaky-drive:${entry.port}`,
    severity: "warning",
    title: `${entry.product ?? "A USB drive"} keeps dropping off USB port ${entry.port}`,
    detail: `It disconnected ${entry.drops.length} times in the last ${usb.days ?? 30} days, most recently ${new Date(entry.lastDropAt).toLocaleString()}, and came back on its own each time. Every drop leaves whatever was mounted from it pointing at nothing until it is reconnected. ${entry.powerFaults ? "The port reported a power fault, so the enclosure is drawing more than it can supply: use a powered hub or a different port." : "No power fault was logged, which points at the cable or the port: try a different, shorter cable first, then a port directly on the motherboard."}`,
    evidence: [`${entry.drops.length} disconnects on port ${entry.port}`, ...(entry.vendorId ? [`device ${entry.vendorId}:${entry.productId}`] : []), ...(entry.powerFaults ? [`${entry.powerFaults} over-current event(s)`] : []), ...(entry.resets ? [`${entry.resets} bus reset(s)`] : [])],
    manual: entry.powerFaults
      ? "Plug the drive into a powered USB hub, or a port directly on the motherboard. Until then, turn on reconnecting it automatically so a drop is mended before anything reads the empty folder."
      : "Swap the drive's USB cable for a shorter one, or move it to a port directly on the motherboard. Until then, turn on reconnecting it automatically so a drop is mended before anything reads the empty folder.",
  }));
}


/**
 * A USB drive that has dropped since it was last checked, or any drive the kernel found not cleanly
 * unmounted when it last mounted it. Both are in the kernel log, the last check (if any) in the
 * recorded verdicts; either newer than the last clean check earns the offer. A drive that has never
 * been checked after one is exactly the case where the directory table is worth reading before
 * anything writes to it again.
 *
 * The second came from the owner's reboot: the kernel said "Volume was not properly unmounted",
 * nothing had dropped, and so nothing offered the check - the owner reconnected the drive instead,
 * which never reads the table.
 *
 * An exFAT drive on a server without fsck.exfat cannot be checked yet, and offering the check would
 * stop its apps for a job that cannot run. The offer is the install instead, and becomes the check
 * once the checker is there.
 */
export function drivesNeedingCheck(facts = {}) {
  const { mounts = [], devices = [], usb = null, unclean = null, volumes = null, driveChecks = {}, tools = null, driveTools = null } = facts;
  const lastDrop = usb?.available && Array.isArray(usb.ports) ? usb.ports.reduce((latest, port) => (port.lastDropAt && (!latest || port.lastDropAt > latest) ? port.lastDropAt : latest), null) : null;
  // The other way a drive comes to need a check (M26): mounted after it was not unmounted cleanly.
  // A reboot or a power cut does this without any USB drop.
  const uncleanByDevice = new Map((unclean?.available && Array.isArray(unclean.events) ? unclean.events : []).map((event) => [event.device, event]));
  const volumeByTarget = new Map((volumes?.available && Array.isArray(volumes.drives) ? volumes.drives : []).map((volume) => [volume.mountpoint, volume]));
  if (!lastDrop && uncleanByDevice.size === 0 && volumeByTarget.size === 0) return [];
  const onUsb = new Set(devices.filter((device) => device.transport === "usb").map((device) => device.path));
  const droppedWith = (mount) => (lastDrop && (onUsb.size === 0 || onUsb.has(mount.source) || [...onUsb].some((disk) => mount.source.startsWith(disk))) ? lastDrop : null);
  return mounts
    .filter((mount) => mount.managedName && mount.source?.startsWith("/dev/"))
    .flatMap((mount) => {
      const name = mount.managedName;
      const last = driveChecks?.[name];
      const checkedCleanSince = (at) => Boolean(last?.clean && at && last.checkedAt > at);
      const drop = droppedWith(mount);
      const evidence = uncleanEvidence(uncleanByDevice.get(mount.source) ?? null, volumeByTarget.get(mount.target) ?? null);
      const checkerMissing = mount.fstype === "exfat" && tools?.fsckExfat === false;
      // storage.check has no read-only checker for NTFS, XFS or btrfs and refuses them, so offering
      // it there gave the finding one fix that failed the same way every time it was pressed.
      const checkable = checkableFilesystems.includes(mount.fstype);
      const lastCheck = last ? `last check ${new Date(last.checkedAt).toLocaleString()}${last.clean ? (last.markedDirty ? " (clean, still marked)" : " (clean)") : " (problems found)"}` : "never checked";
      // The exFAT mark a clean check already found: Linux keeps it until a repairing check and
      // repeats its warning at every mount, so a later warning is that mark again, not news, and a
      // second read-only check would only say "clean" again. Clearing it is what is left.
      const knownMark = Boolean(evidence && mount.fstype === "exfat" && last?.clean && last.markedDirty);
      const uncleanDue = Boolean(evidence && !checkedCleanSince(evidence.at) && !knownMark);
      const dropDue = Boolean(drop && !checkedCleanSince(drop));
      const apps = appsOn(mount.target, facts.containers);
      const shares = sharesOn(mount.target, facts.sambaShares);
      const pauses = `${apps.length ? `Stops ${listOf(apps)} (${apps.length === 1 ? "it uses" : "they use"} ${mount.target})` : `Stops the apps using ${mount.target}`}, disconnects ${shares.length ? `anyone using the ${listOf(shares)} share${shares.length === 1 ? "" : "s"}` : "file-sharing clients"} (they reconnect by themselves), unmounts it`;
      if (uncleanDue || dropDue) {
        const unclean = Boolean(uncleanDue && (!dropDue || evidence.at >= drop));
        return [finding({
          id: `drive-check:${name}`,
          severity: "warning",
          title: unclean ? `${mount.target} was not unmounted cleanly and has not been checked since` : `${mount.target} has not been checked since its drive dropped`,
          detail: `${unclean
            ? "This drive was not unmounted cleanly before it was last mounted - after a power cut, a reboot that did not wait for it, or an unplug - and its filesystem says so. Whatever was being written then may have left the directory table damaged, which shows up later as files that vanish or a folder that will not open."
            : "A drive that drops off USB mid-write can be left with a damaged directory table that only shows up later, as files that vanish or a folder that will not open."} ${!checkable
            ? `BoxPilot has no read-only checker for ${mount.fstype ?? "this"} filesystems. Check it on a computer that has one (Windows' chkdsk for NTFS), with the drive unmounted here first.`
            : `The filesystem's own checker can read the whole table without changing anything. ${checkerMissing
              ? "This drive is exFAT and fsck.exfat is not installed, so the checker comes first: install it, and this becomes the check itself."
              : "The apps using the drive are paused for the check and started again after it."}`}`,
          evidence: [...(uncleanDue ? evidence.lines : []), ...(drop ? [`last drop ${new Date(drop).toLocaleString()}`] : []), lastCheck, ...(checkerMissing ? ["fsck.exfat not found in /usr/sbin or /sbin"] : [])],
          fixes: !checkable ? [] : [checkerMissing
            ? installDriveToolsFix(driveTools)
            : { operationId: "storage.check", parameters: { name }, label: "Check the drive", preview: `${pauses}, runs the read-only checker, mounts it again and starts ${apps.length ? listOf(apps) : "them"} again. Nothing is repaired or written.` }],
        })];
      }
      if (knownMark) {
        return [finding({
          id: `drive-mark:${name}`,
          severity: "info",
          title: `${mount.target} still carries an old "not properly unmounted" mark`,
          detail: `The check on ${new Date(last.checkedAt).toLocaleString()} found the folder table consistent and the mark still set. Linux keeps that mark until a repairing check clears it and repeats its warning every time the drive is mounted, so the warning is about the same old mark, not a new problem. Clearing it changes the mark and nothing else, since the table is consistent.`,
          evidence: [...evidence.lines, lastCheck],
          fixes: [{
            operationId: "storage.dirty-mark.clear",
            parameters: { name },
            label: "Clear the mark",
            preview: `${pauses} and runs the read-only check again. Only if that still finds nothing wrong does it run fsck.exfat -y, which on a consistent drive changes the not-properly-unmounted mark and nothing else. Then it mounts the drive and starts ${apps.length ? listOf(apps) : "them"} again. A drive with real damage is left as it is.`,
          }],
        })];
      }
      return [];
    });
}

/**
 * Whether a drive was not unmounted cleanly before its current mount, and what says so; null when
 * nothing does.
 *
 * The filesystem is the source of truth where it can be one: an ext superblock's state, and an
 * exFAT mark that is clear. A set exFAT mark on a mounted drive is not conclusive - the first write
 * after mounting sets it - so there the kernel's warning decides, and only a warning printed at
 * the current mount: this boot's log keeps every warning it ever printed, including ones from
 * mounts since undone by a check, a repair by hand or a reconnect. Without the filesystem's word
 * (a viewer's scan, or a server that could not be read), the kernel's line is all there is.
 */
function uncleanEvidence(event, volume) {
  const kernelLine = (entry) => `kernel, ${new Date(entry.at).toLocaleString()}: ${entry.message}`;
  const mountedAt = volume?.mountedAt ? Date.parse(volume.mountedAt) : null;
  const atThisMount = event && (mountedAt === null || Date.parse(event.at) >= mountedAt - 30_000) ? event : null;
  if (volume?.ext?.state) {
    if (!/not clean|error/i.test(volume.ext.state)) return null;
    const at = atThisMount?.at ?? volume.mountedAt;
    return at ? { at, lines: [`the filesystem says it is "${volume.ext.state}"`, ...(atThisMount ? [kernelLine(atThisMount)] : [])] } : null;
  }
  if (volume?.exfat?.dirty === false) return null;
  if (!atThisMount) return null;
  return { at: atThisMount.at, lines: [kernelLine(atThisMount), ...(volume?.exfat?.dirty ? ["the drive's not-properly-unmounted mark is set"] : [])] };
}

/**
 * Drives BoxPilot mounted before their fstab entries were ordered around Docker (M26).
 *
 * `nofail` keeps a missing drive from blocking boot, and in doing so leaves nothing ordering the
 * drive against docker.service. At boot the apps can start before the drive is mounted: they see
 * the empty folder underneath, a library looks wiped and downloads land on the system disk. At
 * shutdown the drive can be unmounted while Docker is still stopping them. Drives mounted since
 * carry the ordering; this offers it to the ones that do not, where an app actually uses them.
 */
export function drivesNotOrderedAroundDocker({ mounts = [], containers = [] } = {}) {
  const network = ["cifs", "smb3", "nfs", "nfs4"];
  const users = (target) => containers.filter((container) => (container.binds ?? []).some((bind) => bind === target || bind.startsWith(`${target}/`)));
  const drives = mounts
    .filter((mount) => mount.managedName && !mount.managedName.startsWith("share-") && mount.managedName !== "swap" && mount.target === mountpointFor(mount.managedName))
    .filter((mount) => typeof mount.options === "string" && !network.includes(mount.fstype) && !mount.options.split(",").includes("x-systemd.before=docker.service"))
    .map((mount) => ({ mount, users: users(mount.target) }))
    .filter((entry) => entry.users.length > 0);
  if (drives.length === 0) return [];
  const targets = drives.map((entry) => entry.mount.target);
  const one = drives.length === 1;
  return [finding({
    id: "drive-order",
    severity: "warning",
    title: `${targets.join(", ")} can be unmounted while apps are still using ${one ? "it" : "them"}`,
    detail: `Nothing tells the system to wait for ${one ? "this drive" : "these drives"} before starting Docker, or to stop Docker before unmounting ${one ? "it" : "them"}: the nofail option that keeps a missing drive from blocking boot also takes that ordering away. So a boot can start the apps before the drive is mounted, when they see an empty folder and anything they save lands on the system disk, and a shutdown can unmount it while they are still stopping.`,
    evidence: drives.flatMap((entry) => entry.users.map((container) => `${container.name} uses ${(container.binds ?? []).find((bind) => bind === entry.mount.target || bind.startsWith(`${entry.mount.target}/`))}`)),
    fixes: [{
      operationId: "storage.docker-order.apply",
      parameters: {},
      label: "Order the drives around Docker",
      preview: "Adds x-systemd.before=docker.service and x-systemd.device-timeout=30s to each drive BoxPilot mounted, so Docker waits up to 30 seconds for them at boot and stops before they are unmounted. fstab is copied first, checked with findmnt --verify before it replaces the old one, and put back if systemd does not take the change. Nothing is unmounted or restarted, and network shares and entries you wrote yourself are left alone.",
    }],
  })];
}

/**
 * A container still bound to a filesystem that has since been replaced under it. Docker resolves a
 * bind when a container starts, so one started before its drive was last mounted is looking at
 * whatever was there then - the empty folder underneath, or a mount since detached - and fixing the
 * mount appears not to have worked.
 *
 * `remountedTargets` are the drives mounted after one of their apps started (the route works them
 * out from each drive's mount time and each container's start). A drive that is itself still dead or
 * read-only is not one: its Reconnect restarts the apps as part of the fix, and restarting them on
 * the broken mount first would change nothing.
 */
export function containersOnStaleMounts({ containers = [], remountedTargets = [] } = {}) {
  const suspect = new Set(remountedTargets);
  if (suspect.size === 0) return [];
  const affected = containers.filter((container) => (container.binds ?? []).some((bind) => [...suspect].some((target) => under(bind, target))));
  return affected.map((container) => finding({
    id: `stale-bind:${container.name}`,
    severity: "warning",
    title: `${container.appName ?? container.name} is still using the old copy of its folder`,
    detail: "Docker attaches a folder when the container starts, and this one started before the drive under it was last mounted. So it is still looking at what was there then, not the drive that is there now, and it needs restarting before it sees the files.",
    evidence: [`${container.name} uses ${(container.binds ?? []).find((bind) => [...suspect].some((target) => under(bind, target)))}`, ...(container.startedAt ? [`${container.name} started ${new Date(container.startedAt).toLocaleString()}`] : [])],
    fixes: [{
      operationId: "app.action",
      parameters: { id: container.appId ?? container.name.replace(/^bp-/, ""), action: "restart" },
      label: `Restart ${container.appName ?? container.name}`,
      preview: `Restarts ${container.appName ?? container.name} so it picks up the folder as it is mounted now. Its data and settings are untouched.`,
    }],
  }));
}

/** The managed drive a path sits on, when that drive keeps no owners and was mounted without one. */
function ownerlessDriveUnder(path, mounts = []) {
  const mount = mountFor(path, mounts);
  if (!mount?.managedName || mount.managedName.startsWith("share-")) return null;
  if (!ownerless.includes(String(mount.fstype ?? "").toLowerCase())) return null;
  return /(^|,)uid=/.test(mount.options ?? "") ? null : mount;
}

/**
 * A share that is served read-write out of a folder owned by root, with no user to write as. The
 * connection succeeds and every write fails, which reads as a permissions muddle on the client and
 * is invisible on the server. Samba writes as the folder's owner, so the fix hands the folder to the
 * user apps run as; on an exFAT drive, which keeps no owners, it is the drive's mount that changes.
 */
export function unwritableShares(facts = {}) {
  const { shares = [], mounts = [] } = facts;
  return shares
    .filter((share) => !share.readOnly && share.ownerUid === 0 && !share.forceUser)
    .map((share) => {
      const drive = ownerlessDriveUnder(share.path, mounts);
      // An exFAT, FAT or NTFS drive BoxPilot did not mount: the folder cannot be handed over (the
      // drive keeps no owners, and samba.share.writable refuses it) and storage.writable changes only
      // drives BoxPilot mounted, so either fix failed every time it was pressed. Said instead.
      const onMount = mountFor(share.path, mounts);
      const foreignOwnerless = !drive && onMount && ownerless.includes(String(onMount.fstype ?? "").toLowerCase()) ? onMount : null;
      if (foreignOwnerless) {
        return finding({
          id: `share-unwritable:${share.name}`,
          severity: "warning",
          title: `Nobody can write to the ${share.name} share`,
          detail: `${share.path} is on ${foreignOwnerless.target}, a ${foreignOwnerless.fstype} drive mounted without an owner and not by BoxPilot, so everything on it belongs to root and everyone connecting is read-only there. BoxPilot changes only the drives it mounted: add uid=${appUser},gid=${appUser} to its line in /etc/fstab and mount it again, or unmount it and mount it from Storage with "apps can write".`,
          evidence: [`${share.path} is owned by root`, "the share is set read-write", `${foreignOwnerless.target} is ${foreignOwnerless.fstype}, mounted without uid=, and not by BoxPilot`],
          fixes: [],
        });
      }
      return finding({
        id: `share-unwritable:${share.name}`,
        severity: "warning",
        title: `Nobody can write to the ${share.name} share`,
        detail: drive
          ? `${share.path} is on ${drive.target}, a ${drive.fstype} drive mounted without an owner, so everything on it belongs to root and everyone connecting is read-only there however the share is configured. Opening it works, saving into it does not.`
          : `${share.path} is owned by root, so everyone connecting is read-only there however the share is configured. Opening it works, saving into it does not.`,
        evidence: [`${share.path} is owned by root`, "the share is set read-write", ...(drive ? [`${drive.target} is ${drive.fstype}, mounted without uid=`] : [])],
        fixes: [drive ? writableFix(drive, facts) : {
          operationId: "samba.share.writable",
          parameters: { share: share.name },
          label: "Let people write to it",
          preview: `Hands ${share.path} itself (not the folders inside it, which keep their owners) to user ${appUser}, the user apps run as, and applies the shares again so ${share.name} writes as that user. Nothing in the folder is changed.`,
        }],
      });
    });
}

/**
 * Sharing on the LAN without WS-Discovery. Windows browses with WS-Discovery, which Samba does not
 * speak, and the NetBIOS browsing it does speak has been off in Windows for years. The share works
 * if you type its address, so nothing is broken — it just cannot be found.
 */
export function windowsCannotDiscover({ samba = null } = {}) {
  if (!samba?.configured || samba.scope !== "lan" || samba.shareCount === 0) return [];
  if (samba.discoveryRunning) return [];
  return [finding({
    id: "windows-discovery",
    severity: "info",
    title: "Windows will not list this server under Network",
    detail: "Windows finds file servers with WS-Discovery, which Samba does not answer. The shares work if you type the address; they just never appear on their own.",
    evidence: ["sharing on the LAN", "wsdd is not running"],
    fixes: [{
      operationId: "samba.discovery.set",
      parameters: { enabled: true },
      label: "Show it in Windows",
      preview: "Installs wsdd, runs it, and allows the two discovery ports (3702/udp, 5357/tcp) so File Explorer lists this server. Shares and permissions are unchanged.",
    }],
  })];
}

/**
 * A drive whose filesystem carries no permissions of its own (exFAT, NTFS, FAT) mounted without a
 * uid, so everything on it belongs to root and every app that runs as a normal user is read-only.
 * This is the same failure as a root-owned folder, arriving by a different route. Its fix used to
 * be "Remount it", which mounted the same line again and changed nothing; now it changes the line.
 */
export function permissionlessMounts(facts = {}) {
  const { mounts = [] } = facts;
  return mounts
    .filter((mount) => mount.managedName && !mount.managedName.startsWith("share-") && ownerless.includes((mount.fstype ?? "").toLowerCase()) && !/(^|,)uid=/.test(mount.options ?? "") && !(mount.options ?? "").split(",").includes("ro"))
    .map((mount) => finding({
      id: `permissionless-mount:${mount.managedName}`,
      severity: "warning",
      title: `Only root can write to ${mount.target}`,
      detail: `${mount.fstype} does not store owners, so everything on this drive belongs to root unless the mount says otherwise. Apps that run as a normal user cannot write there, and a share of it is read-only in practice.`,
      evidence: [`${mount.fstype} mounted without uid=`, `at ${mount.target}`, ...appsOn(mount.target, facts.containers).map((name) => `${name} uses it`)],
      fixes: [writableFix(mount, facts)],
    }));
}

/** Which mount a path actually sits on: the deepest mount point that is a prefix of it. */
export function mountFor(target, mounts = []) {
  const candidates = mounts
    .filter((mount) => mount.target && (target === mount.target || target.startsWith(mount.target === "/" ? "/" : `${mount.target}/`)))
    .sort((left, right) => right.target.length - left.target.length);
  return candidates[0] ?? null;
}

/**
 * Apps that were each pointed at a big data folder by the owner, but at folders on different
 * drives, so nothing one writes is visible to another.
 *
 * The case this is written from: qBittorrent saved into /srv/media on the 500 GB system disk while
 * Plex read /mnt/the-dump on the 15 TB drive. Both were healthy, both were configured exactly as
 * asked, and neither could see the other's files. Nothing anywhere said so, because from each app's
 * side nothing is wrong. Only owner-chosen folders under /mnt or /srv are compared: an app's own
 * private config directory is supposed to be private, and saying so about every app would be noise.
 * Which drive they should share, and moving the files already written, is the owner's decision.
 */
export function splitDataFolders({ apps = [], mounts = [] } = {}) {
  const placed = [];
  for (const app of apps) {
    for (const folder of app.dataFolders ?? []) {
      if (!/^\/(mnt|srv)\//.test(folder) && !["/mnt", "/srv"].includes(folder)) continue;
      const mount = mountFor(folder, mounts);
      placed.push({ app: app.name ?? app.id, folder, mount: mount?.target ?? "/", source: mount?.source ?? null });
    }
  }
  const drives = [...new Set(placed.map((entry) => entry.mount))];
  if (placed.length < 2 || drives.length < 2) return [];
  return [finding({
    id: "split-data-folders",
    severity: "info",
    title: "Your apps are saving to different drives",
    detail: "These apps were each given a folder to work in, but on different drives, so none of them can see what the others write. That is fine if it was deliberate; it is the usual reason a download appears nowhere and a library stays empty.",
    evidence: placed.map((entry) => `${entry.app} uses ${entry.folder} on ${entry.mount}`),
    manual: "If they are meant to share files, point them at folders on the same drive from each app's Settings, and move any existing files across first. If it is deliberate, dismiss this.",
  })];
}

/**
 * Apps that cannot write to a data folder, folded in from the catalog's own per-app check. What
 * fixes it depends on whose the folder is: one root owns is handed over by a redeploy, one on an
 * exFAT drive changes with the drive's mount, and one that belongs to somebody else's account is
 * theirs, which BoxPilot does not take over.
 */
export function unwritableAppFolders(facts = {}) {
  const { apps = [], mounts = [] } = facts;
  return apps.flatMap((app) => (app.folderProblems ?? []).slice(0, 1).map((problem) => {
    const drive = ownerlessDriveUnder(problem.path, mounts);
    const someoneElses = !drive && Number.isInteger(problem.ownerUid) && problem.ownerUid !== 0;
    return finding({
      id: `app-folder:${app.id}`,
      severity: "warning",
      title: `${app.name} cannot write to its data folder`,
      detail: `${problem.path} is ${problem.reason}. Downloads, uploads, and anything else this app saves there will fail without saying why.${drive ? ` It is on ${drive.target}, a ${drive.fstype} drive mounted without an owner, so the drive's mount is what has to change.` : ""}`,
      evidence: [`${problem.volume}: ${problem.path}`, problem.reason, ...(drive ? [`${drive.target} is ${drive.fstype}, mounted without uid=`] : [])],
      fixes: drive ? [writableFix(drive, facts)] : someoneElses ? [] : [{
        operationId: "app.reconfigure",
        parameters: { id: app.id, values: {} },
        label: "Fix folder access",
        preview: `Takes a backup of ${app.name}'s data first, then redeploys it with its current settings; the deploy hands ${problem.path}, which root owns, to the user ${app.name} runs as. Only that folder's owner changes, not what is inside it. Nothing else changes.`,
      }],
      manual: someoneElses ? `${problem.path} belongs to user ${problem.ownerUid}, somebody's own folder, which BoxPilot does not take over. Point ${app.name} at a folder of its own in its Settings, or give user ${problem.appUid ?? appUser} write access to this one.` : null,
    });
  }));
}

/** An app that leaked outside its VPN during a kill-switch drill: containment actually failed. */
export function vpnLeaks({ apps = [] } = {}) {
  return apps
    .filter((app) => app.killSwitchDrill?.leaked)
    .map((app) => finding({
      id: `vpn-leak:${app.id}`,
      severity: "critical",
      title: `${app.name} leaked outside its VPN`,
      detail: "During the last kill-switch drill, traffic reached the internet while the tunnel was down. Preventing exactly that is what the kill switch is for, so this needs looking at before the app is trusted with anything private.",
      evidence: [`drill on ${app.killSwitchDrill.at}`, "traffic escaped while the tunnel was down"],
      fixes: [{
        operationId: "app.vpn.killswitch.drill",
        parameters: { id: app.id },
        label: "Drill it again",
        preview: `Forces ${app.name}'s tunnel down again and re-checks whether anything escapes. Downloads pause for a few seconds and resume by themselves. A drill that holds clears this.`,
      }, {
        operationId: "app.action",
        parameters: { id: app.id, action: "stop" },
        label: `Stop ${app.name} for now`,
        preview: `Stops ${app.name}, so nothing it does can leave outside the tunnel until the kill switch is proven. It stays stopped until you start it.`,
      }],
      manual: "If the drill leaks again, check the VPN settings in the app's Settings (the provider's kill switch and the LAN ranges it allows) before starting it.",
    }));
}

/**
 * A backup whose last restore rehearsal failed: it would not restore if it were needed. Once a newer
 * backup exists (its fix, "Take a fresh backup", worked), the problem is no longer that the backup
 * is bad but that the new one has not been rehearsed: the finding used to stay critical, offering
 * the backup that had just succeeded, until someone rehearsed it by hand from the app's card.
 */
export function failedRehearsals({ apps = [], protection = null } = {}) {
  const newestOf = (id) => {
    const entry = protection?.available && Array.isArray(protection.apps) ? protection.apps.find((app) => app.id === id) : null;
    const at = entry?.newestAt ? Date.parse(entry.newestAt) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  };
  return apps
    .filter((app) => app.backupVerification && app.backupVerification.verified === false)
    .map((app) => {
      const newest = newestOf(app.id);
      const checked = Date.parse(app.backupVerification.checkedAt ?? "");
      if (newest !== null && Number.isFinite(checked) && newest > checked) {
        return finding({
          id: `backup-rehearsal:${app.id}`,
          severity: "warning",
          title: `${app.name}'s new backup has not been rehearsed yet`,
          detail: `The last rehearsal could not unpack an older backup (${app.backupVerification.reason}), and a fresh one has been taken since. Rehearse it to know it would restore.`,
          evidence: [`${app.backupVerification.backup} failed on ${app.backupVerification.checkedAt}`, `a newer backup was taken on ${new Date(newest).toISOString()}`],
          fixes: [{
            operationId: "app.backup.verify",
            parameters: { id: app.id },
            label: "Rehearse the new backup",
            preview: `Checks ${app.name}'s newest backup against its checksum and unpacks the whole archive into scratch space, then deletes the scratch copy. ${app.name} keeps running and nothing it holds is changed.`,
          }],
        });
      }
      return finding({
      id: `backup-rehearsal:${app.id}`,
      severity: "critical",
      title: `${app.name}'s backup would not restore`,
      detail: `The last rehearsal could not unpack it: ${app.backupVerification.reason} A backup that cannot be opened is not a backup, so take a fresh one and rehearse that.`,
      evidence: [`${app.backupVerification.backup} failed on ${app.backupVerification.checkedAt}`],
      fixes: [{
        operationId: "app.backup",
        parameters: { id: app.id },
        label: "Take a fresh backup",
        preview: `Stops ${app.name} briefly, archives its data and configuration, and starts it again. Rehearse the new copy afterwards to confirm it opens.`,
      }],
      });
    });
}

/**
 * BoxPilot watching for problems with nowhere to send them. Every other check here, and every
 * health condition the watcher tracks, ends at a notification target; without one they are all
 * silently true and nobody hears any of it. The drive that dropped off this server went unnoticed
 * for hours for exactly this reason.
 *
 * On the owner's server ntfy was already running as a BoxPilot app while this said only "set a
 * target under Settings". So the fix is that ntfy: point the alerts at it (a new private topic and a
 * test sent to it), or start it, or install it, whichever is the next step from here.
 */
export function nothingCanReachYou({ notifications = null, apps = [], ntfy = null } = {}) {
  if (notifications?.configured !== false) return [];
  if (apps.length === 0) return [];   // nothing installed yet: there is nothing to be told about
  const connect = {
    operationId: "notifications.ntfy.connect",
    parameters: {},
    label: "Send alerts to ntfy here",
    preview: "Makes a new topic nobody can guess on the ntfy running on this server, sends a test message to it from this server, and once ntfy accepts it makes it BoxPilot's notification target. Then subscribe to that topic in the ntfy app on your phone, and every alert arrives there. Changing where alerts go needs your password, as it does in Settings.",
  };
  const fixes = ntfy?.installed && ntfy.running ? [connect]
    : ntfy?.installed ? [{ operationId: "app.action", parameters: { id: "ntfy", action: "start" }, label: "Start ntfy", preview: "Starts the ntfy app on this server. Once it is up, this offers to send BoxPilot's alerts to it." }]
      : ntfy ? [{ operationId: "app.install", parameters: { id: "ntfy", values: {} }, label: "Install ntfy here", preview: "Installs ntfy from the catalog with its default settings (web UI on port 8093), so this server has somewhere of its own to send alerts. Once it is up, this offers to send BoxPilot's alerts to it." }]
        : [];
  return [finding({
    id: "no-notification-target",
    severity: "warning",
    title: "Nothing BoxPilot notices can reach you",
    detail: `BoxPilot watches for failing disks, filesystems filling up, containers crash-looping, backups that stopped running, and drives that drop off — but it has nowhere to send any of it, so all of that watching is silent.${ntfy?.installed ? " ntfy is installed on this server, so it can go there." : ""}`,
    evidence: ["no notification target is set", ...(ntfy ? [ntfy.installed ? `ntfy is installed here${ntfy.running ? " and running" : ", but stopped"}` : "ntfy is not installed here"] : [])],
    fixes,
    manual: "Or set any other target under Settings, Notifications: an ntfy server elsewhere, Gotify, or a webhook. There is a Send test button to prove it arrives.",
  })];
}

/**
 * A notification target anyone can read (M103): the "boxpilot" topic the form once filled in, or any
 * short topic, on ntfy.sh or another public server. Every alert goes there, sign-in pushes included.
 * The fix is a new topic, which Settings fills in, and changing the target asks for the password there.
 */
export function readableNotificationTarget({ notifications = null } = {}) {
  if (!notifications?.configured || !notifications.guessable) return [];
  return [finding({
    id: "notifications-topic-public",
    severity: "warning",
    title: "Anyone can read BoxPilot's alerts on this ntfy topic",
    detail: "Alerts go to a short topic on a public ntfy server. Anyone who subscribes to the same name there gets every push, including sign-ins from new addresses and failed jobs. Earlier versions suggested the topic \"boxpilot\", which many servers kept.",
    evidence: [`ntfy server: ${notifications.url ?? "public"}`, "topic is shorter than 16 characters or is \"boxpilot\""],
    manual: "In Settings, Notifications, press Change: it fills in a new topic nobody can guess. Save with your password, then subscribe to that topic in the ntfy app on your phone and press Send a test.",
    view: "settings",
  })];
}

/**
 * Agents an operator pointed at Claude, sending data as-is or the owner's documents, before 1.255.0
 * made those the owner's choices (M103). 1.255.0 stops new ones; these kept going, and the operator
 * could go on editing them. One finding per agent, with the owner's one-step fix.
 */
export function agentsRaisedByOperators({ raisedAgents = [] } = {}) {
  const words = { route: "sends its work to Claude", dataPolicy: "sends what it reads as it is, unredacted", claudeReadsDocuments: "lets Claude read your documents", claudeForViewers: "uses Claude for viewers" };
  return raisedAgents.map((agent) => finding({
    id: `agent-raised-by-operator:${agent.agentId}`,
    severity: "warning",
    title: `Agent "${agent.name}" sends data off this server on an operator's choice`,
    detail: `${agent.raisedBy} set this agent so that it ${listOf(agent.fields.map((field) => words[field] ?? field))}. Since 1.255.0 only the owner chooses where an agent's data goes, but a choice made before that stayed.`,
    evidence: agent.fields.map((field) => `${field} set by ${agent.raisedBy}`),
    fixes: [{ operationId: "agents.model.lower", parameters: { agentId: agent.agentId }, label: "Keep its data on this server", preview: `Sets back to the default only what ${agent.raisedBy} chose about where ${agent.name}'s data goes, in a new version of the agent. Everything else about it stays. You can choose Claude for it again yourself.` }],
    manual: "Or open it on the Agents page and choose its model and data settings yourself.",
  }));
}

/**
 * A file share of the backups (M103). Since 1.255.0 neither Samba nor NFS may share where the backups
 * are kept, but a share made before that keeps serving it: every app's settings with their secrets,
 * the controller database and the machine snapshots, to anyone the share reaches.
 */
export function sharesServingBackups({ sambaShares = [], nfsExports = [] } = {}) {
  const served = [
    ...sambaShares.filter((share) => isBackupDestinationPath(share.path)).map((share) => ({ kind: "Samba", name: share.name, path: share.path })),
    ...nfsExports.filter((entry) => isBackupDestinationPath(entry.path)).map((entry) => ({ kind: "NFS", name: entry.path, path: entry.path })),
  ];
  return served.map((share) => finding({
    id: `share-serves-backups:${share.kind.toLowerCase()}:${share.path}`,
    severity: "critical",
    title: `${share.kind} share ${share.kind === "Samba" ? `"${share.name}" ` : ""}serves the backups`,
    detail: `${share.path} is where the backups are kept: every app's settings and secrets, the controller database and the machine snapshots. A share of it was allowed before 1.255.0 and keeps serving them to every device it reaches. A change to any share is refused until it is removed.`,
    evidence: [`${share.kind} share of ${share.path}`],
    manual: "On the Storage page, under File sharing, remove this share. To reach backups from another computer, use Backups, Off this server, which copies them over SSH with a key.",
    view: "storage",
  }));
}

/**
 * The house's DNS leaning on this server alone (M39.2, ADR-008). On 2026-09-29 the server lost power
 * and every device lost its lookups with it, because the router handed out nothing but this server.
 * Said only on evidence (server/dns-resilience.mjs): a DHCP lease naming nothing else, a router whose
 * rehearsal failed, or second servers that do not answer. A router passing lookups here whose fallback
 * nobody has tried is said as not known, with the rehearsal as its fix. The steps are on the router,
 * which BoxPilot does not sign in to, so they live on the Network page.
 */
export function dnsLeansOnThisServer({ dnsResilience = null, apps = [] } = {}) {
  const verdict = dnsResilience;
  if (!verdict || !["single-point", "unproven"].includes(verdict.state)) return [];
  const counted = (verdict.servers ?? []).filter((server) => server.verdict !== "skipped");
  // With no lease to read, Pi-hole's own log said it: counts only.
  const askers = verdict.source === "pihole-log" && verdict.askers ? verdict.askers : null;
  const heard = askers
    ? (askers.lanClients > 0 ? `${askers.lanClients} ${askers.lanClients === 1 ? "device" : "devices"} on your network asked Pi-hole here directly in the last ${askers.window}` : `only the router asked Pi-hole here in the last ${askers.window}`)
    : null;
  const evidence = [
    // The first line is the one Home shows under the title: what the devices are given.
    ...(heard ? [heard] : counted.length ? [`devices are given ${counted.map((server) => `${server.address} (${server.label})`).join(" and ")}`] : []),
    ...counted.map((server) => `${server.address}: ${server.note}`),
    ...(verdict.via ? [`what the router hands out, read from ${verdict.via}`] : []),
  ];
  const app = apps.find((entry) => dnsAppIds.includes(entry.id) && entry.container?.running);
  const rehearse = app && verdict.router && verdict.lanAddress ? {
    operationId: "dns.fallback.rehearse",
    parameters: { router: verdict.router, lanAddress: verdict.lanAddress, app: app.id },
    label: verdict.state === "unproven" ? "Rehearse it" : "Rehearse again",
    preview: `Stops ${app.name} for about half a minute and asks your router at ${verdict.router} for names it cannot have cached. If the router has a fallback, devices notice a slower lookup at most; if it has none, nothing on your network can look names up until ${app.name} is back, up to a minute. ${app.name} is started again and BoxPilot waits until it answers.`,
  } : null;
  const manual = "Give your router a second resolver it falls back to: Network, Names & DNS has the steps for GL.iNet, for OpenWrt, and for any other router. BoxPilot does not sign in to your router; check again there once it is done.";
  if (verdict.state === "single-point") {
    return [finding({ id: "dns-single-point", severity: "warning", title: verdict.headline, detail: verdict.detail, evidence, fixes: [rehearse], manual, view: "network" })];
  }
  return [finding({ id: "dns-fallback-unproven", severity: "info", title: verdict.headline, detail: verdict.detail, evidence, fixes: [rehearse], manual, view: "network" })];
}

/**
 * A backup destination still mounted where it used to be. The helper looks for it at
 * /mnt/boxpilot/backup, the one place its sandbox can be given a network share without the NAS
 * having to be on for the helper to start (server/backup-mount.mjs). The upgrade moves it; this is
 * for an install whose upgrade could not, because the share was in use or an older upgrade script
 * ran. Until it moves, copies to the NAS or drive stop with "nothing is mounted there".
 */
export function backupDestinationToMove({ fstab = [] } = {}) {
  const entry = fstab.find((row) => row.mountpoint === legacyBackupMountpoint);
  if (!entry) return [];
  return [finding({
    id: "backup-destination-moved",
    severity: "warning",
    title: `Backups look for their NAS or drive at ${backupMountpoint} now`,
    detail: `fstab still mounts the backup destination at ${legacyBackupMountpoint}. BoxPilot copies its backups to ${backupMountpoint}, so nothing is copied there until it moves. Moving it changes only where it is mounted: the share or drive, its login and everything on it stay as they are.`,
    evidence: [`${entry.device} is mounted at ${legacyBackupMountpoint}${entry.managedName ? ` (${entry.managedName})` : " by an entry you wrote"}`],
    fixes: [{
      operationId: "storage.backup.relocate",
      parameters: {},
      label: "Move the backup destination",
      preview: `Mounts ${entry.device} at ${backupMountpoint} instead of ${legacyBackupMountpoint}: releases the old mount point (and leaves it alone if something is using it), changes that one fstab entry after saving a copy beside it, and puts everything back if the new mount point does not come up.`,
    }],
  })];
}

/**
 * Apps BoxPilot lists as installed that have no container at all (M35). The owner's server had six:
 * each app's record (catalog/<id>/boxpilot.json) said installed, its compose project and data were
 * there, and Docker had no container by the name BoxPilot gives it. Start had nothing to start and
 * install refused an app already installed, so Home could only point at the catalog.
 *
 * The cause was the nightly "Clean up Docker disk space": it ran `docker system prune`, which deletes
 * every stopped container, so every app the owner stopped was gone by morning (ten on 2026-09-29).
 * So the finding says what happened, with the stop and the clean-up as its evidence, and that the
 * data is intact: a prune never touches volumes or folders. Each app gets one click back: one the
 * owner stopped on purpose (server/app-stops.mjs) is recreated and left stopped, as it was left;
 * any other is started, which builds the container again. Or Uninstall, for one no longer wanted.
 */
export function appsWithoutContainer({ apps = [], pruneRuns = [], portBlocked = new Map() } = {}) {
  const runs = pruneRuns
    .map((run) => (typeof run === "string" ? { at: run, scheduled: false, frequency: null } : run))
    .filter((run) => run?.at && Number.isFinite(Date.parse(run.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return apps
    .filter((app) => app.missingContainer)
    .map((app) => {
      const missing = app.missingContainer;
      const installedAt = app.installedAt ? Date.parse(app.installedAt) : Number.NaN;
      const stoppedAt = app.stoppedAt ? Date.parse(app.stoppedAt) : Number.NaN;
      const stopped = Number.isFinite(stoppedAt);
      // The clean-up that removed it: the first one after the owner stopped it. Without a stop on
      // record, the latest one since the install (the app had stopped or crashed by then).
      const prune = stopped
        ? runs.find((run) => Date.parse(run.at) > stoppedAt) ?? null
        : runs.filter((run) => !Number.isFinite(installedAt) || Date.parse(run.at) > installedAt).at(-1) ?? null;
      const cleanup = prune?.scheduled ? (prune.frequency === "daily" ? "the nightly clean-up" : "the scheduled clean-up") : "Docker's clean-up";
      const certain = Boolean(prune) && stopped;
      const title = prune
        ? `${app.name} was ${certain ? "" : "most likely "}removed by ${cleanup}; your data is intact`
        : `The container for ${app.name} was removed outside BoxPilot; its data folder is still here`;
      const kept = missing.projectPresent ? "its settings, its data and its compose project" : "its settings and its data";
      const detail = prune
        ? `${certain ? `You stopped ${app.name} ${when(app.stoppedAt)}, and ${cleanup} ran ${when(prune.at)}` : `${cleanup[0].toUpperCase()}${cleanup.slice(1)} ran ${when(prune.at)}, after ${app.name} had stopped`}. It ran "docker system prune" then, which deletes every stopped container, and so it deleted ${app.name}'s; it no longer removes containers. It never touched volumes or folders: ${kept} are all still here, so ${app.name} can be put back exactly as it was.${stopped ? " It comes back stopped, as you left it." : ""}`
        : `BoxPilot's record says ${app.name} is installed, and ${kept} are still here, but Docker has no container for it, so it is not running. A container goes like this when it is removed by hand or by another Docker tool while the app is stopped. It can be put back from what was saved.`;
      const recreate = stopped
        ? {
          operationId: "app.reinstall",
          parameters: { id: app.id, start: false },
          label: "Recreate (stays stopped)",
          preview: `Builds ${app.name}'s container again from its ${missing.projectPresent ? "saved compose project, as it was last deployed" : "saved settings, on the image it last ran, since its compose project is gone too"}, and leaves it stopped, as you left it: start it whenever you want it. Its data is used as it is; nothing is reset or deleted.`,
        }
        : missing.projectPresent
          ? {
            operationId: "app.action",
            parameters: { id: app.id, action: "start" },
            label: "Start",
            preview: `Starts ${app.name}: with no container to start, it builds the container again from its saved compose project, as it was last deployed, and starts it. Its data is used as it is; nothing is reset or deleted.`,
          }
          : {
            operationId: "app.reinstall",
            parameters: { id: app.id },
            label: "Start",
            preview: `Writes ${app.name}'s compose project again from its saved settings, on the image it last ran (the file is gone too), builds its container, starts it and waits for it to be healthy. Its data is used as it is; nothing is reset or deleted. If it does not come up, what started is taken down again.`,
          };
      // Starting it again would fail on a port something else holds: Dockge's Start (2026-09-29) failed
      // exactly so. That finding carries the fixes, and each one also starts it; creating the
      // container stopped binds no port, so that one stays.
      const blocked = portBlocked.get(app.id) ?? null;
      const startsIt = recreate.operationId === "app.action" || recreate.parameters?.start !== false;
      return finding({
        id: `app-missing:${app.id}`,
        severity: "warning",
        title,
        detail,
        evidence: [
          ...(stopped ? [`you stopped it ${when(app.stoppedAt)}`] : []),
          ...(prune ? [`${cleanup} (docker system prune) ran ${when(prune.at)}${prune.scheduled ? ", on its schedule" : ""}`] : []),
          `Docker has no container named ${missing.container}`,
          `${missing.record} still says installed`,
          missing.projectPresent ? `${missing.project} is there` : `${missing.project} is gone too`,
          ...(blocked ? [`its port is taken: see "${blocked.title}"`] : []),
        ],
        manual: blocked && startsIt ? `${app.name} cannot start again until its port is free. "${blocked.title}" has the choices, and each one also builds its container again and starts it.` : null,
        fixes: [...(blocked && startsIt ? [] : [recreate]), {
          operationId: "app.uninstall",
          parameters: { id: app.id },
          label: "Uninstall",
          preview: `Removes ${app.name} from BoxPilot's installed apps, for an app you no longer want: takes down whatever is left of its compose project and marks it uninstalled. Its data folder is kept, so installing it again from the catalog picks it back up. Nothing is deleted.`,
        }],
      });
    });
}

/**
 * Apps whose ports something else holds, or will take (the Dockge port trap, 2026-09-29).
 *
 * The case this is written from: Dockge was published on the home network on every address
 * (0.0.0.0:5001) and served on the tailnet by Tailscale Serve at the same port, so tailscaled held
 * 100.x.y.z:5001. On Linux a publish on every address fails while any one address holds the port,
 * so whichever of the two bound first after a restart kept it. The nightly clean-up had removed
 * Dockge's container; Start built it again and Docker failed with "address already in use", and
 * Repair could only show Docker's sentence.
 *
 * Two ways to be found here:
 *   - served on the tailnet at a port the app publishes on every address, whether it runs or not:
 *     the trap is set either way, and a restart or a reboot springs it;
 *   - an app that is not running, whose port a listener on the host holds (a container of another
 *     app, a process, tailscaled): it cannot start until that changes.
 *
 * `facts.listeners` are the host's listening sockets (the web service's `ss`, which cannot name
 * root's processes), `facts.serves` what Serve publishes, `facts.dockerContainers` Docker's running
 * containers, and each app's `published` the ports its compose file binds. The fixes:
 *   - Serve fronting this very app: serve it only through Tailscale (its port moves to 127.0.0.1,
 *     which Serve reaches and which does not collide), or stop serving it (it stays on the home
 *     network, and reaches the tailnet over plain HTTP);
 *   - anything else holding it: move the app to a port nothing uses.
 */
export function portConflicts({ apps = [], listeners = null, serves = [], dockerContainers = null, lanAddress = null } = {}) {
  const taken = new Set(apps.flatMap((app) => (app.published ?? []).map((port) => `${port.host}/${port.protocol}`)));
  const nameOf = (id) => apps.find((app) => app.id === id)?.name ?? null;
  const findings = [];
  for (const app of apps) {
    const published = (app.published ?? []).filter((port) => Number.isInteger(port.host));
    if (!published.length) continue;
    // Paused and restarting containers hold their ports too.
    const running = Boolean(app.container?.running);
    const project = `bp-${app.id}`;
    const own = (container) => container.app === app.id || container.name === project || String(container.name ?? "").startsWith(`${project}-`);
    const selfPorts = [...new Set(published.map((port) => port.host))];
    const conflicts = new Map();
    const add = (port, holder) => {
      const key = `${port.host}/${port.protocol}`;
      if (!conflicts.has(key)) conflicts.set(key, { port, holders: [] });
      conflicts.get(key).holders.push(holder);
    };
    if (!running && Array.isArray(listeners)) {
      for (const conflict of findPortConflicts(published.map((port) => ({ id: port.id, host: port.host, protocol: port.protocol, bind: port.bind })), listeners)) {
        const port = published.find((entry) => entry.host === conflict.port && entry.protocol === conflict.protocol);
        for (const holder of portHolders(conflict, { serves, containers: dockerContainers, own, selfPorts })) add(port, holder);
      }
    }
    for (const port of published) {
      if (port.protocol !== "tcp" || !coversEveryAddress(port.bind)) continue;
      const serve = serves.find((entry) => entry.port === port.host);
      if (!serve || conflicts.get(`${port.host}/tcp`)?.holders.some((holder) => holder.kind === "serve")) continue;
      const targetPort = serveTargetPort(serve);
      add(port, { kind: "serve", address: null, serve, url: serveUrl(serve), targetPort, self: targetPort === null || selfPorts.includes(targetPort), armed: true });
    }
    if (!conflicts.size) continue;
    // A Serve target that is another app's port names that app.
    for (const holder of [...conflicts.values()].flatMap((entry) => entry.holders)) {
      if (holder.kind === "serve" && !holder.self && holder.targetPort) holder.targetApp = apps.find((other) => other.id !== app.id && (other.published ?? []).some((port) => port.host === holder.targetPort))?.id ?? null;
    }
    findings.push(portConflictFinding(app, [...conflicts.values()], { running, listeners, serves, taken, nameOf, lanAddress }));
  }
  return findings;
}

function portConflictFinding(app, conflicts, { running, listeners, serves, taken, nameOf, lanAddress }) {
  const name = app.name ?? app.id;
  const holders = conflicts.flatMap((conflict) => conflict.holders);
  const selfServe = conflicts.find((conflict) => conflict.holders.some((holder) => holder.kind === "serve" && holder.self)) ?? null;
  const first = selfServe ?? conflicts[0];
  const port = first.port;
  const serve = first.holders.find((holder) => holder.kind === "serve")?.serve ?? null;
  const tailnetName = String(serve?.dnsName ?? serves[0]?.dnsName ?? "").split(".")[0] || null;
  const home = lanAddress ? `http://${lanAddress}:${port.host}` : `port ${port.host} on your home network`;
  const plainTailnet = tailnetName ? `http://${tailnetName}:${port.host}` : `port ${port.host} over Tailscale`;
  const sentences = conflicts.map((conflict) => {
    const verb = conflict.holders.every((holder) => holder.armed) ? "is also claimed" : "is taken";
    return `Port ${conflict.port.host}${conflict.port.protocol === "udp" ? "/udp" : ""} ${verb} ${conflict.holders.map((holder) => holderWords(holder, { appName: name, nameOf })).join(", and ")}.`;
  });
  const evidence = [
    ...conflicts.map((conflict) => `${name} publishes ${conflict.port.bind === "*" ? "" : `${conflict.port.bind}:`}${conflict.port.host}/${conflict.port.protocol}${coversEveryAddress(conflict.port.bind) ? " (every address)" : ""}`),
    ...holders.map((holder) => (holder.kind === "serve"
      ? `tailscale serve: ${holder.url ?? `port ${holder.serve?.port}`} forwards to ${holder.serve?.target ?? "?"}${holder.armed ? "" : `, and tailscaled is listening on ${holder.address}:${holder.serve?.port}`}`
      : holder.kind === "container" ? `container ${holder.container.name} publishes port ${port.host}`
        : `listening on ${holder.address}:${port.host}${holder.process ? ` (${holder.process.name})` : ""}`)),
    running ? `${name} is running` : app.missingContainer ? `${name} has no container` : `${name} is not running`,
  ];
  const restartNote = running ? "" : app.stoppedAt ? " It stays stopped, as you left it." : ` Then it starts ${name}${app.missingContainer ? ", building its container again" : ""}.`;

  if (selfServe) {
    const url = serveUrl(serve) ?? `its tailnet address at port ${port.host}`;
    // app.serve.set withdraws the app's first web port; any other served port is withdrawn by number.
    const firstWeb = (app.published ?? []).find((entry) => entry.web)?.host ?? null;
    const stopServing = firstWeb === port.host
      ? { operationId: "app.serve.set", parameters: { id: app.id, enabled: false, ...(!running && !app.stoppedAt ? { start: true } : {}) } }
      : { operationId: "app.serve.withdraw", parameters: { port: port.host } };
    // On the host's own network the app binds the port itself: there is nothing to move to 127.0.0.1.
    const tailnetOnly = port.hostNetwork ? [] : [{
      operationId: "app.exposure.set",
      parameters: { id: app.id, mode: "tailnet" },
      label: `Serve ${name} only through Tailscale`,
      preview: `Moves ${name}'s port ${port.host} to this server only (127.0.0.1), where Tailscale Serve reaches it and where it does not collide with Tailscale, and keeps publishing it at ${url}. Its address stays ${url} on every device on your tailnet; it stops answering on your home network at ${home}. It recreates ${name}'s container ${running ? "and starts it again" : `and starts it${app.stoppedAt ? " (you had stopped it)" : ""}`}. Its data and settings are untouched.`,
    }];
    return finding({
      id: `port-conflict:${app.id}`,
      severity: "warning",
      title: running ? `${name} and Tailscale Serve both claim port ${port.host}` : `${name} cannot start: Tailscale Serve holds port ${port.host}`,
      detail: `${name} is ${port.hostNetwork ? `on this server's own network and listens on every address at port ${port.host} itself` : `on your home network, published on every address at port ${port.host}`}, and Tailscale Serve also publishes it on your tailnet at ${url}. On Linux, a port held on every address and the same port held on the tailnet address cannot both be had, so whichever of the two starts first keeps it and the other fails. ${running ? `${name} has it now; after a restart or a reboot it can be Tailscale, and then ${name} will not start.` : `Tailscale has it now, so ${name} cannot start.`} Pick one way in.`,
      evidence,
      fixes: [...tailnetOnly, {
        ...stopServing,
        label: "Stop serving it on the tailnet",
        preview: `Stops Tailscale Serve publishing ${url}, so port ${port.host} is ${name}'s alone. ${name} stays on your home network at ${home}, and devices on your tailnet still reach it at ${plainTailnet}, over plain HTTP: ${url} stops working.${stopServing.operationId === "app.serve.set" ? restartNote : ` Then start ${name} from its card.`} Its data and settings are untouched.`,
      }],
    });
  }

  const holder = first.holders[0];
  const free = port.id && !port.fixed ? freePortNear(port.host, { protocol: port.protocol, listeners: listeners ?? [], taken, serves }) : null;
  const stranded = holders.find((entry) => entry.kind === "serve" && !entry.self && !entry.targetApp) ?? null;
  const fixes = [];
  if (free) {
    fixes.push({
      operationId: "app.reconfigure",
      parameters: { id: app.id, values: { ports: { [port.id]: free } }, checkpoint: false },
      label: `Move it to port ${free}`,
      preview: `Changes ${name}'s port ${port.host} to ${free}, which nothing on this server uses, and recreates its container there${running ? "" : app.stoppedAt ? " (it starts; you had stopped it)" : ", which starts it"}. Its address changes: ${lanAddress ? `http://${lanAddress}:${port.host} becomes http://${lanAddress}:${free}` : `port ${port.host} becomes ${free}`}, so update any bookmarks. Whatever holds ${port.host} keeps it. Its data and other settings are untouched.`,
    });
  }
  if (stranded) {
    fixes.push({
      operationId: "app.serve.withdraw",
      parameters: { port: port.host },
      label: "Stop publishing the old tailnet address",
      preview: `Withdraws ${stranded.url ?? `the tailnet address at port ${port.host}`}, which forwards to port ${stranded.targetPort ?? "?"}, where no app BoxPilot installed answers. Nothing about any app changes. Then start ${name} from its card.`,
    });
  }
  const what = holder.kind === "container" ? `container ${holder.container.name}` : holder.kind === "process" ? `${holder.process.name}` : holder.kind === "serve" ? "that Serve entry" : holder.kind === "tailscale" ? "Tailscale" : "the program holding it";
  return finding({
    id: `port-conflict:${app.id}`,
    severity: "warning",
    title: running ? `${name} and ${what} both claim port ${port.host}` : `${name} cannot start: port ${port.host} is taken`,
    detail: `${sentences.join(" ")} ${running ? `${name} holds it now; after a restart or a reboot it may not.` : `${name} cannot start until it is free: Docker would fail with "address already in use".`}`,
    evidence,
    fixes,
    manual: port.fixed
      ? `${name}'s port ${port.host} is fixed. Stop ${what} if it should not be running, then start ${name}.`
      : holder.kind === "process" || holder.kind === "unknown"
        ? `Or stop ${what} if it should not be running (\`sudo ss -ltnup 'sport = :${port.host}'\` names it), then start ${name}.`
        : holder.kind === "container" ? `Or stop ${what} if it should not be running, then start ${name}.` : null,
  });
}

/** A moment in the server's own locale, as the owner's clock would say it. */
function when(iso) {
  return new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * Apps with data worth keeping that have not been backed up in two weeks, or ever (M35). Home said
 * "AuDHDMAP and Protec have not been backed up recently" and offered nothing to press. This is one
 * finding for all of them, with the two answers: back them up now, in one job, and back them up
 * every night from now on (a schedule for each one that has none).
 *
 * The same judgement as src/backupProtection.ts: a backup older than `staleAfterDays` is stale, and
 * an app whose volumes are all caches is never counted.
 */
/**
 * The apps the schedules back up (M48.4): one answer for Repair and for the agents' backups.coverage,
 * which disagreed - one counted app.backup.many, the other a schedule's older `subject` field.
 */
export function scheduledBackupApps(schedules = []) {
  const apps = new Set();
  for (const schedule of Array.isArray(schedules) ? schedules : []) {
    if (!schedule || schedule.enabled === false) continue;
    if (schedule.operationId === "app.backup") { const id = schedule.parameters?.id ?? schedule.parameters?.subject; if (typeof id === "string") apps.add(id); }
    if (schedule.operationId === "app.backup.many") for (const id of Array.isArray(schedule.parameters?.ids) ? schedule.parameters.ids : []) if (typeof id === "string") apps.add(id);
  }
  return apps;
}

export function backupsDue({ protection = null, schedules = [], now = Date.now(), staleAfterDays = 14 } = {}) {
  if (!protection?.available || !Array.isArray(protection.apps)) return [];
  const scheduled = scheduledBackupApps(schedules);
  const due = protection.apps.filter((app) => app.protectable).map((app) => {
    const newest = app.newestAt ? Date.parse(app.newestAt) : Number.NaN;
    const ageDays = Number.isFinite(newest) ? Math.floor((now - newest) / 86_400_000) : null;
    return { ...app, ageDays, never: app.backups === 0 || ageDays === null, scheduled: scheduled.has(app.id) };
  }).filter((app) => app.never || app.ageDays > staleAfterDays);
  if (due.length === 0) return [];
  const never = due.filter((app) => app.never);
  const naming = (list) => (list.length <= 2 ? list.map((app) => app.name).join(" and ") : `${list.slice(0, 2).map((app) => app.name).join(", ")} and ${list.length - 2} more`);
  const title = never.length === due.length
    ? `${naming(due)} ${due.length === 1 ? "has" : "have"} never been backed up`
    : `${naming(due)} ${due.length === 1 ? "has" : "have"} not been backed up recently`;
  const unscheduled = due.filter((app) => !app.scheduled);
  const names = listOf(due.map((app) => app.name));
  const slot = (index, total) => { const offset = Math.round((index * 119) / Math.max(total, 1)); return { hour: 2 + Math.floor(offset / 60), minute: offset % 60 }; };
  return [finding({
    id: "backups-due",
    severity: "warning",
    title,
    detail: `${due.length === 1 ? "This app holds" : "These apps hold"} data worth keeping, and ${due.length === 1 ? "its newest backup is" : "their newest backups are"} more than ${staleAfterDays} days old or missing. If the server's disk failed today, whatever changed since would be gone.${unscheduled.length ? ` ${listOf(unscheduled.map((app) => app.name))} ${unscheduled.length === 1 ? "has" : "have"} no backup schedule.` : " Each has a schedule, so check why it has not been running."}`,
    evidence: due.map((app) => `${app.name}: ${app.never ? "never backed up" : `newest backup ${app.ageDays} days old`}, ${app.scheduled ? "scheduled" : "no schedule"}`),
    fixes: [
      due.length === 1
        ? { operationId: "app.backup", parameters: { id: due[0].id }, label: "Back up now", preview: `Stops ${due[0].name} briefly, archives its data and configuration, starts it again, and keeps the newest copies, as many as its limit says.` }
        : { operationId: "app.backup.many", parameters: { ids: due.map((app) => app.id) }, label: "Back up now", preview: `Backs up ${names} in one job, one at a time: each is stopped briefly, its data and configuration archived, and started again, keeping the newest copies of each, as many as its limit says. One that fails does not stop the others.` },
      unscheduled.length ? {
        kind: "schedule",
        operationId: "app.backup",
        label: "Back up nightly",
        schedules: unscheduled.map((app, index) => ({ parameters: { id: app.id }, frequency: "daily", ...slot(index, unscheduled.length) })),
        preview: `Schedules a nightly backup of ${listOf(unscheduled.map((app) => app.name))} between 02:00 and 04:00, spread out so only one is stopped at a time. Each runs as a normal backup job you can see in Activity, and the first runs tonight.`,
      } : null,
    ],
  })];
}

/**
 * App backups that take more room than the owner allowed, or that will fill the backup drive
 * (ADR-026). From the last measurement, so the scan does not wake a drive to ask. Nothing is offered
 * to press here: how many to keep is a choice, and the Backups page shows what each number deletes.
 */
export function backupRoom({ backupUsage = null, protection = null } = {}, { soonDays = 30 } = {}) {
  if (!backupUsage || !Array.isArray(backupUsage.apps)) return [];
  const names = new Map((protection?.apps ?? []).map((app) => [app.id, app.name]));
  const nameOf = (id) => names.get(id) ?? id;
  const words = { server: "on this server", drive: "on the backup drive" };
  const over = backupUsage.apps.flatMap((app) => ["server", "drive"].filter((place) => app[place]?.over).map((place) => ({ ...app, place })));
  const drive = backupUsage.places?.drive;
  const soon = drive?.answered && typeof drive.fullInDays === "number" && drive.fullInDays <= soonDays;
  if (!over.length && !soon) return [];
  const largest = [...backupUsage.apps].filter((app) => app.drive?.bytes).sort((left, right) => right.drive.bytes - left.drive.bytes).slice(0, 3);
  return [finding({
    id: "backup-room",
    severity: "warning",
    title: soon ? `App backups will fill the backup drive in about ${drive.fullInDays} day${drive.fullInDays === 1 ? "" : "s"}` : `${listOf(over.map((app) => nameOf(app.id)))}: backups are over the size you set`,
    detail: soon
      ? `The drive has ${humanBytes(drive.freeBytes)} free, and the app backups add about ${humanBytes(drive.addedPerDayBytes)} a day. When it is full, new backups are no longer copied to it.`
      : "Nothing is deleted for its size alone. Delete the oldest backups, keep fewer, or raise the size.",
    evidence: [
      ...over.map((app) => `${nameOf(app.id)}: ${humanBytes(app[app.place].bytes)} ${words[app.place]}, over ${app.limits.warnGib} GiB`),
      ...(soon ? largest.map((app) => `${nameOf(app.id)}: ${humanBytes(app.drive.bytes)} on the backup drive in ${app.drive.copies + app.drive.beforeChange} backups`) : []),
    ],
    manual: "Backups → Apps → Room the backups take: set how many are kept, or delete an app's oldest.",
    view: "backups",
  })];
}

/**
 * Nobody checks that an update is really yours (M55.1).
 *
 * Signing a release is opt-in. `server/release-signer.mjs` says what that means: without a key,
 * "an update builds whatever commit the GitHub tag points at, so whoever controls the GitHub
 * account controls every server". With a key, the upgrade script refuses any tag `git verify-tag`
 * does not attribute to it, before anything on the box changes.
 *
 * BoxPilot already raises a warning when it has nowhere to send an alert (`nothingCanReachYou`).
 * This is the same kind of fact about the same box and a larger one, and until this it was only
 * ever shown, on System → BoxPilot update, where nobody who had not gone looking would see it.
 *
 * There is no one-click fix: the owner has to paste the public half of a key only they hold, which
 * is the whole point of it. So this says what to do and where.
 */
export function releasesNotChecked({ releaseSigner = null } = {}) {
  if (!releaseSigner || releaseSigner.available === false) return [];
  if (releaseSigner.signer) return [];
  return [finding({
    id: "releases-not-checked",
    severity: "warning",
    title: "An update is built from whatever GitHub says is the latest release",
    detail: "BoxPilot updates itself by building a release tag from GitHub, and no key is set for it to check, so it will build whatever that tag points at. Anyone who takes over that GitHub account, or changes what the tag points at, can make this server run their code with admin rights. The update would look ordinary. With a release key set, an update stops before anything changes unless that key signed the tag.",
    evidence: ["no release signing key is set on this server", "an update verifies nothing before it builds"],
    fixes: [],
    manual: "On System, BoxPilot update, press Release key… and paste the public half of the key you sign releases with. Keep the private half off this server.",
  })];
}

/**
 * A server that cannot look names up (2026-09-29). After a power cut the owner's server came back
 * with Tailscale's resolver in /etc/resolv.conf instead of systemd-resolved's stub, so every lookup
 * through the system resolver failed while `resolvectl query` worked: the BoxPilot upgrade could not
 * download, and an app update failed pulling its image. Nothing said why; "my network is broken"
 * was all the owner had, although Pi-hole, the house's DNS, was fine.
 *
 * `facts.nameLookups` is server/name-lookups.mjs's reading, and nameLookupVerdict says which of its
 * shapes this is. Only the owner's shape - resolved running and answering, resolv.conf not its stub
 * link - has a fix; every other one says what is wrong and what the owner does.
 */
export function nameLookupsBroken({ nameLookups = null, hostname = null } = {}) {
  const verdict = nameLookupVerdict(nameLookups);
  if (!verdict) return [];
  const host = hostname || "This server";
  const facts = nameLookups;
  const conf = facts.resolvConf ?? {};
  const resolved = facts.resolved ?? {};
  const names = (facts.names ?? []).map((entry) => entry.name);
  const servers = (conf.nameservers ?? []).join(", ");
  const offline = verdict.kind === "upstream" && verdict.internet === false;
  const dns = facts.dnsServer;
  const effect = offline
    ? "Nothing on it can reach the internet: BoxPilot cannot download its updates, Ubuntu's updates cannot be fetched, and apps cannot pull their images."
    : `Every name it looks up fails, the way curl, apt and Docker look them up (${listOf(names)} included), so BoxPilot cannot download its updates, Ubuntu's updates cannot be fetched, and apps cannot pull their images.`;
  const notAsked = "systemd-resolved, which normally answers them on Ubuntu, is running and works; it is just not being asked.";
  const cause = {
    repoint: verdict.tailscaleWrote
      ? `The cause is Tailscale: when it started with the server, it took over name lookups and left /etc/resolv.conf sending them all to its own resolver (${tailscaleResolver}), which answers nothing, because Tailscale could not read this server's own DNS settings. ${notAsked}`
      : `/etc/resolv.conf, the file that says where lookups go, is no longer the link to systemd-resolved${servers ? `: it sends them to ${servers}, which does not answer` : ""}. ${notAsked}`,
    "stub-off": `systemd-resolved can look names up, but its local listener (${stubAddress}) is switched off - setting up Pi-hole on the server itself often does that - and /etc/resolv.conf${servers ? ` sends lookups to ${servers}, which` : ""} does not answer.`,
    upstream: offline
      ? "Connections to the internet fail too, so this is the router or the internet connection, not a setting on this server. It clears by itself once the connection is back."
      : `systemd-resolved cannot get an answer from the DNS servers this server was given, although the internet itself is reachable: the DNS server your router hands out is not answering.`,
    "no-resolved": `systemd-resolved, which answers lookups on Ubuntu, is ${resolved.active ? "running without its stub file" : "not running"} here, and /etc/resolv.conf${servers ? ` sends lookups to ${servers}, which` : ""} does not answer.${verdict.tailscaleWrote ? " Tailscale wrote that file." : ""}`,
    other: "systemd-resolved answers, and /etc/resolv.conf points at it, yet lookups through the system resolver fail.",
  }[verdict.kind];
  const house = !dns ? "" : dns.running === false
    ? ` ${dns.name}, the DNS server your home network uses, is stopped too, so devices that use it cannot look names up either.`
    : dns.answers === true ? ` ${dns.name}, the DNS server the rest of your home network uses, is separate and still answering, so other devices are not affected.`
      : dns.answers === false ? ` ${dns.name}, the DNS server the rest of your home network uses, is not answering either, so other devices may be affected too.` : "";
  const confWords = conf.kind === "link" ? (conf.stub ? "/etc/resolv.conf is the link to systemd-resolved" : `/etc/resolv.conf is a link to ${conf.target}, not to systemd-resolved`)
    : conf.kind === "file" ? "/etc/resolv.conf is a plain file, not the link to systemd-resolved" : conf.kind === "missing" ? "/etc/resolv.conf is missing" : "/etc/resolv.conf could not be read";
  const stub = resolved.stubAnswers;
  const evidence = [
    ...(facts.names ?? []).map((entry) => `getent ahosts ${entry.name}: ${entry.ok ? entry.addresses.join(", ") : entry.error}`),
    confWords,
    ...(servers ? [`it sends lookups to ${servers}`] : []),
    ...(conf.generatedBy === "tailscale" ? ["the file says Tailscale wrote it"] : []),
    ...(conf.tailscaleBackup ? [`Tailscale kept the one it replaced at ${tailscaleBackupPath} (a link to ${conf.tailscaleBackup})`] : []),
    ...(facts.tailscale?.dnsWarnings ?? []).map((warning) => `Tailscale says: "${warning}"`),
    !resolved.active ? "systemd-resolved is not running" : !resolved.stubPresent ? "systemd-resolved has no stub file"
      : stub?.ok ? `systemd-resolved answers: ${names[0]} is ${stub.addresses.join(", ")}` : `systemd-resolved's listener at ${stubAddress} does not answer (${stub?.error ?? "no answer"})${resolved.resolves === true ? ", though resolvectl query works" : resolved.resolves === false ? ", and resolvectl query fails too" : ""}`,
    ...(facts.internet ? [facts.internet.reachable ? `the internet is reachable: ${facts.internet.probes.filter((probe) => probe.ok).map((probe) => `${probe.host}:${probe.port}`).join(" and ")} ${facts.internet.probes.filter((probe) => probe.ok).length === 1 ? "answers" : "answer"}` : `${facts.internet.probes.map((probe) => `${probe.host}:${probe.port}`).join(" and ")} do not answer either`] : []),
    ...(dns ? [dns.running === false ? `${dns.name} is stopped` : dns.answers === null ? `${dns.name} was not asked` : `${dns.name} ${dns.answers ? "answers" : "does not answer"}${dns.address ? ` at ${dns.address}` : ""}`] : []),
  ];
  const manual = {
    "stub-off": "Point /etc/resolv.conf at the list of real DNS servers systemd-resolved keeps: sudo ln -sfn ../run/systemd/resolve/resolv.conf /etc/resolv.conf, then check with getent hosts github.com.",
    upstream: offline
      ? "Check the router and its cable, and restart the router if other devices are offline too. Nothing on this server needs changing."
      : `Check which DNS server the router hands out: resolvectl status shows what this server was given.${dns ? ` If it is this server's own ${dns.name} and that is not answering, start ${dns.name} or fix it first.` : ""}`,
    "no-resolved": verdict.tailscaleWrote
      ? `Restart Tailscale (sudo systemctl restart tailscaled) so it sets name lookups up again, or put back the file it replaced: sudo cp --remove-destination ${tailscaleBackupPath} /etc/resolv.conf.`
      : "Start systemd-resolved (sudo systemctl enable --now systemd-resolved) and link /etc/resolv.conf to it, or put a DNS server that answers in /etc/resolv.conf.",
    other: "Check the hosts line in /etc/nsswitch.conf: it should include dns (or resolve).",
  }[verdict.kind] ?? null;
  return [finding({
    id: "name-lookups",
    severity: "critical",
    title: offline ? `${host} cannot reach the internet, so updates and app downloads fail` : `${host} cannot look up website names, so updates and app downloads fail`,
    detail: `${effect} ${cause}${house}`,
    evidence,
    fixes: verdict.kind === "repoint" ? [{
      operationId: "dns.lookups.restore",
      parameters: {},
      label: "Point name lookups back to systemd-resolved",
      preview: `Keeps the current /etc/resolv.conf as /etc/resolv.conf.boxpilot-<date and time>, makes /etc/resolv.conf the link to systemd-resolved (${stubLinkTarget}) that it is on a normal Ubuntu server, and looks ${names[0] ?? "a name"} up again. If names still do not resolve, the old file is put back. Tailscale is not restarted: its warning about DNS clears the next time it starts, when it finds systemd-resolved and uses it.${dns ? ` ${dns.name} is not touched.` : ""}`,
    }] : [],
    manual,
  })];
}

/** Where Ubuntu and systemd mount the EFI system partition, most usual first. */
const bootPartitionTargets = ["/boot/efi", "/efi", "/boot"];

/**
 * The boot partition still marked "not properly unmounted" (2026-09-29). After the power cut the
 * kernel said "FAT-fs (nvme0n1p1): Volume was not properly unmounted. Some data may be corrupt.
 * Please run fsck." about /boot/efi, and says it at every boot since: Linux never clears a FAT mark
 * it found set, and Ubuntu's boot-time check, which would, needs fsck.fat. Not a drive BoxPilot
 * mounted, so the drive checks never looked at it.
 *
 * The kernel's line is the evidence (the mark cannot be read on a mounted FAT partition: the kernel
 * keeps it set while mounted). A check since that line, recorded by the fix, answers it.
 */
export function bootPartitionUnclean({ mounts = [], unclean = null, tools = null, bootChecks = {}, fstab = [], hostname = null } = {}) {
  if (!unclean?.available || !Array.isArray(unclean.events)) return [];
  const partition = bootPartitionTargets.map((target) => mounts.find((mount) => mount.target === target && ["vfat", "msdos"].includes(String(mount.fstype ?? "").toLowerCase()))).find(Boolean);
  if (!partition?.source) return [];
  const event = unclean.events.find((entry) => entry.device === partition.source && /not properly unmounted/i.test(entry.message ?? ""));
  if (!event) return [];
  const check = bootChecks?.[partition.source];
  if (check?.clean && Date.parse(check.checkedAt) > Date.parse(event.at)) return [];
  // The last check, since the mark was made, found more than the mark: offering it again would refuse again (M48.4).
  const stuck = Boolean(check) && check.clean === false && Date.parse(check.checkedAt) > Date.parse(event.at);
  const host = hostname || "the server";
  const checker = tools?.fsckFat !== false;
  const checkedAtBoot = (fstab.find((row) => row.mountpoint === partition.target)?.pass ?? 0) > 0;
  const target = partition.target;
  return [finding({
    id: "boot-partition-mark",
    severity: "warning",
    title: "The boot partition was not cleanly unmounted",
    detail: `${target}, the small partition ${host} starts from, was in use when the server last went down without shutting down, and it still carries a "not properly unmounted" mark. Linux never clears a mark it found set, so it repeats the warning at every start until a check clears it. The partition is only written when the bootloader or a kernel is updated, so damage is unlikely, but the check is what says so.${checker ? "" : ` fsck.fat, its checker, is not installed, so the check comes first${checkedAtBoot ? "; once it is, Ubuntu also checks the partition by itself at each start, as fstab asks, and a mark like this one clears at the next reboot" : ""}.`}`,
    evidence: [
      `kernel, ${new Date(event.at).toLocaleString()}: ${event.message}`,
      `${target} is ${partition.fstype} on ${partition.source}`,
      ...(checker ? [] : ["fsck.fat not found in /usr/sbin or /sbin"]),
      ...(check ? [`last check ${new Date(check.checkedAt).toLocaleString()}${check.clean ? " (clean)" : ` (found more than the mark${Array.isArray(check.beyond) && check.beyond.length ? `: ${check.beyond.join(" / ")}` : ""})`}`] : []),
    ],
    fixes: stuck ? [] : [checker
      ? {
        operationId: "storage.boot-mark.clear",
        parameters: {},
        label: "Check and clear the boot partition's mark",
        preview: `Makes sure nothing is installing packages or updating the bootloader, then unmounts ${target} (refused, with nothing changed, if anything has a file open on it) and reads ${partition.source} with fsck.fat -n. Only if the mark is all it finds does it clear it with fsck.fat -a and check again that nothing is left. Then it mounts ${target} again and reads it. It takes under a minute and stops nothing else; anything beyond the mark is left as it is, with the check's words.`,
      }
      : {
        operationId: "apt.install",
        parameters: { packages: ["dosfstools"] },
        label: "Install the FAT checker",
        preview: `Installs the dosfstools package (fsck.fat). Nothing on ${target} is touched by this step; the check is offered next.`,
      }],
    manual: `When the check finds more than the mark, it stops, leaves ${target} as it was, and its log says what it found. To repair it anyway, from a terminal: sudo umount ${target} && sudo fsck.fat -a ${partition.source} && sudo mount ${target}.`,
  })];
}

/** Everything, worst first, with a stable order inside a severity so the list does not shuffle. */
export function detectRemediations(facts = {}) {
  // Drives mounted after one of the apps using them started: those apps hold what was there before.
  // A drive that is dead or read-only now is left to its own Reconnect, which restarts its apps.
  const broken = new Set([
    ...staleMounts(facts).map((entry) => entry.id.replace("stale-mount:", "")),
    ...readOnlyRemounts(facts).map((entry) => entry.id.replace("read-only-remount:", "")),
  ].map((name) => mountpointFor(name.startsWith("share-") ? name.slice("share-".length) : name)));
  const remountedTargets = (facts.remountedTargets ?? []).filter((target) => !broken.has(target));
  const ports = portConflicts(facts);
  const portBlocked = new Map(ports.map((entry) => [entry.id.slice("port-conflict:".length), entry]));
  const findings = [
    ...nameLookupsBroken(facts),
    ...staleMounts(facts),
    ...readOnlyRemounts(facts),
    ...bootPartitionUnclean(facts),
    ...exfatCheckerMissing(facts),
    ...flakyDrives(facts),
    ...drivesNeedingCheck(facts),
    ...containersOnStaleMounts({ ...facts, remountedTargets }),
    ...drivesNotOrderedAroundDocker(facts),
    ...vpnLeaks(facts),
    ...failedRehearsals(facts),
    ...appsWithoutContainer({ ...facts, portBlocked }),
    ...ports,
    ...backupsDue(facts),
    ...backupRoom(facts),
    ...unwritableAppFolders(facts),
    ...splitDataFolders(facts),
    ...unwritableShares(facts),
    ...permissionlessMounts(facts),
    ...nothingCanReachYou(facts),
    ...readableNotificationTarget(facts),
    ...sharesServingBackups(facts),
    ...agentsRaisedByOperators(facts),
    ...dnsLeansOnThisServer(facts),
    ...windowsCannotDiscover(facts),
    ...backupDestinationToMove(facts),
    ...releasesNotChecked(facts),
    ...managedFileDrift(facts),
  ];
  const rank = (entry) => severities.indexOf(entry.severity);
  return {
    findings: findings.sort((left, right) => rank(left) - rank(right) || left.id.localeCompare(right.id)),
    counts: {
      critical: findings.filter((entry) => entry.severity === "critical").length,
      warning: findings.filter((entry) => entry.severity === "warning").length,
      info: findings.filter((entry) => entry.severity === "info").length,
    },
  };
}

/**
 * What a finding says, as a short hash: its severity, title and evidence. A dismissal records it,
 * and a finding whose fingerprint has changed since - another app, another drop, worse - comes back.
 */
export function fingerprintOf(entry) {
  const text = JSON.stringify([entry?.severity ?? null, entry?.title ?? null, [...(entry?.evidence ?? [])].map(String).sort()]);
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
