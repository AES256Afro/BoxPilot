/**
 * Storage routes (web process): the disk/LVM/share overview, LAN discovery of SMB/NFS hosts,
 * and share listing on a host. All read-only; mounting goes through registry ops.
 *
 * These run here rather than in the helper because the helper's sandbox hides device-mapper
 * nodes (PrivateDevices) and the network (PrivateNetwork). lsblk, findmnt, TCP probes, and
 * smbclient/showmount need no privileges.
 */
import { Router } from "express";
import { helperFailure, sendHelperFailure } from "../helper-errors.mjs";
import { createRateLimit, rateLimited } from "../rate-limit.mjs";
import net from "node:net";
import dns from "node:dns/promises";
import { fixedRun } from "../exec.mjs";
import { collectStorage } from "../storage-inventory.mjs";
import { growthByApp } from "../app-data-growth.mjs";
import { projectDaysToFull } from "../disk-forecast.mjs";
import { smartTrendsByDisk } from "../smart-trends.mjs";
import { parseNeighbors } from "../network.mjs";
import { credentialPattern, hostPattern } from "../tasks/shares.mjs";
import { readsThroughHelper, withOwnActors } from "./access.mjs";

const ipBinary = "/usr/sbin/ip";
const smbclientBinary = "/usr/bin/smbclient";
const showmountBinary = "/usr/sbin/showmount";
const ignoredInterfaces = /^(lo|docker\d*|br-|virbr|veth|tailscale|wg|tun|tap|vnet)/;

/** TCP connect probe; resolves true only when the port accepts a connection within the timeout. */
export function probePort(host, port, { timeoutMs = 1200 } = {}) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (value) => { if (done) return; done = true; socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

/** Every host address in an IPv4 subnet of /24 or smaller (larger subnets are not swept). */
export function subnetHosts(address, prefixLength) {
  if (!Number.isInteger(prefixLength) || prefixLength < 24 || prefixLength > 30) return [];
  const octets = address.split(".").map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return [];
  const value = ((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3];
  const size = 2 ** (32 - prefixLength);
  const network = Math.floor(value / size) * size;
  const hosts = [];
  for (let offset = 1; offset < size - 1; offset += 1) {
    const candidate = network + offset;
    if (candidate === value) continue;
    hosts.push([candidate >>> 24, (candidate >>> 16) & 255, (candidate >>> 8) & 255, candidate & 255].join("."));
  }
  return hosts;
}

/** `smbclient -L //host -g` lines: `Disk|Public|Public Share`. Hidden ($) and non-disk shares are dropped. */
export function parseSmbclientList(output) {
  const shares = [];
  for (const line of String(output ?? "").split("\n")) {
    const [type, name, comment = ""] = line.split("|");
    if (type !== "Disk" || !name || name.endsWith("$")) continue;
    shares.push({ name: name.trim(), comment: comment.trim() || null });
  }
  return shares;
}

/** `showmount -e --no-headers host` lines: `/volume1/media 192.168.1.0/24`. */
export function parseShowmount(output) {
  const exports = [];
  for (const line of String(output ?? "").split("\n")) {
    const match = line.trim().match(/^(\/\S*)\s*(.*)$/);
    if (match) exports.push({ name: match[1], comment: match[2] ? `allowed: ${match[2]}` : null });
  }
  return exports;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) { const index = cursor; cursor += 1; results[index] = await worker(items[index], index); }
  });
  await Promise.all(runners);
  return results;
}

