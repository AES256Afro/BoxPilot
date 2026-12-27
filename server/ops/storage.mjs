import { readdir, readFile, realpath } from "node:fs/promises";
import { defineOperation } from "./registry.mjs";
import { devicePattern, driveDeviceTimeout, labelPattern, logicalVolumePattern, mountNamePattern, parseManagedFstab, uuidPattern } from "../tasks/storage.mjs";
import { fsSnapshotsInspect, snapshotKinds, snapshotNamePattern as fsSnapshotNamePattern } from "../tasks/fs-snapshots.mjs";
import { selfTestDevicePattern } from "../tasks/smart-selftest.mjs";
import { copyFolderPattern, oldDriveStates, verifyModes } from "../tasks/drive-copy.mjs";

/** The LV name the Storage page shows for a snapshot path (device-mapper escapes "-" as "--"). */
function snapshotNameFromPath(devicePath) {
  const base = String(devicePath ?? "").split("/").pop() ?? "";
  const index = base.search(/(?<!-)-(?!-)/);
  return (index >= 0 ? base.slice(index + 1) : base).replaceAll("--", "-");
}

const minutes = (value) => value * 60_000;
/** A network share's managed name in fstab: `share-<name>`, reconnected by share.reconnect. */
const sharePrefix = "share-";
const lsblk = "/usr/bin/lsblk";
const findmnt = process.env.BOXPILOT_FINDMNT_BINARY ?? "/usr/bin/findmnt";

/** Flatten lsblk's JSON tree into rows the page can render, children after their disk. */
export function parseLsblk(json) {
  let parsed;
  try { parsed = JSON.parse(json); } catch { return []; }
  const rows = [];
  const walk = (nodes, depth) => {
    for (const node of nodes ?? []) {
      rows.push({
        path: node.path ?? null, type: node.type ?? null, sizeBytes: node.size ?? null,
        fstype: node.fstype ?? null, uuid: node.uuid ?? null, label: node.label ?? null,
        model: node.model?.trim?.() || null, transport: node.tran ?? null,
        mountpoints: (node.mountpoints ?? []).filter(Boolean), readOnly: Boolean(node.ro), removable: Boolean(node.rm), depth,
      });
      walk(node.children, depth + 1);
    }
  };
  walk(parsed.blockdevices, 0);
  return rows;
}

/** fstab writes a space in a field as \040 (a tab as \011, a backslash as \134): the field as it is meant. */
const fstabField = (value) => (typeof value === "string" ? value.replace(/\\([0-7]{3})/g, (_match, code) => String.fromCharCode(Number.parseInt(code, 8))) : value);

/**
 * Non-comment fstab entries, with the BoxPilot-managed name attached where present. The device and
 * the mountpoint are decoded, so a share reads `//nas.lan/My Photos` and a mountpoint compares equal
 * to the one findmnt reports. This is for reading: whatever writes fstab escapes its own fields.
 */
export function parseFstab(content) {
  const managed = new Map(parseManagedFstab(content).map((entry) => [entry.line.trim(), entry.name]));
  return String(content ?? "").split("\n")
    .filter((line) => line.trim() && !line.trim().startsWith("#"))
    .map((line) => {
      const [device, mountpoint, fstype, options, , pass] = line.trim().split(/\s+/);
      // pass: whether the boot-time fsck checks it (0: never), which the boot partition's finding says.
      return { device: fstabField(device), mountpoint: fstabField(mountpoint), fstype, options, pass: Number.parseInt(pass ?? "0", 10) || 0, managedName: managed.get(line.trim()) ?? null };
    });
}

