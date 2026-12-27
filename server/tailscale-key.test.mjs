import { describe, expect, it, vi } from "vitest";
import { collectorAvailability, createHealthAlerts, evaluateHealth } from "./health-alerts.mjs";
import { createInventoryService } from "./inventory.mjs";
import { createNetworkService } from "./network.mjs";
import { readTailscaleKey, readTailscaleLoginUrl, tailscaleKeyStage } from "./tailscale-key.mjs";

const status = (value) => JSON.stringify(value);
const now = new Date("2026-12-27T12:00:00Z");
const inDays = (days) => new Date(now.getTime() + days * 86_400_000).toISOString();

describe("the key in `tailscale status --json`", () => {
  it("reads the expiry of a connected server", () => {
    expect(readTailscaleKey(status({ BackendState: "Running", HaveNodeKey: true, Self: { KeyExpiry: "2027-01-10T09:00:00Z" } }))).toEqual({ known: true, expiresAt: "2027-01-10T09:00:00.000Z", signInNeeded: false });
  });

  it.each([
    ["left out", {}], ["the zero time", { KeyExpiry: "0001-01-01T00:00:00Z" }], ["not a time", { KeyExpiry: "soon" }], ["not text", { KeyExpiry: 5 }],
  ])("reads a key that never expires as one: %s", (_name, Self) => {
    expect(readTailscaleKey(status({ BackendState: "Running", Self }))).toEqual({ known: true, expiresAt: null, signInNeeded: false });
  });

  it.each([
    ["the key has expired", { HaveNodeKey: true, Self: { KeyExpiry: "2026-12-20T09:00:00Z", Expired: true } }, true],
    ["after a restart, when only the state is left", { HaveNodeKey: true, Self: {} }, true],
    ["an older Tailscale with no HaveNodeKey", { Self: { KeyExpiry: "2026-12-20T09:00:00Z" } }, true],
    ["never joined, or signed out on purpose", { Self: {} }, false],
  ])("tells a lapsed sign-in from a server that is not joined: %s", (_name, rest, signInNeeded) => {
    expect(readTailscaleKey(status({ BackendState: "NeedsLogin", ...rest })).signInNeeded).toBe(signInNeeded);
  });

  it.each(["", "not json", "null", "[]", '"Running"', status({}), status({ BackendState: "NoState" }), status({ BackendState: "Starting", Self: { KeyExpiry: "2027-01-10T09:00:00Z" } }), status({ BackendState: 3 })])("has no answer from %j", (stdout) => {
    expect(readTailscaleKey(stdout)).toEqual({ known: false, expiresAt: null, signInNeeded: false });
  });
});

describe("the sign-in link", () => {
  const link = (AuthURL, BackendState = "NeedsLogin") => readTailscaleLoginUrl(status({ BackendState, AuthURL }));

  it("is Tailscale's, or a self-hosted control server's", () => {
    expect(link("https://login.tailscale.com/a/0123456789ab")).toBe("https://login.tailscale.com/a/0123456789ab");
    expect(link("https://headscale.example.com/register/abc")).toBe("https://headscale.example.com/register/abc");
  });

  it.each(["", "http://login.tailscale.com/a/1", "javascript:alert(1)", "data:text/html,x", "//login.tailscale.com/a/1", "https://login.tailscale.com@evil.example/a", "https://a:b@login.tailscale.com/a", null, 5, {}])("is nothing for %j", (value) => {
    expect(link(value)).toBeNull();
  });

  it("is nothing while the server is signed in, or when the status cannot be read", () => {
    expect(link("https://login.tailscale.com/a/1", "Running")).toBeNull();
    expect(readTailscaleLoginUrl("not json")).toBeNull();
  });
});

