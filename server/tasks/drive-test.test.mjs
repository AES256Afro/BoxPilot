import { describe, expect, it, vi } from "vitest";
import { storageOperations } from "../ops/storage.mjs";
import { driveTestLimits, driveVerdict, readKernelRecord, readSmartRecord, readSurface, storageTestDrive } from "./drive-test.mjs";

const MiB = 1024 * 1024;
const now = new Date("2026-12-27T17:00:00.000Z");
const diskBytes = 4000 * MiB;

const smart = ({ remapped = 0, pending = 0, hours = 1000, defects = [], errors = [] } = {}) => JSON.stringify({
  logical_block_size: 512, power_on_time: { hours },
  ata_smart_attributes: { table: [{ id: 5, name: "Reallocated_Sector_Ct", raw: { value: remapped, string: String(remapped) } }, { id: 197, name: "Current_Pending_Sector", raw: { value: pending, string: String(pending) } }] },
  ata_pending_defects_log: { table: defects.map(([lba, at]) => ({ lba, power_on_hours: at })) },
  ata_smart_error_log: { extended: { table: errors } },
});

describe("what a drive has on record", () => {
  it("dates each place from the drive's hours counter, and leaves out errors that are not about a place", () => {
    const record = readSmartRecord(smart({ remapped: 62, pending: 1, defects: [[2048, 976]], errors: [
      { lifetime_hours: 990, completion_registers: { error: 0x40, lba: 4096 } },
      { lifetime_hours: 991, completion_registers: { error: 0x04, lba: 9999 } },   // an aborted command
    ] }), { now });
    expect(record.counts).toEqual({ remapped: 62, unreadable: 1, mediaErrors: null });
    expect(record.recorded).toEqual([
      { byte: 2048 * 512, at: now.getTime() - 24 * 3_600_000, from: "drive" },
      { byte: 4096 * 512, at: now.getTime() - 10 * 3_600_000, from: "drive" },
    ]);
    expect(readSmartRecord("{}", { now })).toBeNull();
    expect(readSmartRecord("nonsense", { now })).toBeNull();
  });

  const sectors = diskBytes / 512;
  const journal = [
    `2026-12-01T00:00:00+00:00 homebox kernel: sd 1:0:0:0: [sdb] ${sectors} 512-byte logical blocks: (4.19 GB/3.91 GiB)`,
    "2026-12-02T00:00:00+00:00 homebox kernel: critical target error, dev sdb, sector 2048 op 0x0:(READ) flags 0x80700 phys_seg 1 prio class 2",
    "2026-12-02T01:00:00+00:00 homebox kernel: I/O error, dev sdb, sector 4096 op 0x1:(WRITE) flags 0x0 phys_seg 1 prio class 2",
    "2026-12-03T00:00:00+00:00 homebox kernel: sd 1:0:0:0: [sdb] 1000 512-byte logical blocks: (512 kB/500 KiB)",
    "2026-12-03T00:00:01+00:00 homebox kernel: critical medium error, dev sdb, sector 8 op 0x0:(READ) flags 0x0 phys_seg 1 prio class 2",
    `2026-12-03T00:00:02+00:00 homebox kernel: sd 2:0:0:0: [sda] ${sectors} 512-byte logical blocks: (4.19 GB/3.91 GiB)`,
    "2026-12-04T00:00:00+00:00 homebox kernel: I/O error, dev sda, sector 6144 op 0x0:(READ) flags 0x0 phys_seg 1 prio class 2",
    "2026-12-05T00:00:00+00:00 homebox kernel: usb 4-2: reset SuperSpeed USB device number 2 using xhci_hcd",
    "2026-12-05T00:00:01+00:00 homebox kernel: usb 1-3: USB disconnect, device number 9",
  ].join("\n");

  it("follows the disk by its size when its name moves between boots, and counts only its own port", () => {
    const { recorded, link } = readKernelRecord(journal, { name: "sda", diskBytes, port: "4-2" });
    expect(recorded.map(({ byte }) => byte / 512)).toEqual([2048, 6144]);
    expect(link).toEqual({ resets: 1, disconnects: 0, lastAt: "2026-12-05T00:00:00.000Z" });
  });

  it("trusts only the lines under its present name when another disk is the same size", () => {
    expect(readKernelRecord(journal, { name: "sda", diskBytes, onlyOfItsSize: false }).recorded.map(({ byte }) => byte / 512)).toEqual([6144]);
  });

  it("counts a disk attached before the log begins, whose size it never states", () => {
    const line = "2026-12-04T00:00:00+00:00 homebox kernel: I/O error, dev sda, sector 6144 op 0x0:(READ) flags 0x0 phys_seg 1 prio class 2";
    expect(readKernelRecord(line, { name: "sda", diskBytes }).recorded).toHaveLength(1);
    expect(readKernelRecord(line, { name: "sdb", diskBytes }).recorded).toHaveLength(0);
  });
});

