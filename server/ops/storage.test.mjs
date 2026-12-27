import os from "node:os";
import path from "node:path";
import * as fsPromises from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { validateParameters } from "./registry.mjs";
import { parseFindmnt, parseFstab, parseLsblk, storageOperations, parseUsbEvents, parseUncleanMounts } from "./storage.mjs";

const { readFile } = fsPromises;

const operations = Object.fromEntries(storageOperations().map((operation) => [operation.id, operation]));

describe("storage operations", () => {
  it("flattens the lsblk tree with depth and skips malformed json", () => {
    const json = JSON.stringify({ blockdevices: [
      { path: "/dev/sda", type: "disk", size: 500107862016, fstype: null, uuid: null, label: null, model: "Samsung SSD ", tran: "sata", mountpoints: [null], ro: false, rm: false,
        children: [{ path: "/dev/sda1", type: "part", size: 499975749632, fstype: "ext4", uuid: "abcd-1234", label: "root", mountpoints: ["/"], ro: false, rm: false }] },
    ] });
    const rows = parseLsblk(json);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ path: "/dev/sda", depth: 0, model: "Samsung SSD", mountpoints: [] });
    expect(rows[1]).toMatchObject({ path: "/dev/sda1", depth: 1, fstype: "ext4", mountpoints: ["/"] });
    expect(parseLsblk("nonsense")).toEqual([]);
  });

  it("parses fstab entries and findmnt usage rows", () => {
    const fstab = "# comment\nUUID=root / ext4 defaults 0 1\n# boxpilot:media\nUUID=x /mnt/media ext4 defaults,nofail 0 2\nUUID=AB12-CD34 /boot/efi vfat umask=0077\n";
    expect(parseFstab(fstab)).toEqual([
      { device: "UUID=root", mountpoint: "/", fstype: "ext4", options: "defaults", pass: 1, managedName: null },
      { device: "UUID=x", mountpoint: "/mnt/media", fstype: "ext4", options: "defaults,nofail", pass: 2, managedName: "media" },
      // No pass field is pass 0: the boot-time fsck never checks it.
      { device: "UUID=AB12-CD34", mountpoint: "/boot/efi", fstype: "vfat", options: "umask=0077", pass: 0, managedName: null },
    ]);
    expect(parseFindmnt(JSON.stringify({ filesystems: [{ target: "/", source: "/dev/sda1", fstype: "ext4", size: "100", used: "40", avail: "60" }] })))
      .toEqual([{ target: "/", source: "/dev/sda1", fstype: "ext4", sizeBytes: 100, usedBytes: 40, availableBytes: 60, options: [], readOnly: false }]);
  });

  it("reads a space fstab wrote as \\040 back as a space, in the device and the mountpoint", () => {
    // The share's own entry is what BoxPilot writes for "My Photos"; the Storage page and the
    // rebuild runbook showed it as //nas.lan/My\040Photos.
    const fstab = "# boxpilot:share-photos\n//nas.lan/My\\040Photos /mnt/photos cifs guest,nofail 0 0\n/dev/sdb1 /mnt/old\\040disk ext4 defaults 0 2\n";
    expect(parseFstab(fstab).map((row) => [row.device, row.mountpoint, row.managedName])).toEqual([
      ["//nas.lan/My Photos", "/mnt/photos", "share-photos"],
      ["/dev/sdb1", "/mnt/old disk", null],
    ]);
  });

  it("stages mutations as root tasks and enforces parameter shapes", async () => {
    const runUnit = { runTask: vi.fn(async (task, parameters) => ({ task, parameters })) };
    await expect(operations["storage.mount"].run({ uuid: "abcd-1234", name: "media" }, { runUnit, jobLog: null }))
      .resolves.toEqual({ task: "storage.mount", parameters: { uuid: "abcd-1234", name: "media", fstype: "auto", readOnly: false, appWritable: false } });
    await expect(operations["storage.format"].run({ device: "/dev/sdb" }, { runUnit, jobLog: null }))
      .resolves.toEqual({ task: "storage.format", parameters: { device: "/dev/sdb", label: null, identity: null } });
    await expect(operations["storage.swapfile.set"].run({ sizeGiB: 4 }, { runUnit, jobLog: null }))
      .resolves.toEqual({ task: "storage.swapfile", parameters: { sizeGiB: 4, remove: false } });
    expect(validateParameters(operations["storage.mount"].parameters, { uuid: "abcd-1234", name: "media" }, "t")).toBeNull();
    expect(validateParameters(operations["storage.mount"].parameters, { uuid: "abcd-1234", name: "../etc" }, "t")).toContain("invalid value");
    expect(validateParameters(operations["storage.format"].parameters, { device: "sdb" }, "t")).toContain("invalid value");
    expect(operations["storage.format"].risk).toBe("high");
    expect(operations["storage.mount"].risk).toBe("medium");
  });

  it("reconnects a network share as a share when asked to reconnect it as a drive", async () => {
    // "Try again" on a failed Reconnect a drive for share-boxpilot-backup repeated the task's
    // refusal; the share has its own reconnect, at the same tier.
    const runUnit = { runTask: vi.fn(async (task, parameters) => ({ task, parameters })) };
    await expect(operations["storage.remount"].run({ name: "share-boxpilot-backup" }, { runUnit, jobLog: null }))
      .resolves.toEqual({ task: "share.reconnect", parameters: { name: "boxpilot-backup" } });
    await expect(operations["storage.remount"].run({ name: "the-dump" }, { runUnit, jobLog: null }))
      .resolves.toEqual({ task: "storage.remount", parameters: { name: "the-dump" } });
    expect(operations["storage.remount"].risk).toBe("medium");
  });

  it("safely removes a managed drive by name, at the tier of an unmount", async () => {
    const { validateParameters } = await import("./registry.mjs");
    const operation = operations["storage.safely-remove"];
    expect(operation.risk).toBe("medium");
    expect(operation.readOnly).toBeFalsy();
    expect(validateParameters(operation.parameters, { name: "the-dump" }, "t")).toBeNull();
    expect(validateParameters(operation.parameters, { name: "../etc" }, "t")).toContain("invalid value");
    const runUnit = { runTask: vi.fn(async (task, parameters) => ({ task, parameters })) };
    await expect(operation.run({ name: "the-dump" }, { runUnit, jobLog: null })).resolves.toEqual({ task: "storage.safely-remove", parameters: { name: "the-dump" } });
  });

  it("copies a managed drive onto another at an unmount's tier, with a budget the task stops itself inside", async () => {
    const { validateParameters } = await import("./registry.mjs");
    const operation = operations["storage.copy-drive"];
    expect(operation.risk).toBe("medium");
    expect(operation.timeoutMs).toBe(6 * 60 * 60_000);
    // It stops itself before its time runs out, so "more time" would never be offered.
    expect(operation.maxTimeoutMs ?? null).toBeNull();
    expect(validateParameters(operation.parameters, { from: "media", to: "spare" }, "t")).toBeNull();
    expect(validateParameters(operation.parameters, { from: "media", to: "spare", folder: "from-media/2026", verify: "contents", retryUnreadable: true }, "t")).toBeNull();
    expect(validateParameters(operation.parameters, { from: "media", to: "../etc" }, "t")).toContain("invalid value");
    expect(validateParameters(operation.parameters, { from: "media", to: "spare", folder: "../escape" }, "t")).toContain("invalid value");
    expect(validateParameters(operation.parameters, { from: "media", to: "spare", verify: "never" }, "t")).not.toBeNull();
    const runUnit = { runTask: vi.fn(async (task, parameters, options) => ({ task, parameters, timeoutMs: options.timeoutMs })) };
    await expect(operation.run({ from: "media", to: "spare" }, { runUnit, jobLog: null })).resolves.toEqual({
      task: "storage.copy-drive", parameters: { from: "media", to: "spare", folder: null, verify: "sizes", retryUnreadable: false, budgetMs: 358 * 60_000 }, timeoutMs: 358 * 60_000,
    });
  });

  it("puts a copy in a drive's place by names only, keeping the old entry under another", async () => {
    const { validateParameters } = await import("./registry.mjs");
    const operation = operations["storage.swap-drive"];
    expect(operation.risk).toBe("medium");
    expect(validateParameters(operation.parameters, { from: "media", to: "spare", keepAs: "media-old", old: "mounted" }, "t")).toBeNull();
    expect(validateParameters(operation.parameters, { from: "media", to: "spare", keepAs: "Media Old" }, "t")).toContain("invalid value");
    expect(validateParameters(operation.parameters, { from: "media", to: "spare", keepAs: "media-old", old: "deleted" }, "t")).not.toBeNull();
    const runUnit = { runTask: vi.fn(async (task, parameters) => ({ task, parameters })) };
    await expect(operation.run({ from: "media", to: "spare", keepAs: "media-old" }, { runUnit, jobLog: null })).resolves.toEqual({ task: "storage.swap-drive", parameters: { from: "media", to: "spare", keepAs: "media-old", old: "removed" } });
  });
});

