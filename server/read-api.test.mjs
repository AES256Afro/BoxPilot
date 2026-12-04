/**
 * The read API (M64): the door before any figure, what each route says, and the Prometheus text.
 */
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReadApiRouter } from "./read-api.mjs";

const secret = `bp_${"k".repeat(43)}`;
const fullRead = {
  host: { uptimeSeconds: 3600, hostname: "should-not-appear" },
  compute: { load1: 0.42, totalMemoryBytes: 16e9, usedMemoryBytes: 4e9 },
  storage: {
    filesystems: { mounts: [{ target: "/", totalBytes: 100, usedBytes: 40, availableBytes: 60 }, { target: "/mnt/data\"x\ny\\z", totalBytes: 10, usedBytes: 1, availableBytes: 9, readOnly: true }, { target: 7 }] },
    smart: { disks: [{ device: "/dev/sda", health: "healthy", temperatureCelsius: 35, selfTest: { latest: { result: "passed" } }, serial: "should-not-appear" }, { device: "/dev/sdb", health: "critical", temperatureCelsius: null, selfTest: { latest: { result: "failed" } } }] },
  },
  docker: { containers: [{ name: "jellyfin", app: "jellyfin", state: "running", health: "healthy", env: { TOKEN: "should-not-appear" } }, { name: "pihole", app: "pihole", state: "running", health: "unhealthy" }, { name: "stray", state: "exited" }] },
};

let server;
let base;
let active = ["storage.root.full:/", "docker.restarting:pihole", "docker.restarting:other"];
let sourceAllowed = true;
let tokenAllowed = true;
let inventoryFails = false;
let inventoryRead = fullRead;

beforeAll(async () => {
  const app = express();
  app.use(createReadApiRouter({
    tokens: { verify: (key) => (key === secret ? { id: "t1", name: "grafana" } : null) },
    inventory: { inspect: async () => { if (inventoryFails) throw new Error("helper down /etc/secret"); return inventoryRead; } },
    activeAlerts: () => active,
    version: "1.2.3",
    allowed: async () => sourceAllowed,
    perToken: { take: () => tokenAllowed },
  }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const get = (url, authorization = `Bearer ${secret}`) => fetch(`${base}${url}`, { headers: authorization === null ? {} : { Authorization: authorization } });

describe("the door", () => {
  it("answers 401 with a Bearer challenge to anything but a well-formed known key", async () => {
    for (const authorization of [null, "", secret, `bearer ${secret}`, `Basic ${secret}`, `Bearer  ${secret}`, `Bearer ${secret} extra`, `Bearer ${"x".repeat(5000)}`, "Bearer bp_wrong"]) {
      const response = await get("/api/v1/read/status", authorization);
      expect(response.status, String(authorization).slice(0, 40)).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("stops a source over its limit before any key is compared, and a busy token after", async () => {
    sourceAllowed = false;
    const refused = await get("/metrics", "Bearer bp_wrong");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    sourceAllowed = true;
    tokenAllowed = false;
    expect((await get("/metrics")).status).toBe(429);
    tokenAllowed = true;
  });
});

describe("what it says", () => {
  it("gives the version, uptime, load, memory and live conditions by kind", async () => {
    const body = await (await get("/api/v1/read/status")).json();
    expect(body).toEqual({ version: "1.2.3", uptimeSeconds: 3600, load1: 0.42, memory: { totalBytes: 16e9, usedBytes: 4e9 }, alerts: { "storage.root.full": 1, "docker.restarting": 2 }, attention: true });
  });

  it("says it has not looked yet rather than all clear, before the first health round", async () => {
    active = null;
    const body = await (await get("/api/v1/read/status")).json();
    expect(body.alerts).toBeNull();
    expect(body.attention).toBeNull();
    active = ["storage.root.full:/", "docker.restarting:pihole", "docker.restarting:other"];
  });

  it("lists containers and drives with only their names and states", async () => {
    const apps = await (await get("/api/v1/read/apps")).json();
    expect(apps.containers).toEqual([
      { name: "jellyfin", app: "jellyfin", state: "running", health: "healthy" },
      { name: "pihole", app: "pihole", state: "running", health: "unhealthy" },
      { name: "stray", app: null, state: "exited", health: "none" },
    ]);
    const storage = await (await get("/api/v1/read/storage")).json();
    expect(storage.filesystems).toHaveLength(2);
    expect(storage.disks).toEqual([
      { device: "/dev/sda", health: "healthy", temperatureCelsius: 35, selfTest: "passed" },
      { device: "/dev/sdb", health: "critical", temperatureCelsius: null, selfTest: "failed" },
    ]);
    for (const text of [JSON.stringify(apps), JSON.stringify(storage)]) expect(text).not.toContain("should-not-appear");
  });

  it("answers 503 without the reason when the figures cannot be read", async () => {
    inventoryFails = true;
    const response = await get("/api/v1/read/status");
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("/etc/secret");
    const metrics = await get("/metrics");
    expect(metrics.status).toBe(503);
    expect(await metrics.text()).not.toContain("/etc/secret");
    inventoryFails = false;
  });
});

describe("/metrics", () => {
  it("is Prometheus text with every label value escaped", async () => {
    const response = await get("/metrics");
    expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await response.text();
    expect(text).toContain('boxpilot_info{version="1.2.3"} 1');
    expect(text).toContain("boxpilot_uptime_seconds 3600");
    expect(text).toContain('boxpilot_filesystem_available_bytes{mountpoint="/"} 60');
    expect(text).toContain('boxpilot_filesystem_size_bytes{mountpoint="/mnt/data\\"x\\ny\\\\z"} 10');
    expect(text).toContain('boxpilot_disk_healthy{device="/dev/sdb",health="critical"} 0');
    expect(text).toContain('boxpilot_disk_selftest_failed{device="/dev/sdb"} 1');
    expect(text).toContain('boxpilot_container_unhealthy{container="pihole",app="pihole"} 1');
    expect(text).toContain('boxpilot_container_running{container="stray",app=""} 0');
    expect(text).toContain('boxpilot_health_alerts_active{kind="docker.restarting"} 2');
    // A missing temperature is left out, never written as 0 or null.
    expect(text).not.toContain('boxpilot_disk_temperature_celsius{device="/dev/sdb"}');
    expect(text).not.toMatch(/ null$|NaN|undefined/m);
    // Every sample line is name{labels} value, and every name has its HELP and TYPE.
    const lines = text.trim().split("\n");
    for (const line of lines.filter((row) => !row.startsWith("#"))) expect(line).toMatch(/^boxpilot_[a-z0-9_]+(\{[^\n]*\})? -?[0-9.e+]+$/);
    const named = new Set(lines.filter((row) => !row.startsWith("#")).map((row) => row.split(/[{ ]/)[0]));
    for (const name of named) {
      expect(lines, name).toContain(`# TYPE ${name} gauge`);
      expect(lines.some((row) => row.startsWith(`# HELP ${name} `)), name).toBe(true);
    }
  });

  it("leaves out a family it has no figures for", async () => {
    inventoryRead = {};
    active = null;
    const text = await (await get("/metrics")).text();
    expect(text).toBe('# HELP boxpilot_info BoxPilot\'s version, as a label.\n# TYPE boxpilot_info gauge\nboxpilot_info{version="1.2.3"} 1\n');
    inventoryRead = fullRead;
    active = ["storage.root.full:/", "docker.restarting:pihole", "docker.restarting:other"];
  });
});