/** findmnt --real -J rows with usage. */
export function parseFindmnt(json) {
  let parsed;
  try { parsed = JSON.parse(json); } catch { return []; }
  // findmnt -J is a TREE: every mount other than / is nested under its parent's "children". This
  // used to map only the top level, which on a real machine is the root filesystem alone - so
  // /mnt/the-dump was never in this list, the stale-mount finding could never fire for it, and
  // the detached-drive alert had nothing to compare. Found by running the detector over the
  // findmnt output captured during the 2026-09-05 incident. Walk the whole tree.
  const flat = [];
  const walk = (entry) => { flat.push(entry); for (const child of entry.children ?? []) walk(child); };
  for (const entry of parsed.filesystems ?? []) walk(entry);
  return flat.map((entry) => {
    const options = typeof entry.options === "string" ? entry.options.split(",") : [];
    const filesystemOptions = typeof entry["fs-options"] === "string" ? entry["fs-options"].split(",") : null;
    return {
      target: entry.target, source: entry.source, fstype: entry.fstype,
      sizeBytes: Number(entry.size) || null, usedBytes: Number(entry.used) || null, availableBytes: Number(entry.avail) || null,
      // The options the kernel is using now, not the ones fstab asked for. A filesystem that hit
      // errors on a flaky cable turns itself read-only (errors=remount-ro) and stays mounted, and
      // without this column nothing in BoxPilot could see the difference from a healthy mount.
      options,
      // Read-only is the filesystem's own flag (FS-OPTIONS), which is what errors=remount-ro sets,
      // not the mount point's. This runs in the helper, whose ProtectSystem=strict marks every mount
      // that existed when it started read-only in its own namespace: after an upgrade restarted it
      // with the drive mounted, a healthy drive the host writes to read "ro" here and Repair called
      // it critical. The mount point's options decide only where the filesystem's were not read.
      readOnly: (filesystemOptions ?? options).includes("ro"),
    };
  });
}


/**
 * What the kernel has said about USB devices, per port, from `journalctl -k -o short-iso`.
 *
 * A drive that drops off the bus for eight seconds and comes back is the incident this server has
 * now had twice. The evidence was in the kernel log both times - "USB disconnect, device number 5"
 * and, eight seconds later, "new SuperSpeed USB device" on the same port, with the vendor and product
 * ids that name the enclosure - and nothing read it. Lines are grouped by port so two drops of one
 * drive are one story, and an over-current or reset line on that port is kept beside them, because
 * it is the difference between "change the cable" and "the port cannot power this".
 */
export function parseUsbEvents(text, { now = () => new Date(), days = 30 } = {}) {
  const cutoff = now().getTime() - days * 24 * 60 * 60 * 1000;
  const ports = new Map();
  const port = (id) => { if (!ports.has(id)) ports.set(id, { port: id, drops: [], returns: [], powerFaults: 0, resets: 0, product: null, vendorId: null, productId: null }); return ports.get(id); };
  for (const line of String(text ?? "").split("\n")) {
    const m = line.match(/^(\S+)\s+\S+\s+kernel:\s+usb (\d+-[\d.]+): (.*)$/);
    if (!m) continue;
    const at = Date.parse(m[1]);
    if (!Number.isFinite(at) || at < cutoff) continue;
    const entry = port(m[2]); const rest = m[3];
    if (/^USB disconnect/.test(rest)) entry.drops.push(new Date(at).toISOString());
    else if (/^new .*USB device number/.test(rest)) entry.returns.push(new Date(at).toISOString());
    else if (/over-?current/i.test(rest)) entry.powerFaults += 1;
    else if (/^reset /.test(rest)) entry.resets += 1;
    else if (/^New USB device found, idVendor=([0-9a-f]{4}), idProduct=([0-9a-f]{4})/.test(rest)) { const ids = rest.match(/idVendor=([0-9a-f]{4}), idProduct=([0-9a-f]{4})/); entry.vendorId = ids[1]; entry.productId = ids[2]; }
    else if (/^Product: /.test(rest)) entry.product = rest.slice("Product: ".length).trim();
  }
  // Only ports that lost something matter; the enumeration of a keyboard at boot is not an event.
  return { days, ports: [...ports.values()].filter((entry) => entry.drops.length > 0).map((entry) => ({ ...entry, lastDropAt: entry.drops.at(-1) })) };
}

/**
 * What the kernel says, as it mounts a filesystem, when that filesystem was not unmounted cleanly
 * (M26). exFAT and FAT say it outright; ext4 says it by replaying its journal or cleaning up
 * orphans; ntfs3 calls the volume dirty. One line per device: the latest.
 */