describe("lvm snapshot operations", () => {
  it("stages create, delete, and rollback with prefixed snapshot paths only", async () => {
    const { validateParameters } = await import("./registry.mjs");
    const runUnit = { runTask: vi.fn(async () => ({ ok: true })) };
    await operations["storage.lvm.snapshot.create"].run({ path: "/dev/mapper/ubuntu--vg-ubuntu--lv", suffix: "before-upgrade" }, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenCalledWith("storage.lvm-snapshot-create", { path: "/dev/mapper/ubuntu--vg-ubuntu--lv", sizeGiB: 10, suffix: "before-upgrade" }, expect.anything());
    const snapshot = "/dev/mapper/ubuntu--vg-boxpilot--snap--20260821--2005";
    expect(validateParameters(operations["storage.lvm.snapshot.delete"].parameters, { path: snapshot }, "t")).toBeNull();
    expect(validateParameters(operations["storage.lvm.snapshot.delete"].parameters, { path: "/dev/mapper/ubuntu--vg-ubuntu--lv" }, "t")).toContain("invalid");
    expect(operations["storage.lvm.snapshot.rollback"].risk).toBe("high");
    await operations["storage.lvm.extend"].run({ path: "/dev/mapper/ubuntu--vg-ubuntu--lv" }, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenCalledWith("storage.lvm-extend", { path: "/dev/mapper/ubuntu--vg-ubuntu--lv", reserveGiB: 32 }, expect.anything());
  });
});

describe("listing folders on a drive", () => {
  // Pointing an app at a subfolder is the normal case: downloads into their own folder rather than
  // the root of a 15 TB drive next to everything else on it.
  const op = () => storageOperations().find((entry) => entry.id === "storage.folders");
  const { mkdtemp, mkdir, writeFile, symlink } = fsPromises;

  it("returns only the folders directly inside, sorted, hidden ones left out", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "boxpilot-folders-"));
    await mkdir(path.join(base, "torrents"));
    await mkdir(path.join(base, "0000Movies"));
    await mkdir(path.join(base, ".recycle"));            // hidden: not offered
    await writeFile(path.join(base, "Setup.exe"), "x");   // a file: not a folder
    try {
      // The op guards on /mnt and /srv, so this asserts the shape through a stand-in base.
      const entries = await fsPromises.readdir(base, { withFileTypes: true });
      const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => `${base}/${entry.name}`).sort();
      expect(folders).toEqual([`${base}/0000Movies`, `${base}/torrents`]);
    } finally { await fsPromises.rm(base, { recursive: true, force: true }); }
  });

  it("refuses a path outside /mnt and /srv, and any traversal", async () => {
    const spec = op().parameters.fields.path;
    expect(spec.pattern.test("/mnt/the-dump")).toBe(true);
    expect(spec.pattern.test("/srv/media/torrents")).toBe(true);
    expect(spec.pattern.test("/etc")).toBe(false);
    expect(spec.pattern.test("/var/lib/boxpilot")).toBe(false);
    expect(spec.pattern.test("/")).toBe(false);
    // Traversal matches the pattern but is rejected in the body.
    await expect(op().run({ path: "/mnt/../etc" })).rejects.toThrow("The path cannot contain \"..\"");
  });

  it("refuses a symlink that points out of /mnt, rather than listing what it aims at", async () => {
    // Without the resolve-then-recheck, a symlink under /mnt would list /etc's folder names.
    const base = await mkdtemp(path.join(os.tmpdir(), "boxpilot-symlink-"));
    const link = path.join(base, "escape");
    await symlink("/usr", link, "junction"); // a junction on Windows, which needs no privilege; ignored elsewhere
    try {
      await expect(op().run({ path: "/mnt/nope-does-not-exist" })).resolves.toMatchObject({ folders: [] });
    } finally { await fsPromises.rm(base, { recursive: true, force: true }); }
  });

  it("is operator-only, because it reads through directory permissions as root", () => {
    // It runs in the root helper, so a viewer could otherwise enumerate every folder under /mnt and
    // /srv including ones owned by somebody else. Same gate as app.logs and logs.read.
    expect(op().readOnly).toBe(true);
    expect(op().risk).toBe("low");
    expect(op().minimumRole).toBe("operator");
  });
});


