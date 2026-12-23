import { Router } from "express";

/**
 * The documented read API (M64, docs/READ-API.md): a few routes and a Prometheus `/metrics` that a
 * script, a dashboard or a scraper reads with a read-only token (api-tokens.mjs). They sit before
 * the session wall and answer to a token only; a session cookie opens none of them, so a browser
 * page cannot be made to read them on its owner's behalf.
 *
 * What they say is what a viewer may read, cut down further: the server's own figures, the apps'
 * containers by name and state, the drives, and how many health conditions of each kind are live.
 * Nothing names an account, a job or a schedule.
 */

const bearer = /^Bearer (\S{1,200})$/;
const family = (key) => String(key).split(":")[0];
const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** A Prometheus label value: backslash, quote and newline escaped, and bounded. */
const label = (value) => String(value ?? "").slice(0, 200).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("\n", "\\n");

/** The figures every route reads, from one inventory read. */
function figuresFrom(inventory, active) {
  const mounts = Array.isArray(inventory?.storage?.filesystems?.mounts) ? inventory.storage.filesystems.mounts : [];
  const disks = Array.isArray(inventory?.storage?.smart?.disks) ? inventory.storage.smart.disks : [];
  const containers = Array.isArray(inventory?.docker?.containers) ? inventory.docker.containers : [];
  const counts = {};
  for (const key of Array.isArray(active) ? active : []) counts[family(key)] = (counts[family(key)] ?? 0) + 1;
  return {
    uptimeSeconds: finite(inventory?.host?.uptimeSeconds),
    load1: finite(inventory?.compute?.load1),
    memory: { totalBytes: finite(inventory?.compute?.totalMemoryBytes), usedBytes: finite(inventory?.compute?.usedMemoryBytes) },
    filesystems: mounts.filter((mount) => typeof mount?.target === "string").map((mount) => ({ target: mount.target, totalBytes: finite(mount.totalBytes), usedBytes: finite(mount.usedBytes), availableBytes: finite(mount.availableBytes), readOnly: mount.readOnly === true })),
    disks: disks.filter((disk) => typeof disk?.device === "string").map((disk) => ({ device: disk.device, health: String(disk.health ?? "unavailable"), temperatureCelsius: finite(disk.temperatureCelsius), selfTest: disk.selfTest?.latest?.result ?? null })),
    containers: containers.filter((container) => typeof container?.name === "string").map((container) => ({ name: container.name, app: typeof container.app === "string" ? container.app : null, state: String(container.state ?? "unknown"), health: String(container.health ?? "none") })),
    alerts: active ? counts : null,
  };
}

