import { describe, expect, it, vi } from "vitest";
import { smartSelfTest } from "./smart-selftest.mjs";
import { registry } from "../ops/index.mjs";

/* Starting a disk's own self-test as root (M64). The device name and kind come from a request or a
 * schedule, so each is checked here, and only a whole disk lsblk lists now is ever handed to smartctl. */

const disks = { blockdevices: [
  { name: "/dev/sda", type: "disk", tran: "sata" },
  { name: "/dev/sdb", type: "disk", tran: "usb" },
  { name: "/dev/nvme0n1", type: "disk", tran: "nvme" },
  { name: "/dev/sr0", type: "rom", tran: "sata" },
  { name: "/dev/loop0", type: "loop", tran: null },
  { name: "/dev/sda; reboot", type: "disk", tran: "sata" },
] };

function host(answers = {}) {
  const calls = [];
  const run = vi.fn(async (binary, args) => {
    calls.push([binary, ...args]);
    if (binary.endsWith("/lsblk")) return { ok: true, stdout: JSON.stringify(disks), stderr: "" };
    const device = args.at(-1);
    return answers[device] ?? { ok: true, stdout: "Testing has begun.\nPlease wait 2 minutes for test to complete.", stderr: "" };
  });
  return { run, calls, smartctl: () => calls.filter((call) => call[0].endsWith("/smartctl")) };
}
const start = (parameters, server, hasSmartctl = async () => true) => smartSelfTest(parameters, { run: server.run, hasSmartctl });

describe("starting a disk self-test", () => {
  it("starts it on every whole disk for all, through the USB bridge where there is one", async () => {
    const server = host();
    const result = await start({ device: "all", kind: "short" }, server);
    expect(server.smartctl().map((call) => call.slice(1))).toEqual([["-t", "short", "/dev/sda"], ["-t", "short", "-d", "sat", "/dev/sdb"], ["-t", "short", "/dev/nvme0n1"]]);
    expect(result.started).toEqual([{ device: "/dev/sda", minutes: 2 }, { device: "/dev/sdb", minutes: 2 }, { device: "/dev/nvme0n1", minutes: 2 }]);
  });

  it("starts it on one named disk only", async () => {
    const server = host();
    await start({ device: "/dev/nvme0n1", kind: "long" }, server);
    expect(server.smartctl().map((call) => call.slice(1))).toEqual([["-t", "long", "/dev/nvme0n1"]]);
  });

  it("leaves a test already running to finish, and says which disks refused", async () => {
    const server = host({
      "/dev/sda": { ok: false, stdout: "Can't start self-test without aborting current test (90% remaining),\nadd '-t force' option to override", stderr: "" },
      "/dev/sdb": { ok: false, stdout: "smartctl 7.4\n=== START OF READ SMART DATA SECTION ===\nRead Device Identity failed: scsi error unsupported field in scsi command", stderr: "" },
    });
    const result = await start({ device: "all", kind: "short" }, server);
    expect(result.running).toEqual(["/dev/sda"]);
    expect(result.failed).toEqual([{ device: "/dev/sdb", reason: "Read Device Identity failed: scsi error unsupported field in scsi command" }]);
    expect(result.started.map((entry) => entry.device)).toEqual(["/dev/nvme0n1"]);
  });

  it("fails when no disk started one", async () => {
    const refused = { ok: false, stdout: "SMART support is: Unavailable", stderr: "" };
    const server = host({ "/dev/sda": refused, "/dev/sdb": refused, "/dev/nvme0n1": refused });
    await expect(start({ device: "all", kind: "short" }, server)).rejects.toThrow("No disk started a self-test: /dev/sda: SMART support is: Unavailable");
  });

  it("refuses a partition, a disk that is not there, a name with anything after it, and an unknown kind", async () => {
    for (const device of ["/dev/sda1", "/dev/nvme0n1p1", "/dev/sda; reboot", "/dev/../etc/passwd", "sda", "", 3, null]) {
      const server = host();
      await expect(start({ device, kind: "short" }, server)).rejects.toThrow("Name a whole disk");
      expect(server.calls).toEqual([]);
    }
    await expect(start({ device: "/dev/sdz", kind: "short" }, host())).rejects.toThrow("/dev/sdz is not a disk on this server now");
    for (const kind of ["force", "offline", "conveyance", "short;", undefined]) await expect(start({ device: "all", kind }, host())).rejects.toThrow("short or long");
  });

  it("never hands smartctl something lsblk listed that is not a plain disk name", async () => {
    const server = host();
    await start({ device: "all", kind: "short" }, server);
    expect(server.smartctl().some((call) => call.includes("/dev/sda; reboot") || call.includes("/dev/sr0") || call.includes("/dev/loop0"))).toBe(false);
  });

  it("says to install smartmontools when it is not there", async () => {
    await expect(start({ device: "all", kind: "short" }, host(), async () => false)).rejects.toThrow("smartmontools is not installed");
  });
});

describe("the operation that starts it (storage.smart.selftest)", () => {
  it("is low risk, takes all or a whole disk, and hands the task only those", async () => {
    const operation = registry.get("storage.smart.selftest");
    expect(operation.risk).toBe("low");
    expect(registry.validate("storage.smart.selftest", { device: "all", kind: "short" })).toBeFalsy();
    expect(registry.validate("storage.smart.selftest", { device: "/dev/nvme0n1", kind: "long" })).toBeFalsy();
    for (const device of ["/dev/sda1", "alll", "/dev/sda; reboot", "/dev/sda\n"]) expect(registry.validate("storage.smart.selftest", { device, kind: "short" })).toBeTruthy();
    const runTask = vi.fn(async () => ({}));
    await operation.run({ device: "all", kind: "short" }, { runUnit: { runTask }, jobLog: { path: null } });
    expect(runTask).toHaveBeenCalledWith("storage.smart-selftest", { device: "all", kind: "short" }, expect.objectContaining({ timeoutMs: 120_000 }));
  });
});