export function createStorageRouter({ auth, helper = null, inventory = null, state = null, run = fixedRun, collect = collectStorage, probe = probePort, reverse = (address) => dns.reverse(address), sweepLimit = 254, now = () => Date.now() }) {
  const router = Router();

  router.get("/storage/overview", async (request, response) => {
    try {
      const overview = await collect();
      // The recorded snapshot says who took it; only the owner is told when that was someone else.
      const records = withOwnActors(request, state?.getSetting?.("lvmSnapshots", []) ?? []);
      overview.snapshots = (overview.snapshots ?? []).map((snapshot) => ({ ...snapshot, ...(records.find((entry) => entry.path === snapshot.path) ?? {}) }));
      response.json(overview);
    } catch (error) {
      if (!sendHelperFailure(response, error)) response.status(503).json({ error: error.message, code: "storage_unavailable" });
    }
  });

  // When each filesystem is on track to fill, from the sampled free-space history (M23.1).
  router.get("/storage/forecast", async (request, response) => {
    const history = state?.getSetting?.("diskUsageHistory", {}) ?? {};
    const usage = state?.getSetting?.("appDataUsageHistory", {}) ?? {};
    // The router's own clock, not the wall clock: this shadowed `now` with Date.now(), so a forecast
    // read "full in 9 days" from a different clock than everything else here (M53.5).
    const at = now();
    const forecasts = [];
    for (const [target, samples] of Object.entries(history)) {
      const days = projectDaysToFull(samples, { now: at });
      if (days === null) continue;
      const latest = Array.isArray(samples) && samples.length ? samples[samples.length - 1] : null;
      forecasts.push({ target, daysToFull: Math.max(0, Math.round(days)), availableBytes: latest?.availableBytes ?? null, totalBytes: latest?.totalBytes ?? null, samples: Array.isArray(samples) ? samples.length : 0 });
    }
    forecasts.sort((a, b) => a.daysToFull - b.daysToFull);
    // What each app's data is holding and how fast it is growing, for every measured folder rather
    // than only the drives that are filling: "which app owns what on this drive" is a question
    // worth answering on a drive with room to spare too. One list, so the panel that blames a
    // filling drive and the map that labels every drive cannot disagree about the numbers.
    // Those sizes are app.data.usage's, which needs an operator (ADR-003): the path and size of
    // every app's data. A viewer gets the drive forecasts, which any account can read from df.
    const sizes = readsThroughHelper(request);
    response.json({ forecasts, tracking: Object.keys(history).length, usage: sizes ? growthByApp(usage, { now: at, windowDays: 7, limit: 200, series: true }) : [], lastMeasured: sizes ? state?.getSetting?.("appDataUsageLastRun", null) ?? null : null });
  });

  // Each disk's SMART readings over the last weeks, as the daily sampler kept them (M31.2): the same
  // temperature, wear and error figures the Overview already shows any account, over time.
  router.get("/storage/smart-history", (_request, response) => {
    response.json({ disks: smartTrendsByDisk(state?.getSetting?.("smartHistory", {}) ?? {}, { now: now() }) });
  });

  // Each drive's last test for bad sectors. Operators and the owner (ADR-003): it names files on the drive.
  router.get("/storage/drive-tests", auth.requireRole("owner", "operator"), (_request, response) => {
    response.json({ tests: Object.values(state?.getSetting?.("driveTests", {}) ?? {}) });
  });

  // Discover LAN hosts offering SMB (445) or NFS (2049): recent neighbours plus a sweep of each /24.
  // Operators and the owner (M50): a sweep of the LAN is work, and a viewer mounts nothing.
  router.get("/storage/shares/discover", auth.requireRole("owner", "operator"), async (_request, response) => {
    const [addresses, neighbours] = await Promise.all([
      run(ipBinary, ["-j", "-4", "address", "show"], { timeout: 10_000 }),
      run(ipBinary, ["-j", "-4", "neigh", "show"], { timeout: 10_000 }),
    ]);
    const known = new Map();
    for (const device of neighbours.ok ? parseNeighbors(neighbours.stdout) : []) known.set(device.address, { address: device.address, mac: device.mac, interface: device.interface });
    let lanInterfaces = [];
    try {
      lanInterfaces = (JSON.parse(addresses.stdout || "[]"))
        .filter((link) => !ignoredInterfaces.test(link.ifname ?? ""))
        .flatMap((link) => (link.addr_info ?? []).filter((info) => info.family === "inet" && info.scope === "global").map((info) => ({ interface: link.ifname, address: info.local, prefix: info.prefixlen })));
    } catch { lanInterfaces = []; }
    const candidates = new Map(known);
    for (const link of lanInterfaces) {
      for (const host of subnetHosts(link.address, link.prefix).slice(0, sweepLimit)) if (!candidates.has(host)) candidates.set(host, { address: host, mac: null, interface: link.interface });
    }
    const probed = await mapLimit([...candidates.values()], 64, async (candidate) => {
      const [smb, nfs] = await Promise.all([probe(candidate.address, 445), probe(candidate.address, 2049)]);
      return { ...candidate, smb, nfs };
    });
    const found = probed.filter((entry) => entry.smb || entry.nfs);
    const named = await mapLimit(found, 16, async (entry) => {
      const names = await Promise.race([reverse(entry.address).catch(() => []), new Promise((resolve) => setTimeout(() => resolve([]), 1500))]);
      return { ...entry, name: names[0] ?? null };
    });
    response.json({ devices: named.sort((a, b) => a.address.localeCompare(b.address, undefined, { numeric: true })), scanned: candidates.size, interfaces: lanInterfaces.map((link) => `${link.interface} ${link.address}/${link.prefix}`) });
  });

  async function clientAddresses() {
    let addresses = { tailscaleDnsName: null, tailscaleAddress: null, lanAddress: null };
    try {
      const snapshot = inventory ? await inventory.inspect() : null;
      const ipv4 = (entry) => /^\d+\.\d+\.\d+\.\d+$/.test(entry.address ?? "");
      addresses = {
        tailscaleDnsName: snapshot?.network?.tailscale?.dnsName ?? null,
        tailscaleAddress: snapshot?.network?.addresses?.find((entry) => ipv4(entry) && String(entry.interface ?? "").startsWith("tailscale"))?.address ?? null,
        lanAddress: snapshot?.network?.addresses?.find((entry) => ipv4(entry) && !String(entry.interface ?? "").startsWith("tailscale") && !/^(lo|docker|br-|virbr|veth)/.test(String(entry.interface ?? "")))?.address ?? null,
      };
    } catch { /* addresses are a convenience */ }
    return addresses;
  }

  // The NFS server this server runs.
  router.get("/storage/nfs", async (_request, response) => {
    let state = { installed: false, running: null, configured: false, config: { managed: false, scope: "tailscale", exports: [] } };
    let error = null;
    try { if (helper) state = await helper.request("nfs.inspect", {}, { timeoutMs: 30_000 }); } catch (requestError) { error = helperFailure(requestError)?.error ?? requestError.message; }
    response.json({ ...state, error, ...(await clientAddresses()) });
  });

  // The file server (Samba) this server runs: state from the helper plus the addresses clients should use.
  // samba.inspect needs an operator (ADR-003) for two fields: each share's recycle-bin size and its
  // folder's owner, read as root. The rest is smb.conf and the sambashare group, which any account
  // on the server can read, so a viewer gets the shares without those two (M29.4).
  router.get("/storage/samba", async (request, response) => {
    let state = { installed: false, running: null, configured: false, config: { managed: false, workgroup: "WORKGROUP", scope: "tailscale", interfaces: [], shares: [] }, users: [] };
    let error = null;
    try { if (helper) state = await helper.request("samba.inspect", {}, { timeoutMs: 30_000 }); } catch (requestError) { error = helperFailure(requestError)?.error ?? requestError.message; }
    if (!readsThroughHelper(request) && Array.isArray(state?.config?.shares)) {
      state = { ...state, config: { ...state.config, shares: state.config.shares.map(({ recycleBytes: _size, ownerUid: _owner, ...share }) => share) } };
    }
    let addresses = { tailscaleDnsName: null, tailscaleAddress: null, lanAddress: null };
    try {
      const snapshot = inventory ? await inventory.inspect() : null;
      const ipv4 = (entry) => /^\d+\.\d+\.\d+\.\d+$/.test(entry.address ?? "");
      addresses = {
        tailscaleDnsName: snapshot?.network?.tailscale?.dnsName ?? null,
        tailscaleAddress: snapshot?.network?.addresses?.find((entry) => ipv4(entry) && String(entry.interface ?? "").startsWith("tailscale"))?.address ?? null,
        lanAddress: snapshot?.network?.addresses?.find((entry) => ipv4(entry) && !String(entry.interface ?? "").startsWith("tailscale") && !/^(lo|docker|br-|virbr|veth)/.test(String(entry.interface ?? "")))?.address ?? null,
      };
    } catch { /* addresses are a convenience */ }
    response.json({ ...state, error, ...addresses });
  });

  // List shares on one host. SMB passwords go to smbclient on stdin, never as an argument.
  // Twelve listings a minute per account (M50): each is an smbclient or showmount run against another host.
  router.post("/storage/shares/list", auth.requireCsrf, rateLimited(createRateLimit({ count: 12, perMs: 60_000 }), "share-list", { message: "Several share listings ran just now; wait a minute" }), async (request, response) => {
    const { kind, host, username = null, password = null, domain = null } = request.body ?? {};
    if (!["smb", "nfs"].includes(kind) || typeof host !== "string" || !hostPattern.test(host)) return response.status(400).json({ error: "kind must be smb or nfs and host a hostname or IP", code: "invalid_request" });
    if (username !== null && (typeof username !== "string" || !credentialPattern.test(username))) return response.status(400).json({ error: "username is invalid", code: "invalid_request" });
    if (domain !== null && (typeof domain !== "string" || !credentialPattern.test(domain))) return response.status(400).json({ error: "domain is invalid", code: "invalid_request" });
    if (kind === "nfs") {
      const result = await run(showmountBinary, ["-e", "--no-headers", host], { timeout: 15_000 });
      if (!result.ok) return response.status(502).json({ error: /ENOENT|not found/i.test(result.stderr) && !result.stdout ? "nfs-common (showmount) is not installed" : result.stderr.split("\n").filter(Boolean).at(-1) ?? "showmount failed", code: "list_failed" });
      return response.json({ shares: parseShowmount(result.stdout) });
    }
    const user = username ? (domain ? `${domain}\\${username}` : username) : null;
    const args = ["-L", `//${host}`, "-g", ...(user ? ["-U", user] : ["-N"])];
    const result = await run(smbclientBinary, args, { timeout: 20_000, ...(user ? { input: `${typeof password === "string" ? password : ""}\n` } : {}) });
    if (!result.ok && !parseSmbclientList(result.stdout).length) {
      const text = `${result.stderr}\n${result.stdout}`;
      const error = /ENOENT/.test(text) ? "smbclient is not installed; install it to list shares, or type the share name"
        : /NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED/.test(text) ? "The NAS refused these credentials (on a My Cloud Home, enable local network access in the app first)"
          : /NT_STATUS_CONNECTION_REFUSED|NT_STATUS_IO_TIMEOUT|NT_STATUS_HOST_UNREACHABLE|Connection to .* failed/.test(text) ? "The host did not answer on port 445"
            : text.split("\n").filter(Boolean).at(-1) ?? "smbclient failed";
      return response.status(502).json({ error, code: "list_failed" });
    }
    return response.json({ shares: parseSmbclientList(result.stdout) });
  });

  return router;
}