/** A disk whose sectors at `bad` never read. */
const diskWith = (bad = [], { onRead = () => {} } = {}) => ({
  readable: vi.fn(async (offset, length) => { onRead(offset, length); return !bad.some((byte) => byte >= offset && byte < offset + length); }),
  bytes: vi.fn(async (_offset, length) => Buffer.alloc(length)),
  close: vi.fn(async () => {}),
});
const limits = { ...driveTestLimits, samples: 40 };

describe("reading the surface", () => {
  const recorded = [{ byte: 100 * MiB + 8192, at: 1000, from: "drive" }, { byte: 700 * MiB, at: 5000, from: "drive" }];

  it("reads the places on record first, newest first, then the whole width of the disk", async () => {
    const disk = diskWith();
    const surface = await readSurface(disk, { diskBytes, recorded, limits });
    expect(disk.readable.mock.calls.slice(0, 2)).toEqual([[700 * MiB, MiB], [100 * MiB, MiB]]);
    expect(disk.readable.mock.calls.at(-1)).toEqual([diskBytes - MiB, MiB]);
    expect(surface).toMatchObject({ failing: [], oldPlaces: 2, oldLastAt: 5000, recordedPlaces: 2, sampled: 40, blocksRead: 42, stopped: null });
  });

  it("names the exact sector, and whether a record already had it", async () => {
    const surface = await readSurface(diskWith([100 * MiB + 8192, 0]), { diskBytes, recorded, limits });
    expect(surface.failing).toEqual([{ byte: 100 * MiB + 8192, onRecord: true }, { byte: 0, onRecord: false }]);
    expect(surface).toMatchObject({ oldPlaces: 1, oldLastAt: 5000 });
  });

  it("reads the block after a server record too: the log names where the request began, and counts it once", async () => {
    const server = [{ byte: 300 * MiB + 512, at: 9000, from: "server" }];
    expect(await readSurface(diskWith([301 * MiB]), { diskBytes, recorded: server, limits })).toMatchObject({ failing: [{ byte: 301 * MiB, onRecord: true }], oldPlaces: 0, recordedPlaces: 1 });
    expect(await readSurface(diskWith(), { diskBytes, recorded: server, limits })).toMatchObject({ failing: [], oldPlaces: 1, recordedPlaces: 1 });
  });

  it("stops at the eighth failing block, and leaves most of a failing block alone", async () => {
    const disk = { readable: vi.fn(async (offset) => offset === 0) };
    const surface = await readSurface(disk, { diskBytes, limits });
    expect(surface).toMatchObject({ stopped: "damage", failingBlocks: 8 });
    expect(surface.failing).toHaveLength(8 * limits.sectorsPerBlock);
    expect(disk.readable.mock.calls.length).toBeLessThan(80);
  });

  it("says the drive stopped answering, not that it is damaged, when nothing reads any more", async () => {
    let gone = false;
    const disk = { readable: vi.fn(async (offset) => { if (offset > 1000 * MiB) gone = true; return !gone; }) };
    await expect(readSurface(disk, { diskBytes, limits })).rejects.toThrow("The drive stopped answering during the test");
  });

  it("does not call a block damaged that reads on the second try", async () => {
    let failed = false;
    const disk = { readable: vi.fn(async (offset) => { if (offset > 0 && !failed) { failed = true; return false; } return true; }) };
    expect(await readSurface(disk, { diskBytes, limits })).toMatchObject({ failing: [], slowBlocks: 1, failingBlocks: 0 });
  });

  it("stops when its time is over, and counts the blocks that took long", async () => {
    let time = 0;
    const disk = diskWith([], { onRead: () => { time += 2000; } });
    expect(await readSurface(disk, { diskBytes, clock: () => time, limits: { ...limits, readMs: 9000 } })).toMatchObject({ stopped: "time", blocksRead: 5, slowBlocks: 5 });
  });
});