const uncleanMessages = [
  /Volume was not properly unmounted/i,
  /recovery complete/i,
  /recovery required/i,
  /orphan cleanup/i,
  /\d+ orphan inodes? deleted/i,
  /mounting fs with errors/i,
  /volume is dirty/i,
];
export function parseUncleanMounts(text) {
  const latest = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    // "exFAT-fs (sda2): ...", "EXT4-fs (sdb1): ...", and ntfs3's "ntfs3: sdc1: ..." / "ntfs3(sdc1): ...".
    const match = line.match(/^(\S+)\s+\S+\s+kernel:\s+(?:(exFAT-fs|FAT-fs|EXT[234]-fs) \(([A-Za-z0-9_-]+)\)|(ntfs3)(?:\(([A-Za-z0-9_-]+)\)|: ([A-Za-z0-9_-]+))):\s+(.*)$/);
    if (!match) continue;
    const [, stamp, driver, device, ntfs, ntfsDevice, ntfsName, message] = match;
    const at = Date.parse(stamp);
    if (!Number.isFinite(at) || !uncleanMessages.some((pattern) => pattern.test(message))) continue;
    const name = device ?? ntfsDevice ?? ntfsName;
    latest.set(name, { device: `/dev/${name}`, driver: driver ?? ntfs, at: new Date(at).toISOString(), message: `${driver ?? ntfs} (${name}): ${message.trim()}` });
  }
  return [...latest.values()];
}

