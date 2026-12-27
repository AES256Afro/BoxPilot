import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { heartbeatCredential, hostOf, intervalChoices, parseDropIn, parseTimerState, pingOnce, readHeartbeatSettings, readStatus, renderDropIn, sendHeartbeat, validateHeartbeatUrl, writeHeartbeatSettings, writeStatus } from "./heartbeat.mjs";
import { onWindows } from "../test/platform.mjs";

const url = "https://hc-ping.com/5a3f1c2e-0000-4000-8000-00000000abcd";
const clock = () => { let at = Date.parse("2026-09-30T10:00:00Z"); return () => new Date((at += 25)); };
const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
const scratch = async () => { const directory = await mkdtemp(path.join(os.tmpdir(), "bp-heartbeat-")); directories.push(directory); return directory; };

describe("the heartbeat address", () => {
  it("takes http(s) addresses on the internet, the LAN or the tailnet, and nothing that would leak or mislead", () => {
    expect(validateHeartbeatUrl(url)).toBeNull();
    expect(validateHeartbeatUrl("http://192.168.50.30:3001/api/push/Ab12Cd34?status=up&msg=OK&ping=")).toBeNull();
    expect(validateHeartbeatUrl("ftp://example.com/x")).toMatch(/https/);
    expect(validateHeartbeatUrl("https://user:secret@example.com/x")).toMatch(/user name or password/);
    expect(validateHeartbeatUrl("http://169.254.169.254/latest/meta-data")).toMatch(/link-local/);
    expect(validateHeartbeatUrl("not an address")).toMatch(/not an address/);
    expect(validateHeartbeatUrl(`https://example.com/${"x".repeat(2100)}`)).toMatch(/2048/);
  });

  it("is shown only as the host it goes to", () => {
    expect(hostOf(url)).toBe("hc-ping.com");
    expect(hostOf("http://192.168.50.30:3001/api/push/Ab12Cd34")).toBe("192.168.50.30:3001");
    expect(hostOf("nonsense")).toBeNull();
  });
});