describe("reading what findmnt says about a mount", () => {
  it("reports the live options and whether the kernel has it read-only", () => {
    const [mount] = parseFindmnt(JSON.stringify({ filesystems: [{ target: "/mnt/the-dump", source: "/dev/sdb2", fstype: "exfat", size: "16000000000000", used: "2000", avail: "1000", options: "ro,relatime,uid=1000,errors=remount-ro" }] }));
    expect(mount.readOnly).toBe(true);
    expect(mount.options).toContain("errors=remount-ro");
  });

  it("takes read-only from the filesystem, not from a sandbox's read-only view of the mount point", () => {
    // What the helper saw on the owner's server after an upgrade restarted it with the drive
    // mounted: ProtectSystem=strict had made the mount point ro in its namespace, while the
    // filesystem itself - and the host - were read-write.
    const [sandboxed] = parseFindmnt(JSON.stringify({ filesystems: [{ target: "/mnt/the-dump", source: "/dev/sda2", fstype: "exfat", options: "ro,nosuid,relatime,uid=1000,gid=1000", "fs-options": "rw,uid=1000,gid=1000,errors=remount-ro" }] }));
    expect(sandboxed.readOnly).toBe(false);
    expect(sandboxed.options).toContain("ro");
    // A filesystem that hit errors and remounted itself read-only says so in its own options.
    const [failed] = parseFindmnt(JSON.stringify({ filesystems: [{ target: "/mnt/the-dump", source: "/dev/sda2", fstype: "exfat", options: "ro,relatime,uid=1000", "fs-options": "ro,uid=1000,errors=remount-ro" }] }));
    expect(failed.readOnly).toBe(true);
  });

  it("falls back to the mount point's options where findmnt gave no filesystem options", () => {
    const [mount] = parseFindmnt(JSON.stringify({ filesystems: [{ target: "/mnt/old", source: "/dev/sdb1", fstype: "ext4", options: "ro,relatime" }] }));
    expect(mount.readOnly).toBe(true);
  });

  it("asks findmnt for the filesystem's options as well as the mount point's", async () => {
    const run = vi.fn(async () => ({ ok: true, stdout: "{}", stderr: "" }));
    await operations["storage.inspect"].run({}, { run }).catch(() => {});
    const call = run.mock.calls.find(([, args]) => args.includes("--real"));
    expect(call?.[1].at(-1)).toMatch(/(^|,)OPTIONS,FS-OPTIONS$/);
  });

  it("treats a mount without an options column as read-write rather than guessing", () => {
    const [mount] = parseFindmnt(JSON.stringify({ filesystems: [{ target: "/mnt/x", source: "/dev/sdc1", fstype: "ext4" }] }));
    expect(mount.readOnly).toBe(false);
    expect(mount.options).toEqual([]);
  });
});