describe("the verdict", () => {
  const surface = { failing: [], oldPlaces: 0 };
  const quiet = { resets: 0, disconnects: 0 };
  it.each([
    ["clean", { surface, link: quiet }],
    ["old", { surface: { ...surface, oldPlaces: 3 }, link: quiet }],
    ["link", { surface: { ...surface, oldPlaces: 3 }, link: { resets: 1, disconnects: 0 } }],
    ["failing", { surface: { ...surface, failing: [{ byte: 0 }] }, link: { resets: 1, disconnects: 0 } }],
    ["failing", { surface, link: quiet, before: { remapped: 62 }, after: { remapped: 117 } }],
    ["failing", { surface, link: quiet, before: { unreadable: 2 }, after: { unreadable: 2 } }],
    // Remapped long ago and not rising: a record, not a failure.
    ["clean", { surface, link: quiet, before: { remapped: 62, unreadable: 0 }, after: { remapped: 62, unreadable: 0 } }],
  ])("%s", (verdict, facts) => { expect(driveVerdict(facts)).toBe(verdict); });
});

describe("testing a drive (storage.test-drive)", () => {
  const fstab = "# boxpilot:media\nUUID=1A2B-3C4D /mnt/media exfat defaults,nofail 0 0\n";
  function fakes({ smartAnswers = [smart(), smart()], sizes = `/dev/sda ${diskBytes}\n/dev/nvme0n1 5000000000\n`, disks = "/dev/sda2 part\n/dev/sda disk\n", journal = "", installed = true } = {}) {
    const calls = []; let mounted = true; let reads = 0;
    const run = vi.fn(async (binary, args) => {
      const name = binary.split("/").pop(); calls.push(`${name} ${args.join(" ")}`);
      const ok = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
      if (name === "findmnt" && args.includes("TARGET,FSTYPE,MAJ:MIN,OPTIONS,SOURCE")) return ok(["/ ext4 8:1 rw /dev/mapper/vg-root", ...(mounted ? ["/mnt/media exfat 8:2 rw /dev/sda2"] : [])].join("\n"));
      if (name === "findmnt") return mounted ? ok("/dev/sda2 exfat 8:2\n") : { ok: false, code: 1, stdout: "", stderr: "" };
      if (name === "umount") { mounted = false; return ok(); }
      if (name === "mount") { mounted = true; return ok(); }
      if (name === "lsblk") return ok(args.includes("NAME,SIZE") ? sizes : disks);
      if (name === "blkid") return ok("/dev/sda2\n");
      if (name === "smartctl") return ok(args.includes("sat") ? smartAnswers[Math.min(reads++, smartAnswers.length - 1)] : "{}");
      if (name === "journalctl") return ok(journal);
      return ok();
    });
    const files = {
      readFile: async (file) => { if (file === "/etc/fstab") return fstab; if (file === "/sys/class/block/sda2/start") return "2048\n"; throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      readable: async () => true, exists: async () => installed,
      realpath: async () => "/sys/devices/pci0000:00/0000:00:14.0/usb4/4-2/4-2:1.0/host6/target6:0:0/6:0:0:0",
    };
    return { run, calls, files };
  }
  const test = (fake, disk, extra = {}) => storageTestDrive({ name: "media" }, { run: fake.run, files: fake.files, now: () => now, clock: () => 0, sleep: async () => {}, limits, openDevice: vi.fn(async () => { fake.calls.push("open"); return disk; }), ...extra });

  it("reads with the drive unmounted and mounts it again, and asks a USB disk's SMART through its bridge", async () => {
    const fake = fakes(); const disk = diskWith();
    const result = await test(fake, disk);
    expect(result).toMatchObject({ tested: true, name: "media", mountpoint: "/mnt/media", disk: "/dev/sda", verdict: "clean", failingSectors: 0, damagedFiles: [], filesComplete: true, smartRead: true, testedAt: now.toISOString() });
    const at = (start) => fake.calls.findIndex((call) => call.startsWith(start));
    expect(at("umount")).toBeGreaterThanOrEqual(0);
    expect(at("open")).toBeGreaterThan(at("umount"));
    expect(at("mount")).toBeGreaterThan(at("open"));
    expect(fake.calls).toContain("smartctl --json=c -x -d sat /dev/sda");
    expect(fake.calls.find((call) => call.startsWith("journalctl"))).toContain("_TRANSPORT=kernel");
    expect(disk.close).toHaveBeenCalled();
  });

  it("calls errors old when every place that failed before reads now", async () => {
    const fake = fakes({ smartAnswers: [smart({ remapped: 62, errors: [{ lifetime_hours: 760, completion_registers: { error: 0x40, lba: 4096 } }] })] });
    const log = vi.fn();
    expect(await test(fake, diskWith(), { log })).toMatchObject({ verdict: "old", oldPlaces: 1, oldLastAt: "2026-12-17T17:00:00.000Z" });
    expect(log).toHaveBeenCalledWith("/mnt/media reads everywhere it was tested, including the place that failed before", "stdout");
  });

  it("reports a sector that does not read, and the counts before and after", async () => {
    const lba = 500 * 2048;
    const fake = fakes({ smartAnswers: [smart({ remapped: 62, pending: 1, defects: [[lba, 999]] }), smart({ remapped: 70, pending: 3 })] });
    const result = await test(fake, diskWith([lba * 512]));
    expect(result).toMatchObject({ verdict: "failing", failingSectors: 1, newlyFound: 0, before: { remapped: 62, unreadable: 1 }, after: { remapped: 70, unreadable: 3 }, filesComplete: false });
    expect(fake.calls.some((call) => call.startsWith("mount"))).toBe(true);
  });

  it("points at the USB link when the disk reads and its port was reset", async () => {
    const fake = fakes({ journal: "2026-12-19T15:43:00+00:00 homebox kernel: usb 4-2: reset SuperSpeed USB device number 2 using xhci_hcd" });
    expect(await test(fake, diskWith())).toMatchObject({ verdict: "link", link: { resets: 1, disconnects: 0, lastAt: "2026-12-19T15:43:00.000Z" } });
  });

  it("still tests without smartctl, and says SMART was not read", async () => {
    const fake = fakes({ installed: false });
    expect(await test(fake, diskWith())).toMatchObject({ verdict: "clean", smartRead: false, before: null, after: null });
    expect(fake.calls.some((call) => call.startsWith("smartctl"))).toBe(false);
  });

  it("refuses a volume spread over several disks before anything is unmounted", async () => {
    const fake = fakes({ disks: "/dev/mapper/pool-media lvm\n/dev/sda disk\n/dev/sdb disk\n" });
    await expect(test(fake, diskWith())).rejects.toThrow("/mnt/media is spread over several disks, so it cannot be tested this way; nothing was stopped or unmounted");
    expect(fake.calls.some((call) => call.startsWith("umount"))).toBe(false);
  });

  it("mounts the drive again when it stops answering halfway", async () => {
    const fake = fakes(); let reads = 0;
    const disk = { ...diskWith(), readable: vi.fn(async () => (reads += 1) < 10) };
    await expect(test(fake, disk)).rejects.toThrow("stopped answering");
    expect(fake.calls.some((call) => call.startsWith("mount"))).toBe(true);
    expect(disk.close).toHaveBeenCalled();
  });

  it("runs as a root task on the drive it is given, for longer than the test may read", async () => {
    const operation = storageOperations().find((entry) => entry.id === "storage.test-drive");
    const runTask = vi.fn(async () => ({}));
    await operation.run({ name: "media" }, { runUnit: { runTask }, jobLog: null });
    expect(runTask).toHaveBeenCalledWith("storage.test-drive", { name: "media" }, expect.objectContaining({ timeoutMs: 23 * 60_000 }));
    expect(driveTestLimits.readMs).toBeLessThan(23 * 60_000 / 2);
  });
});