describe("one ping", () => {
  it("is one bare GET with no body and no header of BoxPilot's", async () => {
    const seen = [];
    const fetcher = async (target, options) => { seen.push({ target, options }); return new Response("OK", { status: 200 }); };
    const status = await sendHeartbeat(url, { fetcher, now: clock() });
    expect(status).toMatchObject({ ok: true, status: 200, error: null });
    expect(seen).toHaveLength(1);
    expect(seen[0].target).toBe(url);
    expect(seen[0].options.method).toBe("GET");
    expect(seen[0].options.body).toBeUndefined();
    expect(seen[0].options.headers).toBeUndefined();
    expect(seen[0].options.signal).toBeInstanceOf(AbortSignal);
  });

  it("records a refusal or a failure in words that never quote the address, and does not try again", async () => {
    let calls = 0;
    const refused = await sendHeartbeat(url, { fetcher: async () => { calls += 1; return new Response("gone", { status: 404 }); }, now: clock() });
    expect(refused).toMatchObject({ ok: false, status: 404, error: "it answered 404" });
    const unresolved = await sendHeartbeat(url, { fetcher: async () => { calls += 1; throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND", message: `getaddrinfo ENOTFOUND ${url}` } }); }, now: clock() });
    expect(unresolved).toMatchObject({ ok: false, status: null, error: "its name did not resolve" });
    const slow = await sendHeartbeat(url, { fetcher: async () => { calls += 1; throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, now: clock(), timeoutMs: 10_000 });
    expect(slow.error).toBe("no answer within 10 seconds");
    expect(calls).toBe(3);
    for (const status of [refused, unresolved, slow]) expect(JSON.stringify(status)).not.toContain("5a3f1c2e");
  });

  it("reads the address from the credential store and records what happened, or that there is none", async () => {
    const directory = await scratch();
    const statusFile = path.join(directory, "last.json");
    const credentials = { read: async (name) => (name === heartbeatCredential ? url : null) };
    const done = await pingOnce({ credentials, fetcher: async () => new Response(null, { status: 200 }), statusFile, now: clock() });
    expect(done.ok).toBe(true);
    expect(await readStatus({ file: statusFile })).toEqual(done);
    expect(await readFile(statusFile, "utf8")).not.toContain("hc-ping");
    const none = await pingOnce({ credentials: { read: async () => null }, fetcher: async () => { throw new Error("must not be called"); }, statusFile, now: clock() });
    expect(none).toMatchObject({ ok: false, error: "no heartbeat address is saved" });
  });

  it.skipIf(onWindows)("leaves a status file anyone can read, since it holds no secret", async () => {
    const directory = await scratch();
    const statusFile = path.join(directory, "nested", "last.json");
    await writeStatus({ at: "2026-09-30T10:00:00.000Z", ok: true, status: 200, ms: 80, error: null }, { file: statusFile });
    expect((await stat(statusFile)).mode & 0o777).toBe(0o644);
  });
});

describe("a BoxPilot that is down", () => {
  const health = "http://127.0.0.1:9000/api/v1/health";
  /** One server: its env file, its files, and a tick whose requests are recorded. */
  async function server({ watch = null, boxpilot = () => new Response("{}", { status: 200 }) } = {}) {
    const directory = await scratch();
    const files = { statusFile: path.join(directory, "last.json"), settingsFile: path.join(directory, "heartbeat.json"), envFile: path.join(directory, "boxpilot.env") };
    await writeFile(files.envFile, "BOXPILOT_HOST=127.0.0.1\nBOXPILOT_PORT=9000\n");
    if (watch !== null) await writeHeartbeatSettings({ watchBoxPilot: watch }, { file: files.settingsFile });
    const world = { boxpilot, asked: [], pings: 0, files };
    const fetcher = async (target, options) => {
      if (String(target) !== url) { world.asked.push({ target: String(target), options }); return world.boxpilot(options); }
      world.pings += 1;
      return new Response("OK", { status: 200 });
    };
    const now = clock();
    world.tick = (more = {}) => pingOnce({ credentials: { read: async () => url }, fetcher, now, ...files, ...more });
    return world;
  }
  const refused = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };

  it("is asked on its own port before every ping, and a healthy one changes nothing", async () => {
    const world = await server();
    expect(await world.tick()).toMatchObject({ ok: true, status: 200, boxpilot: "up", misses: 0, withheld: false });
    expect(world.asked.map((request) => request.target)).toEqual([health]);
    expect(world.asked[0].options.signal).toBeInstanceOf(AbortSignal);
    expect(world.asked[0].options.headers).toBeUndefined();
    expect(world.pings).toBe(1);
  });

  it("still pings after one tick with no answer, so a restart or an upgrade does not trip the alarm", async () => {
    const world = await server({ boxpilot: refused });
    expect(await world.tick()).toMatchObject({ ok: true, boxpilot: "down", misses: 1, withheld: false });
    expect(world.pings).toBe(1);
    world.boxpilot = () => new Response("{}", { status: 200 });
    expect(await world.tick()).toMatchObject({ ok: true, boxpilot: "up", misses: 0, withheld: false });
    // The count starts again: one more miss later is a first miss, not a second.
    world.boxpilot = refused;
    expect(await world.tick()).toMatchObject({ ok: true, misses: 1, withheld: false });
    expect(world.pings).toBe(3);
  });

  it("withholds the ping from the second tick in a row, and sends it again once BoxPilot answers", async () => {
    const world = await server({ boxpilot: refused });
    await world.tick();
    const second = await world.tick();
    expect(second).toEqual({ at: expect.any(String), ok: false, status: null, ms: 0, error: "BoxPilot has not answered its health check 2 times in a row (the connection was refused), so no ping was sent", boxpilot: "down", misses: 2, withheld: true });
    // Each tick is a new process: the count is whatever the file says.
    expect(await readStatus({ file: world.files.statusFile })).toEqual(second);
    world.boxpilot = () => new Response("starting", { status: 503 });
    expect(await world.tick()).toMatchObject({ withheld: true, misses: 3, error: expect.stringContaining("it answered 503") });
    expect(world.pings).toBe(1);
    world.boxpilot = () => new Response("{}", { status: 200 });
    expect(await world.tick()).toMatchObject({ ok: true, boxpilot: "up", misses: 0, withheld: false });
    expect(world.pings).toBe(2);
    expect(JSON.stringify(second)).not.toContain("5a3f1c2e");
  });

  it("is not asked when the owner turned that off, and the ping goes out whatever BoxPilot does", async () => {
    const world = await server({ watch: false, boxpilot: refused });
    for (let tick = 0; tick < 3; tick += 1) expect(await world.tick()).toMatchObject({ ok: true, boxpilot: null, misses: 0, withheld: false });
    expect(world.asked).toEqual([]);
    expect(world.pings).toBe(3);
    // Turned back on, the misses before it was off do not count.
    await writeHeartbeatSettings({ watchBoxPilot: true }, { file: world.files.settingsFile });
    expect(await world.tick()).toMatchObject({ ok: true, boxpilot: "down", misses: 1, withheld: false });
  });

  it("watches unless the settings file says not to, whatever is in it", async () => {
    const directory = await scratch();
    const file = path.join(directory, "heartbeat.json");
    expect(await readHeartbeatSettings({ file })).toEqual({ watchBoxPilot: true });
    for (const text of ["", "null", "[]", "{", "{\"watchBoxPilot\":\"false\"}", "{\"watchBoxPilot\":0}", "{\"__proto__\":{\"watchBoxPilot\":false}}"]) {
      await writeFile(file, text);
      expect(await readHeartbeatSettings({ file }), text).toEqual({ watchBoxPilot: true });
    }
    await writeHeartbeatSettings({ watchBoxPilot: false }, { file });
    expect(await readHeartbeatSettings({ file })).toEqual({ watchBoxPilot: false });
  });

  it("counts a status file it cannot make sense of as no misses so far", async () => {
    const world = await server({ boxpilot: refused });
    for (const text of ["{", "{\"at\":\"2026-09-30T10:00:00.000Z\",\"misses\":\"7\"}", "{\"at\":\"2026-09-30T10:00:00.000Z\",\"misses\":-3}", "{\"at\":\"2026-09-30T10:00:00.000Z\",\"misses\":1e400}", "{\"at\":\"2026-09-30T10:00:00.000Z\",\"misses\":0.5}", "{\"at\":\"2026-09-30T10:00:00.000Z\",\"misses\":9007199254740991}"]) {
      await writeFile(world.files.statusFile, text);
      expect(await world.tick(), text).toMatchObject({ ok: true, misses: 1, withheld: false });
    }
  });

  it("pings as before when the health check could not be made at all", async () => {
    const world = await server({ boxpilot: refused });
    // A settings file that is there and cannot be read may name another port: nothing is known.
    await rm(world.files.envFile);
    await mkdir(world.files.envFile);
    for (let tick = 0; tick < 3; tick += 1) expect(await world.tick()).toMatchObject({ ok: true, boxpilot: "unknown", misses: 0, withheld: false });
    expect(world.asked).toEqual([]);
    // No file at all is a server on every default, which is asked on 8787.
    await rm(world.files.envFile, { recursive: true });
    await world.tick();
    expect(world.asked.map((request) => request.target)).toEqual(["http://127.0.0.1:8787/api/v1/health"]);
  });

  it("gives a BoxPilot that accepts the connection and never answers a few seconds, not the whole tick", async () => {
    const open = new Set();
    const hung = createServer(() => {});
    hung.on("connection", (socket) => { open.add(socket); });
    await new Promise((resolve) => hung.listen(0, "127.0.0.1", () => resolve(undefined)));
    try {
      const world = await server();
      await writeFile(world.files.envFile, `BOXPILOT_PORT=${/** @type {import("node:net").AddressInfo} */ (hung.address()).port}\n`);
      let pings = 0;
      const fetcher = (target, options) => (String(target) === url ? (pings += 1, Promise.resolve(new Response("OK"))) : fetch(target, options));
      const started = Date.now();
      const first = await world.tick({ fetcher, healthTimeoutMs: 150 });
      const second = await world.tick({ fetcher, healthTimeoutMs: 150 });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(first).toMatchObject({ ok: true, boxpilot: "down", misses: 1, withheld: false });
      expect(second).toMatchObject({ withheld: true, misses: 2, error: expect.stringContaining("no answer within") });
      expect(pings).toBe(1);
    } finally {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => hung.close(() => resolve(undefined)));
    }
  });

  it("asks for five seconds at most by default, which with the ping's ten fits the unit's thirty and the shortest interval", async () => {
    const world = await server({ boxpilot: (options) => new Promise((_resolve, reject) => { options.signal.addEventListener("abort", () => reject(options.signal.reason)); }) });
    const timeouts = [];
    const real = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => { timeouts.push(ms); return real.call(AbortSignal, 20); };
    try {
      expect(await world.tick()).toMatchObject({ boxpilot: "down", misses: 1 });
    } finally { AbortSignal.timeout = real; }
    expect(timeouts).toEqual([5_000, 10_000]);
    expect(timeouts[0] + timeouts[1]).toBeLessThan(30_000);
    expect(timeouts[0] + timeouts[1]).toBeLessThan(Math.min(...intervalChoices) * 60_000);
  });
});

describe("the timer", () => {
  it("writes the interval as a drop-in that replaces the unit's own, and reads it back", () => {
    const text = renderDropIn(10);
    expect(text).toContain("[Timer]\nOnUnitActiveSec=\nOnUnitActiveSec=10min\n");
    expect(parseDropIn(text)).toBe(10);
    expect(parseDropIn("")).toBeNull();
    expect(() => renderDropIn(7)).toThrow(/one of/);
    expect(intervalChoices).toContain(5);
  });

  it("reads whether the timer is installed, enabled and running", () => {
    expect(parseTimerState("LoadState=loaded\nUnitFileState=enabled\nActiveState=active\n")).toEqual({ installed: true, enabled: true, active: true });
    expect(parseTimerState("LoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\n")).toEqual({ installed: true, enabled: false, active: false });
    expect(parseTimerState("LoadState=not-found\nUnitFileState=\nActiveState=inactive\n").installed).toBe(false);
  });
});