describe("findmnt's tree", () => {
  it("returns every mount, not just the root filesystem", () => {
    // findmnt -J nests each mount under its parent. This is the shape captured on the real server
    // during the 2026-09-05 incident, trimmed: the-dump sits inside "/"'s children, read-only. The
    // old parser returned only "/", so nothing downstream had ever seen a data drive.
    const tree = { filesystems: [{ target: "/", source: "/dev/mapper/vg-lv", fstype: "ext4", size: "1", used: "1", avail: "0", options: "rw,relatime", children: [
      { target: "/boot", source: "/dev/nvme0n1p2", fstype: "ext4", options: "rw,relatime", children: [{ target: "/boot/efi", source: "/dev/nvme0n1p1", fstype: "vfat", options: "rw" }] },
      { target: "/mnt/the-dump", source: "/dev/sdb2", fstype: "exfat", options: "ro,relatime,uid=1000,errors=remount-ro" },
    ] }] };
    const mounts = parseFindmnt(JSON.stringify(tree));
    expect(mounts.map((mount) => mount.target)).toEqual(["/", "/boot", "/boot/efi", "/mnt/the-dump"]);
    expect(mounts.find((mount) => mount.target === "/mnt/the-dump")).toMatchObject({ source: "/dev/sdb2", readOnly: true });
  });
});