describe("how far along the key is", () => {
  const stage = (key, connected = true) => tailscaleKeyStage({ known: true, expiresAt: null, signInNeeded: false, ...key }, { connected, now });
  it.each([[15, null], [14.01, null], [14, 1], [3.01, 1], [3, 2], [0.01, 2], [0, 3], [-5, 3]])("with %d days left it is %j", (days, expected) => {
    expect(stage({ expiresAt: inDays(days) })).toBe(expected);
  });

  it("says nothing about a key that never expires, one not read, or a Tailscale turned off by hand", () => {
    expect(stage({})).toBeNull();
    expect(stage({ known: false, expiresAt: inDays(1) })).toBeNull();
    expect(stage({ expiresAt: inDays(1) }, false)).toBeNull();
    expect(tailscaleKeyStage(null, { connected: true, now })).toBeNull();
    expect(stage({ signInNeeded: true }, false)).toBe(3);
  });
});

describe("where the two services put it", () => {
  const answering = (result) => vi.fn(async (command) => (command === "tailscale" ? result : { ok: false, stdout: "", code: 1 }));
  const signedOut = { BackendState: "NeedsLogin", HaveNodeKey: true, AuthURL: "https://login.tailscale.com/a/0123456789ab", Self: { KeyExpiry: "2026-12-20T09:00:00Z" } };

  it("the tailnet read carries the key and the link", async () => {
    const read = (result) => createNetworkService({ runCommand: answering(result), getNetworkInterfaces: () => ({}) }).tailnet();
    expect(await read({ ok: true, stdout: status(signedOut) })).toMatchObject({ available: true, connected: false, key: { known: true, expiresAt: "2026-12-20T09:00:00.000Z", signInNeeded: true }, loginUrl: "https://login.tailscale.com/a/0123456789ab" });
    expect(await read({ ok: false, stdout: "" })).toMatchObject({ available: false, key: null, loginUrl: null });
  });

  // Uninstalling Tailscale answers the alert; a daemon that did not answer must not.
  it.each([["no tailscale command", "ENOENT", true], ["tailscaled not answering", 1, false], ["a read that timed out", null, false]])("the inventory with %s", async (_name, code, known) => {
    const service = createInventoryService({
      helper: { request: async () => ({ available: false }) }, runCommand: answering({ ok: false, stdout: "", code }),
      readOsRelease: async () => "", getFilesystem: async () => ({ blocks: 1000, bavail: 250, bsize: 4096 }), getNetworkInterfaces: () => ({}),
      maintenance: { inspect: async () => ({}) }, ups: { inspect: async () => ({ available: false }) }, readStorageHealth: async () => "{}", now: () => now,
    });
    const snapshot = await service.inspect();
    expect(snapshot.network.tailscale.key).toEqual({ known, expiresAt: null, signInNeeded: false });
    expect(collectorAvailability(snapshot)["tailscale.key"]).toBe(known);
  });
});

