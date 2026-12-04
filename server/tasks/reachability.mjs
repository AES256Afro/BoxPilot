/**
 * The reachability doctor's hands: open real connections to the addresses the planner chose.
 *
 * A task rather than helper work, because the helper runs with PrivateNetwork=true and cannot
 * open a connection at all. Every probe is a single GET with a short timeout; a certificate that
 * would not verify is reported, not refused, because "answers, but a browser will warn" is
 * exactly the evidence the owner needs.
 *
 * The URLs come from the planner, which builds them from the app's own recorded ports and this
 * host's own addresses. Validation here still pins the shape: http(s) only, a bounded count.
 */
import http from "node:http";
import https from "node:https";

const probeLimit = 24;

function probeOne(url, timeoutMs, sourceAddress = null) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(url); } catch { return resolve({ outcome: "error", error: "not a valid address" }); }
    if (!["http:", "https:"].includes(target.protocol)) return resolve({ outcome: "error", error: "only http and https are probed" });
    const started = Date.now();
    const transport = target.protocol === "https:" ? https : http;
    // Binding the source to the host's own LAN address makes the kernel present this connection
    // the way a device on the network would arrive, instead of via the bridge address that
    // container firewalls quietly whitelist. The difference between those two vantages is
    // exactly how a tunnel's inbound firewall hid from every on-host check.
    const request = transport.request(target, { method: "GET", timeout: timeoutMs, rejectUnauthorized: false, ...(sourceAddress ? { localAddress: sourceAddress } : {}) }, (response) => {
      // Only read for https, where the socket is a TLS one.
      const socket = /** @type {import("node:tls").TLSSocket} */ (response.socket);
      const tls = target.protocol === "https:" ? (socket.authorized ? "verified" : "unverified") : null;
      response.resume();
      resolve({ outcome: "answered", status: response.statusCode, ms: Date.now() - started, ...(tls ? { tls } : {}) });
    });
    request.on("timeout", () => { request.destroy(new Error("timeout")); });
    request.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
      if (error.message === "timeout") return resolve({ outcome: "timeout", ms: Date.now() - started });
      if (error.code === "ECONNREFUSED") return resolve({ outcome: "refused", ms: Date.now() - started });
      resolve({ outcome: "error", error: error.code ?? error.message, ms: Date.now() - started });
    });
    request.end();
  });
}

/** @param {{ probes?: Array<{ id: string, url: string, sourceAddress?: string }> }} [parameters] */
export async function probeAddresses({ probes } = {}, { timeoutMs = 4000 } = {}) {
  if (!Array.isArray(probes) || probes.length === 0) return { results: [] };
  if (probes.length > probeLimit) throw new Error(`At most ${probeLimit} addresses are probed at once`);
  const results = await Promise.all(probes.map(async (probe) => {
    if (!probe || typeof probe.id !== "string" || typeof probe.url !== "string") return { id: String(probe?.id ?? "?"), outcome: "error", error: "malformed probe" };
    return { id: probe.id, url: probe.url, ...(await probeOne(probe.url, timeoutMs, typeof probe.sourceAddress === "string" ? probe.sourceAddress : null)) };
  }));
  return { results };
}

/** What the last try met, in words for the job's log. */
function answerWords(last) {
  if (!last) return "it was not asked";
  if (last.outcome === "answered") return `it answered with HTTP ${last.status}`;
  if (last.outcome === "refused") return "nothing was listening there";
  if (last.outcome === "timeout") return "it did not answer in time";
  return `the connection failed (${String(last.error ?? "unknown").slice(0, 80)})`;
}

const ipLiteral = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[[0-9a-fA-F:.]+\])$/;

/**
 * An app's health check over HTTP (M59): its web port asked every two seconds until it answers under
 * 500 or the time runs out. One task for the whole wait, since each task is a unit started for it.
 * The helper builds the address from the app's manifest and deployed compose file; it is held here
 * to plain http on an address literal, so no name is ever looked up.
 *
 * @param {{ url?: string, timeoutSeconds?: number }} [parameters]
 * @param {{ probe?: (url: string, timeoutMs: number) => Promise<any>, sleep?: (ms: number) => Promise<void>, clock?: () => number }} [dependencies]
 */
export async function waitForAnswer({ url, timeoutSeconds } = {}, { probe = probeOne, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), clock = Date.now } = {}) {
  let target;
  try { target = new URL(String(url ?? "")); } catch { throw new Error("not a valid address"); }
  if (target.protocol !== "http:" || !ipLiteral.test(target.hostname) || target.username || target.password) throw new Error("only plain http to an address is checked");
  if (!(Number.isInteger(timeoutSeconds) && timeoutSeconds >= 1 && timeoutSeconds <= 900)) throw new Error("timeoutSeconds must be a whole number from 1 to 900");
  const deadline = clock() + timeoutSeconds * 1000;
  let attempts = 0;
  let last = null;
  for (;;) {
    attempts += 1;
    last = await probe(target.href, Math.min(5000, Math.max(1000, deadline - clock())));
    if (last?.outcome === "answered" && Number.isInteger(last.status) && last.status < 500) return { answered: true, status: last.status, attempts };
    if (clock() + 2000 >= deadline) return { answered: false, attempts, last: answerWords(last) };
    await sleep(2000);
  }
}