export function storageOperations() {
  return [
    defineOperation({
      id: "storage.inspect", title: "Read disks and mounts", risk: "low", readOnly: true, timeoutMs: 60_000,
      description: "Drives with filesystems and UUIDs, the fstab entries, and mounted filesystems with usage.",
      run: async (_parameters, { run }) => {
        const [tree, mounts] = await Promise.all([
          run(lsblk, ["-J", "-b", "-o", "PATH,TYPE,SIZE,FSTYPE,UUID,LABEL,MODEL,TRAN,MOUNTPOINTS,RO,RM"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }),
          run(findmnt, ["--real", "-J", "-b", "-o", "TARGET,SOURCE,FSTYPE,SIZE,USED,AVAIL,OPTIONS,FS-OPTIONS"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }),
        ]);
        const fstab = await readFile("/etc/fstab", "utf8").catch(() => "");
        return {
          devices: tree.ok ? parseLsblk(tree.stdout) : [],
          mounts: mounts.ok ? parseFindmnt(mounts.stdout) : [],
          fstab: parseFstab(fstab),
        };
      },
    }),
    defineOperation({
      id: "storage.mount", title: "Mount a filesystem", risk: "medium", timeoutMs: minutes(3),
      description: `Adds a nofail fstab entry by UUID, verifies fstab still parses, and mounts at /mnt/<name> (boxpilot-backup, the backup destination, at /mnt/boxpilot/backup). A missing disk never blocks boot; Docker waits for it at boot for up to ${driveDeviceTimeout.replace("s", " seconds")} and stops before it is unmounted at shutdown.`,
      parameters: { fields: {
        uuid: { type: "string", maxLength: 40, pattern: uuidPattern },
        name: { type: "string", maxLength: 32, pattern: mountNamePattern },
        fstype: { type: "string", optional: true, maxLength: 12, pattern: /^[a-z0-9]{2,12}$/ },
        readOnly: { type: "boolean", optional: true },
        // Hand the drive to the apps user (uid/gid 1000) so containers and network shares can write
        // to it: for exFAT/FAT/NTFS as a mount option, for a Linux filesystem by chowning its top.
        appWritable: { type: "boolean", optional: true },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.mount", { uuid: parameters.uuid, name: parameters.name, fstype: parameters.fstype ?? "auto", readOnly: parameters.readOnly ?? false, appWritable: parameters.appWritable ?? false }, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.fs-snapshots.inspect", title: "Read filesystem snapshots", risk: "low", readOnly: true, timeoutMs: minutes(1),
      description: "Which btrfs filesystems and ZFS datasets exist on this server and the snapshots they hold. Empty on a server without either, which is the common case.",
      parameters: { fields: {} },
      run: (_parameters, { run }) => fsSnapshotsInspect({}, { run }),
    }),
    defineOperation({
      id: "storage.fs-snapshot.create", title: "Take a filesystem snapshot", risk: "medium", timeoutMs: minutes(2),
      description: "A read-only btrfs snapshot (under .boxpilot-snapshots on the filesystem) or a ZFS snapshot of a dataset. The target must be a filesystem this server actually mounts; a name it does not recognise is refused.",
      parameters: { fields: {
        kind: { type: "string", enum: [...snapshotKinds] },
        target: { type: "string", maxLength: 256, pattern: /^[A-Za-z0-9/][A-Za-z0-9._/-]{0,255}$/ },
        name: { type: "string", maxLength: 32, pattern: fsSnapshotNamePattern },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.fs-snapshot.create", { kind: parameters.kind, target: parameters.target, name: parameters.name }, { timeoutMs: minutes(1), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // The owner's, as rolling back to one is: an operator could otherwise remove every restore point.
      id: "storage.fs-snapshot.delete", title: "Delete a filesystem snapshot", risk: "medium", minimumRole: "owner", timeoutMs: minutes(2), confirm: (parameters) => String(parameters.name ?? ""),
      description: "Removes one snapshot: a btrfs snapshot under the managed .boxpilot-snapshots folder, or a ZFS snapshot by its @name. The filesystem's live data is untouched.",
      parameters: { fields: {
        kind: { type: "string", enum: [...snapshotKinds] },
        target: { type: "string", maxLength: 256, pattern: /^[A-Za-z0-9/][A-Za-z0-9._/-]{0,255}$/ },
        name: { type: "string", maxLength: 32, pattern: fsSnapshotNamePattern },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.fs-snapshot.delete", { kind: parameters.kind, target: parameters.target, name: parameters.name }, { timeoutMs: minutes(1), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // operator, like app.logs and logs.read: this runs in the root helper, so it reads through
      // directory permissions and would let a viewer enumerate every folder under /mnt and /srv,
      // including ones owned by somebody else. Its only caller is the install dialog, which a
      // viewer cannot submit anyway.
      id: "storage.folders", title: "List folders on a drive", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 30_000,
      description: "The folders directly inside a mounted drive or share, so a path can be picked instead of typed. Read-only, and confined to /mnt and /srv.",
      parameters: { fields: { path: { type: "string", maxLength: 512, pattern: /^\/(mnt|srv)(\/[^\0\r\n]*)?$/ } } },
      run: async (parameters) => {
        const requested = parameters.path.replace(/\/+$/, "") || "/mnt";
        if (requested.includes("/../") || requested.endsWith("/..")) throw new Error("The path cannot contain \"..\"");
        // Resolve first and re-check: a symlink under /mnt must not become a listing of /etc.
        // Fails closed — an unresolvable path is not silently treated as itself.
        const base = await realpath(requested).catch(() => null);
        if (base === null) return { path: requested, folders: [], truncated: false };
        if (!/^\/(mnt|srv)(\/|$)/.test(base)) throw new Error(`${parameters.path} resolves outside /mnt and /srv`);
        const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
        // readdir re-resolves every component in the kernel, so a component swapped for a symlink
        // between the check and the read would have been listed from somewhere else. Confirm the
        // path still resolves where it did before returning anything.
        const after = await realpath(base).catch(() => null);
        if (after !== base) throw new Error(`${parameters.path} changed while it was being read; nothing is being reported`);
        const folders = entries
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
          .map((entry) => `${base === "/" ? "" : base}/${entry.name}`)
          .sort()
          .slice(0, 200);
        return { path: base, folders, truncated: entries.length > 200 };
      },
    }),
    defineOperation({
      // operator (ADR-003): a kernel-log read.
      id: "storage.usb.events", title: "Read what the kernel says about USB drives", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 60_000,
      description: "Disconnects, returns, resets and power faults per USB port over the last thirty days, from the kernel log. Read-only. This is how a drive that keeps dropping off is named before it takes a folder with it.",
      run: async (_parameters, { run }) => {
        const journalctl = process.env.BOXPILOT_JOURNALCTL_BINARY ?? "/usr/bin/journalctl";
        // Not -k: it means this boot only, and a drive that dropped before a restart read as one that never had.
        const result = await run(journalctl, ["_TRANSPORT=kernel", "--since", "-30days", "-o", "short-iso", "--no-pager", "-g", "usb [0-9]"], { timeout: 45_000, maxBuffer: 16 * 1024 * 1024 });
        if (!result.ok && !result.stdout) return { available: false, days: 30, ports: [] };
        return { available: true, ...parseUsbEvents(result.stdout) };
      },
    }),
    defineOperation({
      // operator (ADR-003): a kernel-log read, like storage.usb.events.
      id: "storage.unclean.events", title: "Read which drives were not unmounted cleanly", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 60_000,
      description: "What the kernel said since this boot about filesystems it found not cleanly unmounted when it mounted them: exFAT and FAT say so outright, ext4 by replaying its journal. Read-only. A drive named here is worth checking before anything writes much to it again.",
      run: async (_parameters, { run }) => {
        const journalctl = process.env.BOXPILOT_JOURNALCTL_BINARY ?? "/usr/bin/journalctl";
        const result = await run(journalctl, ["-k", "-b", "-o", "short-iso", "--no-pager", "-g", "(exFAT-fs|FAT-fs|EXT[234]-fs|ntfs3)"], { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 });
        // --grep exits 1 when nothing matched, which on a healthy server is the usual answer.
        const nothingMatched = result.code === 1 && !result.stdout.trim();
        if (!result.ok && !nothingMatched) return { available: false, events: [] };
        return { available: true, events: parseUncleanMounts(result.stdout) };
      },
    }),
    defineOperation({
      // operator (ADR-003): it reads block devices as root, which nobody else can.
      id: "storage.volumes.state", title: "Read how each drive was last unmounted", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: minutes(2),
      description: "What each drive BoxPilot mounted says about itself: exFAT's not-properly-unmounted mark from its boot sector, an ext4 filesystem's state from its superblock, and when its current mount began. Read-only; nothing is unmounted or written.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("storage.volume-state", {}, { timeoutMs: minutes(1), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // M64. Low: it starts a test inside the drive's firmware, which only reads, and the drive keeps
      // serving. "all" is what a weekly schedule names, since a /dev/sdX name moves between boots.
      id: "storage.smart.selftest", title: "Run a disk self-test", risk: "low", timeoutMs: minutes(3),
      description: "Asks a disk, or every disk, to test itself. A short test takes about two minutes; a long one reads the whole disk and can take hours. The disk keeps working meanwhile, a little slower, and nothing on it is changed. The result shows under Storage → Drives after the next health check.",
      parameters: { fields: {
        device: { type: "string", maxLength: 24, pattern: new RegExp(`^(?:all|${selfTestDevicePattern.source.slice(1, -1)})$`) },
        kind: { type: "string", enum: ["short", "long"] },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.smart-selftest", { device: parameters.device, kind: parameters.kind }, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.check", title: "Check a drive", risk: "medium", timeoutMs: minutes(35),
      description: "Runs the filesystem's own read-only checker on a mounted drive and reports what it finds. Containers using the drive are stopped, file-sharing clients are disconnected (they reconnect by themselves), the drive is unmounted for the check, then mounted again and the containers started. Nothing is repaired or written; that is a separate decision with the report in hand.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.check", { name: parameters.name }, { timeoutMs: minutes(33), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // Medium, like the check: the apps using the drive stop while it is unmounted. Nothing is written.
      id: "storage.test-drive", title: "Test a drive for bad sectors", risk: "medium", timeoutMs: minutes(25),
      description: "Reads a drive to find out whether its errors are old or current: every place that failed before, from the drive's own logs and this server's, and then 2,000 places spread over the whole disk. Names the files on sectors that do not read, and stops early once the drive is clearly failing. Containers using the drive are stopped, file-sharing clients are disconnected (they reconnect by themselves), the drive is unmounted for the test, then mounted again and the containers started. Usually takes a minute or two, up to fifteen on a failing drive. Nothing on the drive is written.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.test-drive", { name: parameters.name }, { timeoutMs: minutes(23), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // The EFI system partition after a power cut (2026-09-29): Linux repeats "Volume was not
      // properly unmounted" at every boot until a repairing check clears the mark. Not a managed
      // drive, so not storage.dirty-mark.clear: nothing BoxPilot mounted, and no app uses it.
      id: "storage.boot-mark.clear", title: "Check and clear the boot partition's mark", risk: "medium", timeoutMs: minutes(8),
      description: "For the FAT boot partition (/boot/efi) still marked \"not properly unmounted\" after a power cut. Refused while packages are being installed or the bootloader updated, since they write there. Unmounts it (refused, with nothing changed, if anything has a file open on it), reads it with fsck.fat -n, and only if the mark is all it finds repairs it with fsck.fat -a, then mounts it again and records the check.",
      parameters: { fields: {} },
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("storage.boot-mark-clear", {}, { timeoutMs: minutes(7), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // Its own operation and its own confirmation, not a step of the check: it writes to the drive.
      // Two checker passes of up to 25 minutes each, the read-only one and fsck.exfat -y, and the stop,
      // unmount, mount and start around them: a 33-minute limit could run out mid-repair.
      id: "storage.dirty-mark.clear", title: "Clear a drive's not-properly-unmounted mark", risk: "medium", timeoutMs: minutes(60),
      description: "For an exFAT drive whose check came back clean but which still carries the mark Linux keeps until a repairing check clears it. With the drive unmounted as for a check, runs the read-only check again and, only if it still finds nothing wrong, fsck.exfat -y, which on a consistent drive changes the mark and nothing else. A drive with real damage is refused and left as it is.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.clear-mark", { name: parameters.name }, { timeoutMs: minutes(58), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.remount", title: "Reconnect a drive", risk: "medium", timeoutMs: minutes(10),
      description: "Mounts a managed drive again from its fstab entry, which finds the drive by UUID wherever the kernel has put it: the fix for a drive that dropped off USB and came back under another name, one the kernel turned read-only after errors, and one that is simply busy. It first checks the drive is connected, then stops the containers using the folder, disconnects file-sharing clients from it (they reconnect by themselves), unmounts it on the host, mounts it again, proves it reads and is writable, and starts the containers again. A mount whose drive is gone is detached lazily; a healthy one that something else still holds is left as it was, with what holds it named. The fstab entry and everything on the drive are unchanged. Given a network share (share-<name>), it reconnects the share the way Reconnect a network share does.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      // A network share has its own reconnect (share.reconnect), which the drive task refuses. Asked
      // for a share, this does what was meant: "Try again" on a failed "Reconnect a drive" for
      // share-boxpilot-backup repeated the same refusal three times on the owner's server.
      run: (parameters, { runUnit, jobLog }) => (parameters.name.startsWith(sharePrefix)
        ? runUnit.runTask("share.reconnect", { name: parameters.name.slice(sharePrefix.length) }, { timeoutMs: minutes(3), logPath: jobLog?.path ?? null })
        : runUnit.runTask("storage.remount", { name: parameters.name }, { timeoutMs: minutes(9), logPath: jobLog?.path ?? null })),
    }),
    defineOperation({
      // Repair's fix for an exFAT/FAT/NTFS drive mounted without an owner (M35): "Remount it" used
      // to mount the same line again and change nothing.
      id: "storage.writable", title: "Let apps write to a drive", risk: "medium", timeoutMs: minutes(10),
      description: "For an exFAT, FAT or NTFS drive, which keep no owners of their own: adds uid=1000,gid=1000 to its fstab entry so every file on it belongs to the user apps run as, then reconnects the drive the way Reconnect does (the apps using it are stopped and started again, file-sharing clients reconnect by themselves) and checks the folder's new owner. fstab is copied beside itself first and checked with findmnt --verify; the old entry is put back if the drive will not mount with the new one. Nothing on the drive is written.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.writable", { name: parameters.name }, { timeoutMs: minutes(9), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // The migration for drive entries written before the ordering existed (M26), offered on
      // Repair for a drive an app uses. Running it again changes nothing.
      id: "storage.docker-order.apply", title: "Make apps wait for their drives", risk: "medium", timeoutMs: minutes(3),
      description: `Makes this server connect each drive BoxPilot mounted before Docker starts its apps, waiting for the drive at most ${driveDeviceTimeout.replace("s", " seconds")}, and stop Docker before disconnecting the drive at shutdown. The list of drives is copied first and put back if Ubuntu does not take the change. Nothing is unmounted or restarted; network shares and entries you wrote yourself are left alone.`,
      parameters: { fields: {} },
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("storage.docker-order", {}, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // The upgrade script makes this move itself; this is for an install whose upgrade could not
      // (the share was in use) or ran an older upgrade script that did not know to.
      id: "storage.backup.relocate", title: "Move the backup destination", risk: "medium", timeoutMs: minutes(4),
      description: "Moves the backup destination's fstab entry from /mnt/boxpilot-backup to /mnt/boxpilot/backup, where BoxPilot's root helper can use it without needing the NAS to be on when it starts. The mount is released first and left alone if something is using it; fstab is saved beside itself, checked after the change, and put back if the new mount point does not come up. Nothing on the share or drive is touched.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("storage.backup-relocate", {}, { timeoutMs: minutes(3), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.unmount", title: "Unmount a managed filesystem", risk: "medium", timeoutMs: minutes(3),
      description: "Unmounts /mnt/<name> and removes the fstab entry BoxPilot added. Entries you created yourself are refused.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.unmount", { name: parameters.name }, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.safely-remove", title: "Safely remove a drive", risk: "medium", timeoutMs: minutes(4),
      description: "Unmounts /mnt/<name> and puts its disk to sleep, so it can be switched off or unplugged. Its fstab entry is kept, so it mounts again at the next start, or with storage.remount. Refused while an app uses it.",
      parameters: { fields: { name: { type: "string", maxLength: 32, pattern: mountNamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.safely-remove", { name: parameters.name }, { timeoutMs: minutes(3), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // Six hours, and no "more time": the task stops itself inside them, so the job never runs out,
      // and the next run continues the copy. A running job cannot be stopped, so it is not given twelve.
      id: "storage.copy-drive", title: "Copy a drive to another drive", risk: "medium", timeoutMs: minutes(6 * 60),
      description: "Copies everything on /mnt/<from> onto /mnt/<to>, or into a new folder on it, with rsync, then compares the two by size and time, or by contents. Files that cannot be read are listed by name rather than stopping the copy. Run again, it continues where it stopped. Writes only onto an empty drive or folder, or one holding this drive's own copy, and deletes nothing.",
      parameters: { fields: {
        from: { type: "string", maxLength: 32, pattern: mountNamePattern },
        to: { type: "string", maxLength: 32, pattern: mountNamePattern },
        folder: { type: "string", optional: true, nullable: true, maxLength: 259, pattern: copyFolderPattern },
        verify: { type: "string", optional: true, enum: [...verifyModes] },
        retryUnreadable: { type: "boolean", optional: true },
      } },
      run: (parameters, { runUnit, jobLog }) => {
        // The task stops rsync inside this and keeps two minutes to write down where it got to.
        const budgetMs = minutes(6 * 60 - 2);
        return runUnit.runTask("storage.copy-drive", {
          from: parameters.from, to: parameters.to, folder: parameters.folder ?? null,
          verify: parameters.verify ?? "sizes", retryUnreadable: parameters.retryUnreadable ?? false, budgetMs,
        }, { timeoutMs: budgetMs, logPath: jobLog?.path ?? null });
      },
    }),
    defineOperation({
      id: "storage.swap-drive", title: "Put a drive's copy in its place", risk: "medium", timeoutMs: minutes(120),
      description: "After storage.copy-drive: stops the apps using either drive, brings over what changed with the old drive read-only, and swaps the two fstab entries, so the copy mounts at /mnt/<from> and apps, shares and schedules keep their paths. The old drive's entry is kept as <keepAs>, mounted there or safely removed. fstab is saved first and put back if the copy does not mount.",
      parameters: { fields: {
        from: { type: "string", maxLength: 32, pattern: mountNamePattern },
        to: { type: "string", maxLength: 32, pattern: mountNamePattern },
        keepAs: { type: "string", maxLength: 32, pattern: mountNamePattern },
        old: { type: "string", optional: true, enum: [...oldDriveStates] },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.swap-drive", { from: parameters.from, to: parameters.to, keepAs: parameters.keepAs, old: parameters.old ?? "removed" }, { timeoutMs: minutes(118), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.format", title: "Erase and format a disk", risk: "high", confirm: (parameters) => parameters.device, timeoutMs: minutes(35),
      description: "Wipes every filesystem signature on the device and creates a fresh ext4. Everything on it is destroyed. Refused while anything on the device is mounted.",
      parameters: { fields: {
        device: { type: "string", maxLength: 32, pattern: devicePattern },
        label: { type: "string", optional: true, nullable: true, maxLength: 16, pattern: labelPattern },
        // Which disk this was when it was staged, read by the web process (index.mjs prepare hook).
        identity: { type: "object", optional: true, nullable: true, validate: (value) => (Object.entries(value).every(([key, field]) => ["serial", "wwn", "size", "model"].includes(key) && (field === null || (typeof field === "string" && field.length <= 128))) ? null : "must name only the disk's serial, wwn, size and model") },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.format", { device: parameters.device, label: parameters.label ?? null, identity: parameters.identity ?? null }, { timeoutMs: minutes(32), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.swapfile.set", title: "Create or remove the swap file", risk: "medium", timeoutMs: minutes(10),
      description: "Creates /swap.boxpilot with a nofail fstab entry and enables it, or removes the one BoxPilot created.",
      parameters: { fields: {
        sizeGiB: { type: "number", optional: true, nullable: true, validate: (value) => (Number.isInteger(value) && value >= 1 && value <= 64 ? null : "must be a whole number of GiB between 1 and 64") },
        remove: { type: "boolean", optional: true },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.swapfile", { sizeGiB: parameters.sizeGiB ?? null, remove: parameters.remove ?? false }, { timeoutMs: minutes(8), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.lvm.extend", title: "Use the rest of the disk", risk: "medium", timeoutMs: minutes(12),
      description: "Grows a mounted LVM logical volume into all unallocated space of its volume group and resizes the filesystem online (lvextend -r). No reboot, no data loss.",
      parameters: { fields: { path: { type: "string", maxLength: 80, pattern: logicalVolumePattern }, reserveGiB: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= 0 && value <= 1024 ? null : "must be a whole number of GiB between 0 and 1024") } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.lvm-extend", { path: parameters.path, reserveGiB: parameters.reserveGiB ?? 32 }, { timeoutMs: minutes(10), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.lvm.snapshot.create", title: "Take a snapshot", risk: "medium", timeoutMs: minutes(6),
      description: "Creates a copy-on-write LVM snapshot of a logical volume (lvcreate -s), a restore point you can roll back to. It uses free space in the volume group and fills up as the origin changes.",
      parameters: { fields: {
        path: { type: "string", maxLength: 80, pattern: logicalVolumePattern },
        sizeGiB: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= 1 && value <= 2048 ? null : "must be a whole number of GiB between 1 and 2048") },
        suffix: { type: "string", optional: true, nullable: true, maxLength: 24, pattern: /^[a-z0-9-]{1,24}$/ },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.lvm-snapshot-create", { path: parameters.path, sizeGiB: parameters.sizeGiB ?? 10, suffix: parameters.suffix ?? null }, { timeoutMs: minutes(5), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.lvm.snapshot.delete", title: "Remove a snapshot", risk: "medium", minimumRole: "owner", confirm: (parameters) => snapshotNameFromPath(parameters.path), timeoutMs: minutes(6),
      description: "Removes a BoxPilot snapshot and frees its space in the volume group.",
      parameters: { fields: { path: { type: "string", maxLength: 120, pattern: /^\/dev\/mapper\/[A-Za-z0-9._+-]+-boxpilot--snap--[A-Za-z0-9._+-]+$/ } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.lvm-snapshot-delete", { path: parameters.path }, { timeoutMs: minutes(5), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.lvm.snapshot.rollback", title: "Roll back to a snapshot", risk: "high", confirm: (parameters) => snapshotNameFromPath(parameters.path), timeoutMs: minutes(6),
      description: "Puts the volume back as it was when the snapshot was taken. Everything written since is lost. The system volume goes back at the next restart.",
      parameters: { fields: { path: { type: "string", maxLength: 120, pattern: /^\/dev\/mapper\/[A-Za-z0-9._+-]+-boxpilot--snap--[A-Za-z0-9._+-]+$/ } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.lvm-snapshot-rollback", { path: parameters.path }, { timeoutMs: minutes(5), logPath: jobLog?.path ?? null }),
    }),
  ];
}