describe("the alert", () => {
  const key = "tailscale.key";
  const running = (expiresAt) => ({ network: { tailscale: { installed: true, connected: true, key: { known: true, expiresAt, signInNeeded: false } } } });
  const loggedOut = (expiresAt = null) => ({ network: { tailscale: { installed: true, connected: false, key: { known: true, expiresAt, signInNeeded: true } } } });
  const unread = { network: { tailscale: { installed: false, connected: false, key: { known: false, expiresAt: null, signInNeeded: false } } } };

  it("names the day and links the page that keeps the server connected", () => {
    const [soon] = evaluateHealth(running("2027-01-10T09:00:00.000Z"), { now });
    expect(soon).toMatchObject({ key, priority: "default", title: "The server's Tailscale key expires on 2027-01-10" });
    expect(soon.message).toContain("https://login.tailscale.com/admin/machines");
    expect(evaluateHealth(running(inDays(2)), { now })[0].priority).toBe("high");
    expect(evaluateHealth(loggedOut("2026-12-20T09:00:00.000Z"), { now })[0]).toMatchObject({ priority: "high", title: "Tailscale needs this server to sign in again", message: expect.stringContaining("expired on 2026-12-20") });
    expect(evaluateHealth(loggedOut(), { now })[0].message).toContain("or it was removed from the tailnet");
    expect(evaluateHealth(running(inDays(60)), { now })).toEqual([]);
    expect(evaluateHealth({}, { now })).toEqual([]);
  });

  /** One server over time: each round is a day and what Tailscale says on it. */
  function world({ target = { kind: "ntfy" } } = {}) {
    const settings = new Map();
    const store = { getSetting: (name, fallback) => settings.get(name) ?? fallback, setSetting: (name, value) => settings.set(name, value), recordAudit: () => {} };
    const send = vi.fn(async () => ({ sent: true }));
    let snapshot = {};
    let clock = now;
    const alerts = createHealthAlerts({ inventory: { inspect: async () => snapshot }, notifications: { getTarget: () => target, send }, store, now: () => clock });
    const round = async (day, next) => { clock = new Date(day); snapshot = next; send.mockClear(); await alerts.check(); return send.mock.calls.map(([message]) => message.title); };
    return { round, send, entry: () => settings.get("healthAlertsState")?.[key], retarget: (value) => { target = value; } };
  }
  const expiry = "2027-01-10T09:00:00.000Z";

  it("is pushed at two weeks, at three days and on the day, once each, then resolved", async () => {
    const { round, entry } = world();
    expect(await round("2026-12-26T12:00:00Z", running(expiry))).toEqual([]);
    expect(await round("2026-12-28T12:00:00Z", running(expiry))).toEqual(["BoxPilot: The server's Tailscale key expires on 2027-01-10"]);
    expect(await round("2027-01-02T12:00:00Z", running(expiry))).toEqual([]);
    expect(await round("2027-01-08T12:00:00Z", running(expiry))).toEqual(["BoxPilot: The server's Tailscale key expires on 2027-01-10"]);
    expect(await round("2027-01-09T12:00:00Z", running(expiry))).toEqual([]);
    expect(await round("2027-01-10T12:00:00Z", loggedOut(expiry))).toEqual(["BoxPilot: Tailscale needs this server to sign in again"]);
    expect(await round("2027-01-10T12:15:00Z", loggedOut())).toEqual([]);
    expect(entry()).toMatchObject({ since: "2026-12-28T12:00:00.000Z", stage: 3, title: "Tailscale needs this server to sign in again" });
    expect(await round("2027-01-11T12:00:00Z", running("2027-07-09T09:00:00.000Z"))).toEqual(["BoxPilot: resolved. Tailscale needs this server to sign in again"]);
    expect(entry()).toBeUndefined();
  });

  it("stands while Tailscale does not answer", async () => {
    const { round, entry } = world();
    await round("2027-01-08T12:00:00Z", running(expiry));
    expect(await round("2027-01-08T12:15:00Z", unread)).toEqual([]);
    expect(entry()).toMatchObject({ stage: 2 });
  });

  it("takes the earlier stage's words after a 30-minute extension, and says it again when that lapses", async () => {
    const { round, entry } = world();
    await round("2027-01-10T12:00:00Z", loggedOut(expiry));
    expect(await round("2027-01-10T12:15:00Z", running("2027-01-10T12:40:00.000Z"))).toEqual([]);
    expect(entry()).toMatchObject({ stage: 2, title: "The server's Tailscale key expires on 2027-01-10" });
    expect(await round("2027-01-10T12:45:00Z", loggedOut("2027-01-10T12:40:00.000Z"))).toEqual(["BoxPilot: Tailscale needs this server to sign in again"]);
  });

  it("says a stage that did not arrive again at the next round", async () => {
    const { round, send, entry } = world();
    await round("2026-12-28T12:00:00Z", running(expiry));
    send.mockRejectedValueOnce(new Error("ntfy is down"));
    await round("2027-01-08T12:00:00Z", running(expiry));
    expect(entry()).toMatchObject({ notified: false });
    expect(await round("2027-01-08T12:15:00Z", running(expiry))).toEqual(["BoxPilot: The server's Tailscale key expires on 2027-01-10"]);
    expect(entry()).toMatchObject({ notified: true, stage: 2 });
  });
});
