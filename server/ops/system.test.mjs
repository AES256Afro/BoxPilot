import { describe, expect, it, vi } from "vitest";
import { validateParameters } from "./registry.mjs";
import { dockerSize, dockerSizeBytes, parseMeminfo, parseSwaps, systemOperations } from "./system.mjs";

const operations = Object.fromEntries(systemOperations().map((operation) => [operation.id, operation]));

describe("system operations", () => {
  it("parses /proc/swaps and /proc/meminfo", () => {
    expect(parseSwaps("Filename\tType\tSize\t\tUsed\tPriority\n/swap.img                               file\t\t4194300\t\t1024\t\t-2\n"))
      .toEqual([{ device: "/swap.img", type: "file", sizeKiB: 4194300, usedKiB: 1024, priority: -2 }]);
    expect(parseSwaps("Filename\tType\tSize\tUsed\tPriority\n")).toEqual([]);
    expect(parseMeminfo("MemTotal:       32768000 kB\nMemAvailable:   16384000 kB\nSwapTotal:       4194300 kB\nSwapFree:        4193276 kB\nDirty:  12 kB\n"))
      .toEqual({ memTotalKiB: 32768000, memAvailableKiB: 16384000, swapTotalKiB: 4194300, swapFreeKiB: 4193276 });
  });

  it("says in the helper's runtime read where BoxPilot's own restart stands (sweep 5)", async () => {
    const unfinished = { outcome: "gave-up", units: ["boxpilot.service"], reason: "upgraded libraries", at: "2026-10-05T09:00:00.000Z", error: null };
    const selfRestart = { status: () => ({ waiting: null, restarting: false, unfinished }) };
    const result = await operations["system.runtime.inspect"].run({}, { selfRestart });
    expect(result).toMatchObject({ uptimeSeconds: expect.any(Number), selfRestart: { waiting: null, restarting: false, unfinished } });
    // A read run where there is no helper restart to ask (the web side's own) says nothing about it.
    expect((await operations["system.runtime.inspect"].run({}, {})).selfRestart).toBeNull();
  });

  it("checks the drives before a power-off as an operator's root read, and powers off even with a drive in use only when told to", async () => {
    expect(operations["system.poweroff.inspect"]).toMatchObject({ risk: "low", readOnly: true, minimumRole: "operator" });
    const runUnit = { runTask: vi.fn(async () => ({})) };
    await operations["system.poweroff.inspect"].run({}, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenLastCalledWith("system.poweroff-check", {}, expect.objectContaining({ logPath: null }));
    const poweroff = operations["system.poweroff"];
    expect(validateParameters(poweroff.parameters, { evenIfInUse: true }, "t")).toBeNull();
    expect(validateParameters(poweroff.parameters, { evenIfInUse: "yes" }, "t")).toContain("evenIfInUse");
    await poweroff.run({}, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenLastCalledWith("system.poweroff", { delaySeconds: 5, evenIfInUse: false }, expect.anything());
    await poweroff.run({ evenIfInUse: true }, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenLastCalledWith("system.poweroff", { delaySeconds: 5, evenIfInUse: true }, expect.anything());
  });

  it("stages hostname, timezone, and swappiness changes as root tasks with exact payloads", async () => {
    const runUnit = { runTask: vi.fn(async () => ({ ok: true })) };
    await operations["system.hostname.set"].run({ hostname: "shiny-box" }, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenCalledWith("system.hostname", { hostname: "shiny-box" }, expect.objectContaining({ timeoutMs: 60_000 }));
    await operations["system.timezone.set"].run({ timezone: "Europe/Berlin" }, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenCalledWith("system.timezone", { timezone: "Europe/Berlin" }, expect.objectContaining({ timeoutMs: 60_000 }));
    await operations["system.swappiness.set"].run({ value: 10 }, { runUnit, jobLog: null });
    expect(runUnit.runTask).toHaveBeenCalledWith("system.swappiness", { value: 10 }, expect.objectContaining({ timeoutMs: 60_000 }));
  });

  it("reads docker disk use and prunes without touching volumes", async () => {
    const dfLine = JSON.stringify({ Type: "Images", TotalCount: 12, Active: 8, Size: "6.2GB", Reclaimable: "1.9GB (30%)" });
    const run = vi.fn(async (_binary, args) => {
      if (args[0] === "system" && args[1] === "df") return { ok: true, stdout: `${dfLine}\n`, stderr: "" };
      // What each prune prints: images and the build cache give a total, networks only a list.
      if (args[0] === "image" && args[1] === "prune") return { ok: true, stdout: "Deleted Images:\ndeleted: sha256:abc\n\nTotal reclaimed space: 1.2GB", stderr: "" };
      if (args[0] === "builder" && args[1] === "prune") return { ok: true, stdout: "ID\tRECLAIMABLE\tSIZE\nxyz\ttrue\t700MB\nTotal:\t700MB", stderr: "" };
      if (args[0] === "network" && args[1] === "prune") return { ok: true, stdout: "Deleted Networks:\nbp-old_default", stderr: "" };
      return { ok: false, stdout: "", stderr: "unknown" };
    });
    await expect(operations["docker.disk.inspect"].run({}, { run })).resolves.toMatchObject({ available: true, rows: [{ type: "Images", total: 12, active: 8, size: "6.2GB", reclaimable: "1.9GB (30%)" }], logging: { configured: false } });
    await expect(operations["docker.prune"].run({}, { run })).resolves.toEqual({ pruned: true, reclaimed: "1.9GB" });
    expect(run).toHaveBeenCalledWith("/usr/bin/docker", ["image", "prune", "--force"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/bin/docker", ["builder", "prune", "--force"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/bin/docker", ["network", "prune", "--force"], expect.anything());
    expect(run).not.toHaveBeenCalledWith("/usr/bin/docker", expect.arrayContaining(["--volumes"]), expect.anything());
    const down = vi.fn(async () => ({ ok: false, stdout: "", stderr: "cannot connect" }));
    await expect(operations["docker.disk.inspect"].run({}, { run: down })).resolves.toMatchObject({ available: false, rows: [] });
  });

  it("never removes a container, stopped ones included", async () => {
    // `docker system prune` removed every stopped container, so the nightly clean-up deleted the
    // container of each app the owner had stopped on purpose, and "Stopped" became "no container".
    const run = vi.fn(async () => ({ ok: true, stdout: "Total reclaimed space: 0B", stderr: "" }));
    await operations["docker.prune"].run({}, { run });
    for (const [, args] of run.mock.calls) {
      expect(args).not.toContain("system");
      expect(args[0]).not.toBe("container");
      expect(args).not.toContain("--all");
    }
    expect(operations["docker.prune"].description).toMatch(/never removed/);
  });

  it("reads and writes sizes in Docker's decimal units", () => {
    expect(dockerSizeBytes("1.9GB")).toBe(1_900_000_000);
    expect(dockerSizeBytes("512kB")).toBe(512_000);
    expect(dockerSizeBytes("0B")).toBe(0);
    expect(dockerSizeBytes(undefined)).toBe(0);
    expect(dockerSize(1_900_000_000)).toBe("1.9GB");
    expect(dockerSize(0)).toBe("0B");
    expect(dockerSize(1_250_000)).toBe("1.3MB");
  });

  it("rejects malformed parameters at the registry boundary", () => {
    expect(validateParameters(operations["system.hostname.set"].parameters, { hostname: "ok-name" }, "t")).toBeNull();
    expect(validateParameters(operations["system.hostname.set"].parameters, { hostname: "Bad Name" }, "t")).toContain("invalid value");
    expect(validateParameters(operations["system.timezone.set"].parameters, { timezone: "America/Argentina/Buenos_Aires" }, "t")).toBeNull();
    expect(validateParameters(operations["system.timezone.set"].parameters, { timezone: "../zoneinfo" }, "t")).toContain("invalid value");
    expect(validateParameters(operations["system.swappiness.set"].parameters, { value: 55 }, "t")).toBeNull();
    expect(validateParameters(operations["system.swappiness.set"].parameters, { value: 500 }, "t")).toContain("between 0 and 100");
  });
});
