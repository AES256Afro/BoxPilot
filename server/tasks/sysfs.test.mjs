import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeKernelSetting } from "./sysfs.mjs";

describe("writing a kernel setting", () => {
  it("writes nothing outside /sys, which is what its exception from the durable writer rests on", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "bp-sysfs-"));
    await expect(writeKernelSetting(path.join(folder, "cache_type"), "temporary write through")).resolves.toBe(false);
    await expect(writeKernelSetting(`/sys/../${folder}/cache_type`, "temporary write through")).resolves.toBe(false);
    await expect(writeKernelSetting("/etc/fstab", "")).resolves.toBe(false);
    expect(await readdir(folder)).toEqual([]);
  });

  it("answers false, without throwing, when the kernel has no such setting", async () => {
    await expect(writeKernelSetting("/sys/block/boxpilot-no-such-disk/device/scsi_disk/0:0:0:0/cache_type", "temporary write through")).resolves.toBe(false);
  });
});