/** The Prometheus text exposition of the figures (format 0.0.4). */
function metricsText(figures, { version }) {
  const lines = [];
  const metric = (name, help, rows) => {
    const present = rows.filter((row) => row.value !== null);
    if (!present.length) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const row of present) {
      const labels = Object.entries(row.labels ?? {}).map(([key, value]) => `${key}="${label(value)}"`).join(",");
      lines.push(`${name}${labels ? `{${labels}}` : ""} ${row.value}`);
    }
  };
  metric("boxpilot_info", "BoxPilot's version, as a label.", [{ labels: { version }, value: 1 }]);
  metric("boxpilot_uptime_seconds", "Seconds since the server started.", [{ value: figures.uptimeSeconds }]);
  metric("boxpilot_load1", "One-minute load average.", [{ value: figures.load1 }]);
  metric("boxpilot_memory_total_bytes", "Memory in the server.", [{ value: figures.memory.totalBytes }]);
  metric("boxpilot_memory_used_bytes", "Memory in use.", [{ value: figures.memory.usedBytes }]);
  metric("boxpilot_filesystem_size_bytes", "Size of each mounted filesystem.", figures.filesystems.map((row) => ({ labels: { mountpoint: row.target }, value: row.totalBytes })));
  metric("boxpilot_filesystem_used_bytes", "Space used on each mounted filesystem.", figures.filesystems.map((row) => ({ labels: { mountpoint: row.target }, value: row.usedBytes })));
  metric("boxpilot_filesystem_available_bytes", "Space free on each mounted filesystem.", figures.filesystems.map((row) => ({ labels: { mountpoint: row.target }, value: row.availableBytes })));
  metric("boxpilot_disk_healthy", "1 when a disk's SMART health reads healthy, 0 otherwise.", figures.disks.map((row) => ({ labels: { device: row.device, health: row.health }, value: row.health === "healthy" ? 1 : 0 })));
  metric("boxpilot_disk_temperature_celsius", "A disk's temperature.", figures.disks.map((row) => ({ labels: { device: row.device }, value: row.temperatureCelsius })));
  metric("boxpilot_disk_selftest_failed", "1 when a disk's latest self-test failed.", figures.disks.filter((row) => row.selfTest).map((row) => ({ labels: { device: row.device }, value: row.selfTest === "failed" ? 1 : 0 })));
  metric("boxpilot_container_running", "1 for a running container.", figures.containers.map((row) => ({ labels: { container: row.name, app: row.app ?? "" }, value: row.state === "running" ? 1 : 0 })));
  metric("boxpilot_container_unhealthy", "1 for a container whose health check fails.", figures.containers.map((row) => ({ labels: { container: row.name, app: row.app ?? "" }, value: row.health === "unhealthy" ? 1 : 0 })));
  if (figures.alerts) metric("boxpilot_health_alerts_active", "Health conditions live now, by kind.", Object.entries(figures.alerts).sort().map(([kind, count]) => ({ labels: { kind }, value: count })));
  return `${lines.join("\n")}\n`;
}

/**
 * @param {{
 *   tokens: { verify: (secret: unknown) => { id: string, name: string } | null },
 *   inventory: { inspect: () => Promise<any> },
 *   activeAlerts: () => string[] | null,
 *   version: string,
 *   allowed: (request: any) => Promise<boolean>,
 *   perToken: { take: (key: string) => boolean },
 * }} dependencies
 */
export function createReadApiRouter({ tokens, inventory, activeAlerts, version, allowed, perToken }) {
  const router = Router();
  // The source's limit comes before any key is compared, so guessing keys costs a minute per windowful.
  async function door(request, response, next) {
    response.setHeader("Cache-Control", "no-store");
    if (!await allowed(request)) { response.setHeader("Retry-After", "60"); return response.status(429).json({ error: "Too many requests from this address; wait a minute" }); }
    const token = tokens.verify(bearer.exec(request.get("authorization") ?? "")?.[1]);
    if (!token) { response.setHeader("WWW-Authenticate", "Bearer"); return response.status(401).json({ error: "A read-only API token is required: Authorization: Bearer bp_...", code: "token_required" }); }
    if (!perToken.take(token.id)) { response.setHeader("Retry-After", "60"); return response.status(429).json({ error: "This token is reading too often; wait a minute" }); }
    request.apiToken = token;
    return next();
  }
  const figures = async () => figuresFrom(await inventory.inspect(), activeAlerts());
  const answer = (shape) => async (request, response) => {
    try { response.json(shape(await figures())); } catch { response.status(503).json({ error: "The server's figures could not be read just now" }); }
  };

  router.get("/api/v1/read/status", door, answer((read) => ({ version, uptimeSeconds: read.uptimeSeconds, load1: read.load1, memory: read.memory, alerts: read.alerts, attention: read.alerts ? Object.keys(read.alerts).length > 0 : null })));
  router.get("/api/v1/read/apps", door, answer((read) => ({ containers: read.containers })));
  router.get("/api/v1/read/storage", door, answer((read) => ({ filesystems: read.filesystems, disks: read.disks })));
  router.get("/metrics", door, async (_request, response) => {
    try {
      response.type("text/plain; version=0.0.4; charset=utf-8").send(metricsText(await figures(), { version }));
    } catch {
      response.status(503).type("text/plain").send("# the server's figures could not be read just now\n");
    }
  });
  return router;
}