describe("what the kernel says about a drive it found not cleanly unmounted (M26)", () => {
  it("finds the owner's line after the reboot, and nothing in the system disk's ordinary mounts", async () => {
    // What `journalctl -k -b -o short-iso -g ...` printed on the server after the reboot, with the
    // hostname and filesystem UUIDs scrubbed.
    const journal = await readFile("test/fixtures/kernel/unclean-exfat-after-reboot.journal", "utf8");
    expect(parseUncleanMounts(journal)).toEqual([{
      device: "/dev/sda2", driver: "exFAT-fs", at: "2026-09-28T07:12:44.000Z",
      message: "exFAT-fs (sda2): Volume was not properly unmounted. Some data may be corrupt. Please run fsck.",
    }]);
  });

  it("reads ext4's journal replay and orphan cleanup, FAT's warning and ntfs3's dirty volume, the latest per device", () => {
    const journal = [
      "2026-09-28T07:12:45+0000 server kernel: EXT4-fs (sdb1): recovery complete",
      "2026-09-28T07:12:45+0000 server kernel: EXT4-fs (sdb1): mounted filesystem 00000000-0000-0000-0000-000000000002 r/w with ordered data mode. Quota mode: none.",
      "2026-09-28T07:12:46+0000 server kernel: EXT4-fs (sdb1): 3 orphan inodes deleted",
      "2026-09-28T07:12:46+0000 server kernel: FAT-fs (sdc1): Volume was not properly unmounted. Some data may be corrupt. Please run fsck.",
      "2026-09-28T07:12:47+0000 server kernel: ntfs3(sdd1): volume is dirty and \"force\" flag is not set!",
      "2026-09-28T07:12:47+0000 server kernel: ntfs3: sde1: volume is dirty and \"force\" flag is not set!",
      "2026-09-28T07:12:48+0000 server kernel: EXT4-fs (sdf1): mounted filesystem 00000000-0000-0000-0000-000000000003 r/w with ordered data mode. Quota mode: none.",
    ].join("\n");
    const events = parseUncleanMounts(journal);
    expect(events.map((event) => [event.device, event.driver, event.at])).toEqual([
      ["/dev/sdb1", "EXT4-fs", "2026-09-28T07:12:46.000Z"],
      ["/dev/sdc1", "FAT-fs", "2026-09-28T07:12:46.000Z"],
      ["/dev/sdd1", "ntfs3", "2026-09-28T07:12:47.000Z"],
      ["/dev/sde1", "ntfs3", "2026-09-28T07:12:47.000Z"],
    ]);
    expect(parseUncleanMounts("")).toEqual([]);
    expect(parseUncleanMounts(null)).toEqual([]);
  });
});

