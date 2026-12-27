import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { createInventoryService } from "./inventory.mjs";
import { parseMountInventory } from "./storage-evidence.mjs";

describe("sanitized host inventory", () => {
  it("collects host, service, Tailscale self, and helper-backed Docker state without peers or labels", async () => {
    const helper = { request: vi.fn(async () => ({ available: true, containers: [{ name: "app", image: "app:1", state: "running" }], images: [], networks: [], volumes: [], projects: [] })) };
    const runCommand = vi.fn(async (command, args) => {
      if (command === "tailscale") return { ok: true, stdout: JSON.stringify({ BackendState: "Running", AuthURL: "https://login.tailscale.com/a/auth-secret", Self: { DNSName: "homebox.example.ts.net.", KeyExpiry: "2027-01-10T09:00:00Z" }, Peer: { secret: "peer-secret" } }) };
      return { ok: true, stdout: `Id=${args[1]}\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled` };
    });
    const service = createInventoryService({
      helper,
      runCommand,
      readOsRelease: vi.fn(async () => 'PRETTY_NAME="Ubuntu 26.04 LTS"\n'),
      getFilesystem: vi.fn(async () => ({ blocks: 1000, bavail: 250, bsize: 4096 })),
      getNetworkInterfaces: vi.fn(() => ({ eth0: [{ internal: false, family: "IPv4", address: "192.168.1.10", cidr: "192.168.1.10/24" }] })),
      maintenance: { inspect: vi.fn(async () => ({ system: { state: "running", failedServiceCount: 0 }, reboot: { required: false }, packageManager: { state: "ready" } })) },
      ups: { inspect: vi.fn(async () => ({ installed: true, configured: true, available: true, state: "online", reason: "ok" })) },
      readStorageHealth: vi.fn(async () => JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), available: true, reason: "fixed-root-scan", disks: [{ device: "/dev/nvme0n1", health: "healthy", passed: true, reason: "ok" }] })),
    });

    const result = await service.inspect();

    expect(result).toMatchObject({ host: { operatingSystem: "Ubuntu 26.04 LTS" }, storage: { root: { usedPercent: 75 }, smart: { available: true, status: "healthy" } }, maintenance: { system: { state: "running" }, packageManager: { state: "ready" } }, power: { ups: { available: true, state: "online" } }, network: { tailscale: { connected: true, dnsName: "homebox.example.ts.net", key: { known: true, expiresAt: "2027-01-10T09:00:00.000Z", signInNeeded: false } } }, docker: { available: true, containers: [{ name: "app" }] } });
    expect(result.services).toHaveLength(6);
    expect(JSON.stringify(result)).not.toContain("peer-secret");
    // Every role reads the inventory; the sign-in link is not for all of them.
    expect(JSON.stringify(result)).not.toContain("auth-secret");
    expect(helper.request).toHaveBeenCalledWith("container.docker.inventory", {});
  });

  it("says what BoxPilot's own restart still owes, from the helper's runtime read (sweep 5)", async () => {
    const owed = (unfinished) => ({ selfRestart: { waiting: null, restarting: false, unfinished } });
    const collect = async (runtime, { startedAt = "2026-10-05T08:00:00.000Z" } = {}) => createInventoryService({
      helper: { request: vi.fn(async (operation) => { if (operation !== "system.runtime.inspect") return { available: true, containers: [] }; if (runtime instanceof Error) throw runtime; return runtime; }) },
      runCommand: vi.fn(async () => ({ ok: false, stdout: "" })), readOsRelease: async () => "", getFilesystem: async () => { throw new Error("none"); }, getNetworkInterfaces: () => ({}),
      readStorageHealth: async () => { throw new Error("none"); }, maintenance: { inspect: async () => ({}) }, ups: { inspect: async () => ({}) },
      webStartedAt: () => new Date(startedAt),
    }).inspect().then((inventory) => inventory.boxpilot);
    const gaveUp = { outcome: "gave-up", units: ["boxpilot.service", "boxpilot-helper.service"], reason: "upgraded libraries", at: "2026-10-05T09:00:00.000Z", error: null };
    expect(await collect(owed(gaveUp))).toEqual({ available: true, restart: gaveUp });
    // The web service started since it gave up: that unit has restarted, the helper (which still says so) has not.
    expect(await collect(owed(gaveUp), { startedAt: "2026-10-05T10:00:00.000Z" })).toEqual({ available: true, restart: { ...gaveUp, units: ["boxpilot-helper.service"] } });
    expect(await collect(owed({ ...gaveUp, units: ["boxpilot.service"] }), { startedAt: "2026-10-05T10:00:00.000Z" })).toEqual({ available: true, restart: null });
    expect(await collect(owed(null))).toEqual({ available: true, restart: null });
    // A helper that does not answer, or does not say, is not read as nothing owed.
    expect(await collect(new Error("offline"))).toEqual({ available: false, restart: null });
    expect(await collect({ uptimeSeconds: 5 })).toEqual({ available: false, restart: null });
  });

  it("degrades Docker and OS collectors independently", async () => {
    const service = createInventoryService({
      helper: { request: vi.fn(async () => { throw new Error("offline"); }) },
      runCommand: vi.fn(async () => ({ ok: false, stdout: "" })),
      readOsRelease: vi.fn(async () => { throw new Error("missing"); }),
      getFilesystem: vi.fn(async () => { throw new Error("missing"); }),
      getNetworkInterfaces: vi.fn(() => ({})),
      maintenance: { inspect: vi.fn(async () => { throw new Error("maintenance secret"); }) },
      ups: { inspect: vi.fn(async () => { throw new Error("ups secret"); }) },
      readStorageHealth: vi.fn(async () => { throw new Error("missing"); }),
    });
    const result = await service.inspect();
    expect(result.docker).toMatchObject({ available: false, error: expect.stringContaining("unavailable") });
    expect(result.storage.root).toBeNull();
    expect(result.storage.filesystems.available).toBe(false);
    expect(result.storage.blockDevices.available).toBe(false);
    expect(result.storage.smart).toMatchObject({ available: false, status: "unavailable" });
    expect(result.maintenance.system).toMatchObject({ available: false, state: "unavailable" });
    expect(result.power.ups).toMatchObject({ available: false, reason: "ups-collector-unavailable" });
    expect(JSON.stringify(result)).not.toContain("ups secret");
    expect(JSON.stringify(result)).not.toContain("maintenance secret");
  });

  it("normalizes Ubuntu 22.04, 24.04, and 26.04 LTS storage fixtures", async () => {
    const fixtures = JSON.parse(await readFile("test/fixtures/ubuntu-lts-inventory.json", "utf8"));
    expect(fixtures.map((fixture) => fixture.release)).toEqual(["22.04", "24.04", "26.04"]);
    for (const fixture of fixtures) {
      const parsedMounts = parseMountInventory(JSON.stringify(fixture.findmnt));
      const mountedEvidence = { ...parsedMounts, mounts: parsedMounts.mounts.map((mount) => ({ ...mount, errorEvidence: { supported: mount.filesystem === "ext4", state: mount.filesystem === "ext4" ? "healthy" : "unsupported", errorsCount: mount.filesystem === "ext4" ? 0 : null, source: mount.filesystem === "ext4" ? "ext4-sysfs-errors-count" : null, reason: mount.filesystem === "ext4" ? "ok" : "unsupported-filesystem" } })) };
      const runCommand = vi.fn(async (command) => {
        if (command === "findmnt") return { ok: true, stdout: JSON.stringify(fixture.findmnt) };
        if (command === "lsblk") return { ok: true, stdout: JSON.stringify(fixture.lsblk) };
        if (command === "tailscale") return { ok: false, stdout: "" };
        return { ok: true, stdout: "Id=fixture.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled" };
      });
      const inventory = await createInventoryService({
        helper: { request: vi.fn(async () => ({ available: true, containers: [], images: [], networks: [], volumes: [], projects: [] })) },
        runCommand,
        readOsRelease: vi.fn(async () => fixture.osRelease),
        getFilesystem: vi.fn(async () => ({ blocks: 1000, bavail: 500, bsize: 4096 })),
        getNetworkInterfaces: vi.fn(() => ({})),
        maintenance: { inspect: vi.fn(async () => ({ system: { available: true, state: "running", failedServiceCount: 0 }, reboot: { available: true, required: false }, packageManager: { available: true, state: "ready" } })) },
        ups: { inspect: vi.fn(async () => ({ installed: false, configured: false, available: false, state: "unavailable", reason: "nut-client-not-installed" })) },
        now: () => new Date("2026-08-16T05:01:00.000Z"),
        readStorageHealth: vi.fn(async () => JSON.stringify({
          schemaVersion: 2,
          generatedAt: "2026-08-16T05:00:00.000Z",
          available: false,
          reason: "no-supported-disks",
          disks: [],
          filesystems: { ...mountedEvidence, namespace: "host-pid1" },
        })),
      }).inspect();
      expect(inventory.host.operatingSystem).toContain(`Ubuntu ${fixture.release}`);
      expect(inventory.storage.filesystems.available).toBe(true);
      expect(inventory.storage.filesystems.mounts.length).toBeGreaterThan(0);
      expect(inventory.storage.filesystems.errors.critical).toBe(0);
      expect(inventory.storage.filesystems.errors.healthy).toBeGreaterThan(0);
      expect(inventory.storage.blockDevices.available).toBe(true);
      expect(runCommand).not.toHaveBeenCalledWith("findmnt", expect.anything());
      expect(JSON.stringify(inventory)).not.toContain("UUID");
      expect(inventory.storage.blockDevices.devices.every((device) => !("serial" in device))).toBe(true);
    }
  });
});