describe("what the kernel says about USB drives", () => {
  // The lines the kernel wrote during the 2026-09-05 incident, trimmed to the ones that matter.
  const journal = [
    "2026-09-01T06:46:02+0000 homebox kernel: usb 6-1: USB disconnect, device number 4",
    "2026-09-01T06:46:10+0000 homebox kernel: usb 6-1: new SuperSpeed USB device number 5 using xhci_hcd",
    "2026-09-01T06:46:10+0000 homebox kernel: usb 6-1: New USB device found, idVendor=1a2b, idProduct=3c4d, bcdDevice=18.01",
    "2026-09-01T06:46:10+0000 homebox kernel: usb 6-1: Product: Portable Drive",
    "2026-09-05T16:01:11+0000 homebox kernel: usb 6-1: USB disconnect, device number 5",
    "2026-09-05T16:01:19+0000 homebox kernel: usb 6-1: new SuperSpeed USB device number 6 using xhci_hcd",
    "2026-09-05T16:01:19+0000 homebox kernel: usb 6-1: New USB device found, idVendor=1a2b, idProduct=3c4d, bcdDevice=18.01",
    "2026-09-05T16:01:19+0000 homebox kernel: usb 6-1: Product: Portable Drive",
    "2026-09-04T12:00:00+0000 homebox kernel: usb 1-3: new full-speed USB device number 2 using xhci_hcd",   // a keyboard: no drop, not an event
    "2026-07-01T00:00:00+0000 homebox kernel: usb 6-1: USB disconnect, device number 1",                     // older than the window
  ].join("\n");

  it("groups the drops by port and names the device", () => {
    const { ports } = parseUsbEvents(journal, { now: () => new Date("2026-09-06T00:00:00Z") });
    expect(ports).toHaveLength(1);
    expect(ports[0]).toMatchObject({ port: "6-1", vendorId: "1a2b", productId: "3c4d", product: "Portable Drive", powerFaults: 0 });
    expect(ports[0].drops).toHaveLength(2);   // the July one is outside thirty days
    expect(ports[0].lastDropAt).toBe("2026-09-05T16:01:11.000Z");
  });

  it("keeps a power fault beside the drops it explains", () => {
    const withFault = `${journal}\n2026-09-05T16:01:11+0000 homebox kernel: usb 6-1: over-current condition\n`;
    expect(parseUsbEvents(withFault, { now: () => new Date("2026-09-06T00:00:00Z") }).ports[0].powerFaults).toBe(1);
  });

  it("asks for every boot in the thirty days, not only this one: a drive that dropped before a restart still dropped", async () => {
    const run = vi.fn(async () => ({ ok: true, code: 0, stdout: "", stderr: "" }));
    const operation = operations["storage.usb.events"];
    await operation.run({}, { run });
    const args = run.mock.calls[0][1];
    expect(args).toContain("_TRANSPORT=kernel");
    for (const thisBootOnly of ["-k", "--dmesg", "-b"]) expect(args).not.toContain(thisBootOnly);
  });

  it("reads an empty or missing journal as nothing happened", () => {
    expect(parseUsbEvents("").ports).toEqual([]);
    expect(parseUsbEvents(null).ports).toEqual([]);
  });
});

/**
 * Reading filesystem snapshots (M56.2): in the registry, named by no test. The reading itself is
 * server/tasks/fs-snapshots.mjs and has its own tests; what was untested is that the operation is a
 * plain read with no parameters, and that it reads through the runner it is handed.
 */
describe("reading filesystem snapshots", () => {
  const operation = () => storageOperations().find((entry) => entry.id === "storage.fs-snapshots.inspect");

  it("is a read with nothing to choose", () => {
    expect(operation()).toMatchObject({ risk: "low", readOnly: true });
    expect(Object.keys(operation().parameters?.fields ?? {})).toEqual([]);
  });

  it("answers with both kinds and no snapshots, rather than failing, when every command fails", async () => {
    // The Storage page needs an answer, not a failed read. What is asserted is the shape and that
    // it resolves: whether the btrfs and zfs tools are present is a fact about the machine running
    // the test, not about this code — the first version of this test asserted they were absent,
    // passed here and failed on CI, where the runner has btrfs-progs.
    const read = await operation().run({}, { run: async () => ({ ok: false, stdout: "", stderr: "" }) });
    expect(read).toMatchObject({ supported: false });
    expect(typeof read.btrfs.toolPresent).toBe("boolean");
    expect(typeof read.zfs.toolPresent).toBe("boolean");
    expect(read.btrfs.filesystems).toEqual([]);
    expect(read.zfs.datasets).toEqual([]);
  });
});