describe("reading the service units", () => {
  it("asks systemctl once for every unit and reads each answer back by its Id", async () => {
    const calls = [];
    const stdout = [
      "Id=boxpilot.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled",
      "Id=docker.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled",
    ].join("\n\n");
    const runCommand = async (binary, args) => {
      calls.push([binary, args]);
      if (binary === "systemctl" && args[0] === "show") return { ok: true, stdout, stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    };
    const inventory = createInventoryService({ helper: { request: async () => ({}) }, runCommand, readOsRelease: async () => "", getFilesystem: async () => ({ bsize: 1, blocks: 1, bfree: 1, bavail: 1 }), getNetworkInterfaces: () => ({}), readStorageHealth: async () => { throw new Error("none"); }, maintenance: { inspect: async () => ({}) }, ups: { inspect: async () => ({}) } });
    const snapshot = await inventory.inspect();
    const shows = calls.filter(([binary, args]) => binary === "systemctl" && args[0] === "show");
    expect(shows).toHaveLength(1);                         // one call, not one per unit
    expect(shows[0][1]).toContain("boxpilot.service");
    expect(shows[0][1]).toContain("docker.service");
    const byUnit = Object.fromEntries(snapshot.services.map((service) => [service.unit, service]));
    expect(byUnit["boxpilot.service"]).toMatchObject({ active: "active", sub: "running", enabled: "enabled" });
    expect(byUnit["docker.service"]).toMatchObject({ active: "inactive", sub: "dead" });
    // A unit systemctl said nothing about is unknown, not invented.
    expect(byUnit["tailscaled.service"]).toMatchObject({ active: "unknown", load: "unknown" });
  });
});
