/**
 * The family status page (M63): a page with no sign-in, so most of this is what it must refuse and
 * what it must never say.
 */
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appUptimeKey, createFamilyStatus, familyStatusDoor, familyStatusKey, familyStatusProblem, foldLooks, freshForMs, stateOf, statusKeyHeader, uptimeOf } from "./family-status.mjs";
import { createSettingsRouter } from "./routes/settings.mjs";

const hourMs = 3600_000;
const at = Date.parse("2026-12-04T10:20:00Z");
const hour = Math.floor(at / hourMs) * hourMs;

/** An app as app.inspect describes it, with the fields the page must not copy out. */
function app(id, name, container = {}, extra = {}) {
  return {
    id, name, installed: true, sidecars: [],
    container: { exists: true, running: true, status: "running", health: "none", restarts: 0, startedAt: "2026-12-01T00:00:00Z", image: `ghcr.io/example/${id}:9.9.9`, ...container },
    urls: [{ url: `http://192.0.2.10:8096/${id}` }], published: [{ host: 8096, address: "0.0.0.0" }],
    state: { image: `ghcr.io/example/${id}:9.9.9`, values: { env: { TOKEN: "secret-value" } } },
    ...extra,
  };
}

function memoryStore() {
  const settings = new Map();
  const audits = [];
  const store = {
    getSetting: (key, fallback) => (settings.has(key) ? structuredClone(settings.get(key)) : fallback),
    setSetting: (key, value) => { settings.set(key, structuredClone(value)); return value; },
    updateSetting: (key, fallback, transform) => { const { value, result } = transform(store.getSetting(key, fallback)); store.setSetting(key, value); return result; },
    recordAudit: (type, entry) => audits.push({ type, ...entry }),
  };
  return { store, settings, audits };
}

describe("what a person in the house would say about an app", () => {
  it("is working, having trouble, not working or turned off", () => {
    expect(stateOf(app("a", "A"))).toBe("up");
    expect(stateOf(app("a", "A", { health: "unhealthy" }))).toBe("trouble");
    expect(stateOf(app("a", "A", {}, { sidecars: [{ id: "vpn", running: false, status: "restarting" }] }))).toBe("trouble");
    expect(stateOf(app("a", "A", { running: false, status: "exited" }))).toBe("down");
    expect(stateOf(app("a", "A", { status: "restarting", running: true }))).toBe("down");
    // Paused holds its ports and answers nothing (app-run-state.mjs).
    expect(stateOf(app("a", "A", { status: "paused" }))).toBe("down");
    expect(stateOf(app("a", "A", { running: false, status: "exited" }), { stoppedOnPurpose: true })).toBe("off");
    // Stopped on purpose once and started again since: it is judged as it is now.
    expect(stateOf(app("a", "A"), { stoppedOnPurpose: true })).toBe("up");
    expect(stateOf({ ...app("a", "A"), installed: false })).toBeNull();
    expect(stateOf({ id: "a", installed: true })).toBe("down");
    expect(stateOf(null)).toBeNull();
  });
});

describe("a week of looks, by the hour", () => {
  it("adds a look to its hour, and counts only working as up", () => {
    let history = foldLooks({}, [{ id: "jellyfin", state: "up" }, { id: "pihole", state: "trouble" }], at);
    history = foldLooks(history, [{ id: "jellyfin", state: "down" }, { id: "pihole", state: "up" }], at + 5 * 60_000);
    expect(history).toEqual({ jellyfin: [[hour, 2, 1]], pihole: [[hour, 2, 1]] });
    history = foldLooks(history, [{ id: "jellyfin", state: "up" }, { id: "pihole", state: "up" }], at + hourMs);
    expect(history.jellyfin).toEqual([[hour, 2, 1], [hour + hourMs, 1, 1]]);
  });

  it("does not count an app turned off on purpose, and forgets one no longer installed", () => {
    const history = foldLooks({ jellyfin: [[hour, 3, 3]], gone: [[hour, 3, 3]] }, [{ id: "jellyfin", state: "off" }, { id: "removed", state: null }], at);
    expect(history).toEqual({ jellyfin: [[hour, 3, 3]] });
  });

  it("drops hours older than a week, and anything malformed it finds kept", () => {
    const weekAgo = hour - 7 * 24 * hourMs;
    const history = foldLooks({ jellyfin: [[weekAgo, 4, 4], [hour - hourMs, 2, 3], [hour - hourMs + 1, 2, 2], "x", [hour - 2 * hourMs, -1, 0], [hour - 3 * hourMs, 2, 2]] }, [{ id: "jellyfin", state: "up" }], at);
    expect(history.jellyfin).toEqual([[hour - 3 * hourMs, 2, 2], [hour, 1, 1]]);
  });

  it("skips ids that are not app ids, and reads a history that is not an object as none", () => {
    expect(foldLooks("junk", [{ id: "../etc", state: "up" }, { id: "__proto__", state: "up" }, { id: "Jelly", state: "up" }, { id: "ok-app", state: "up" }], at)).toEqual({ "ok-app": [[hour, 1, 1]] });
  });

  it("says the share of looks working over the day and the week, and nothing with no looks", () => {
    const entries = [[hour - 48 * hourMs, 10, 0], [hour, 10, 9]];
    expect(uptimeOf(entries, at)).toEqual({ day: 90, week: 45 });
    expect(uptimeOf([], at)).toEqual({ day: null, week: null });
    expect(uptimeOf("junk", at)).toEqual({ day: null, week: null });
  });
});

describe("what the owner may choose", () => {
  it("takes a short one-line title and a list of app ids, or every app", () => {
    expect(familyStatusProblem({ title: "Our house", apps: ["jellyfin", "pihole"] })).toBeNull();
    expect(familyStatusProblem({ title: null, apps: null })).toBeNull();
    expect(familyStatusProblem({ title: "x".repeat(61) })).toMatch(/60 characters/);
    expect(familyStatusProblem({ title: "Home\nserver" })).toMatch(/one line/);
    expect(familyStatusProblem({ title: "Home\u0007" })).toMatch(/one line/);
    expect(familyStatusProblem({ title: 42 })).toMatch(/text/);
    expect(familyStatusProblem({ apps: "jellyfin" })).toMatch(/list/);
    expect(familyStatusProblem({ apps: ["../../etc/passwd"] })).toMatch(/not an app id/);
    expect(familyStatusProblem({ apps: [{ id: "jellyfin" }] })).toMatch(/not an app id/);
    expect(familyStatusProblem({ apps: Array.from({ length: 101 }, (_, index) => `app-${index}`) })).toMatch(/at most 100/);
  });
});

describe("the link and the page", () => {
  function service({ applications = [app("jellyfin", "Jellyfin"), app("pihole", "Pi-hole", { running: false, status: "exited" }), app("vault", "Vaultwarden")], fail = false } = {}) {
    const { store, settings, audits } = memoryStore();
    let clock = at;
    const reads = { count: 0 };
    let failing = fail;
    const familyStatus = createFamilyStatus({
      store,
      readApps: async () => { reads.count += 1; if (failing) throw new Error("helper down"); return { applications }; },
      now: () => new Date(clock),
    });
    return { familyStatus, store, settings, audits, reads, advance: (ms) => { clock += ms; }, failWith: (value) => { failing = value; } };
  }

  it("opens nothing before a link is made, whatever is sent", async () => {
    const { familyStatus } = service();
    for (const key of [undefined, null, "", "a".repeat(43), ["a".repeat(43)], { key: "x" }, 43]) expect(await familyStatus.view(key)).toBeNull();
  });

  it("opens with the key it made, keeps only the key's digest, and stops opening once replaced or turned off", async () => {
    const { familyStatus, settings, audits } = service();
    const { key } = familyStatus.makeLink("owner-1");
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify([...settings.entries()])).not.toContain(key);
    expect(settings.get(familyStatusKey).hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await familyStatus.view(key)).not.toBeNull();

    // Near misses: one character off, the digest itself, padded, cut short, far too long.
    const flipped = `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`;
    for (const wrong of [flipped, settings.get(familyStatusKey).hash, `${key} `, key.slice(0, 30), key.repeat(4), `${key}\n`]) expect(await familyStatus.view(wrong)).toBeNull();

    const { key: next } = familyStatus.makeLink("owner-1");
    expect(await familyStatus.view(key)).toBeNull();
    expect(await familyStatus.view(next)).not.toBeNull();

    expect(familyStatus.removeLink("owner-1")).toEqual({ removed: true });
    expect(await familyStatus.view(next)).toBeNull();
    expect(familyStatus.removeLink("owner-1")).toEqual({ removed: false });
    expect(audits.map((entry) => entry.type)).toEqual(["settings.family-status.link-made", "settings.family-status.link-made", "settings.family-status.link-removed"]);
    expect(audits[1].details).toEqual({ replaced: true });
  });

  it("does not trust a saved row it did not write", async () => {
    const { familyStatus, settings } = service();
    settings.set(familyStatusKey, { hash: "not-a-digest", title: "x".repeat(500), apps: "all" });
    expect(await familyStatus.view("a".repeat(43))).toBeNull();
    const owner = await familyStatus.ownerView();
    expect(owner.link).toBeNull();
    expect(owner.title).toBe("Home server");
    expect(owner.apps).toBeNull();
  });

  it("says each chosen app's name and state and nothing else about it", async () => {
    const { familyStatus } = service();
    const { key } = familyStatus.makeLink("owner-1");
    const page = await familyStatus.view(key);
    expect(page).toEqual({
      title: "Home server", checkedAt: new Date(at).toISOString(), read: true,
      apps: [
        { name: "Jellyfin", state: "up", uptime: { day: null, week: null } },
        { name: "Pi-hole", state: "down", uptime: { day: null, week: null } },
        { name: "Vaultwarden", state: "up", uptime: { day: null, week: null } },
      ],
    });
    const said = JSON.stringify(page);
    for (const secret of ["192.0.2.10", "8096", "ghcr.io", "9.9.9", "secret-value", "jellyfin", "pihole", "startedAt"]) expect(said).not.toContain(secret);
  });

  it("shows only the apps the owner chose, under the owner's title, and the link stays the same", async () => {
    const { familyStatus, audits } = service();
    const { key } = familyStatus.makeLink("owner-1");
    familyStatus.configure({ title: "  The Smiths' server ", apps: ["jellyfin", "jellyfin", "not-installed"] }, "owner-1");
    const page = await familyStatus.view(key);
    expect(page.title).toBe("The Smiths' server");
    expect(page.apps.map((entry) => entry.name)).toEqual(["Jellyfin"]);
    expect(() => familyStatus.configure({ title: "a\nb", apps: null }, "owner-1")).toThrow(/one line/);
    expect(audits.at(-1)).toMatchObject({ type: "settings.family-status.changed", details: { title: "The Smiths' server", apps: 2 } });
  });

  it("says an app turned off on purpose is off, not down", async () => {
    const { familyStatus, settings } = service();
    settings.set("appStops", { pihole: { at: "2026-12-04T09:00:00Z" } });
    const { key } = familyStatus.makeLink("owner-1");
    expect((await familyStatus.view(key)).apps.find((entry) => entry.name === "Pi-hole").state).toBe("off");
  });

  it("asks the helper at most once a minute however many look, and keeps the last read when one fails", async () => {
    const { familyStatus, reads, advance, failWith } = service();
    const { key } = familyStatus.makeLink("owner-1");
    await Promise.all(Array.from({ length: 20 }, () => familyStatus.view(key)));
    expect(reads.count).toBe(1);
    advance(freshForMs - 1);
    await familyStatus.view(key);
    expect(reads.count).toBe(1);
    advance(1);
    failWith(true);
    const page = await familyStatus.view(key);
    expect(reads.count).toBe(2);
    expect(page.checkedAt).toBe(new Date(at).toISOString());
    expect(page.apps).toHaveLength(3);
  });

  it("says it could not read the apps when it never has", async () => {
    const { familyStatus } = service({ fail: true });
    const { key } = familyStatus.makeLink("owner-1");
    expect(await familyStatus.view(key)).toEqual({ title: "Home server", checkedAt: null, read: false, apps: [] });
  });

  it("samples every installed app into the week's hours and reports the uptime it kept", async () => {
    const { familyStatus, settings, advance } = service();
    await familyStatus.tick();
    advance(5 * 60_000);
    await familyStatus.tick();
    expect(settings.get(appUptimeKey)).toEqual({ jellyfin: [[hour, 2, 2]], pihole: [[hour, 2, 0]], vault: [[hour, 2, 2]] });
    const { key } = familyStatus.makeLink("owner-1");
    const page = await familyStatus.view(key);
    expect(page.apps.find((entry) => entry.name === "Pi-hole").uptime).toEqual({ day: 0, week: 0 });
    expect(page.apps.find((entry) => entry.name === "Jellyfin").uptime).toEqual({ day: 100, week: 100 });
  });

  it("gives the owner the apps to choose from and the page as it reads now", async () => {
    const { familyStatus } = service({ applications: [app("pihole", "Pi-hole"), { ...app("old", "Old"), installed: false }, app("jellyfin", "Jellyfin")] });
    familyStatus.makeLink("owner-1");
    const owner = await familyStatus.ownerView();
    expect(owner.link).toEqual({ createdAt: new Date(at).toISOString() });
    expect(owner.installed).toEqual([{ id: "jellyfin", name: "Jellyfin" }, { id: "pihole", name: "Pi-hole" }]);
    expect(owner.preview.apps.map((entry) => entry.name)).toEqual(["Jellyfin", "Pi-hole"]);
    expect(JSON.stringify(owner)).not.toMatch(/[0-9a-f]{64}/);
  });
});

describe("the doors", () => {
  let server; let base; let made; let allow = true;
  const { store } = memoryStore();
  const familyStatus = createFamilyStatus({ store, readApps: async () => ({ applications: [app("jellyfin", "Jellyfin")] }), now: () => new Date(at) });
  const passwordOk = new Set(["right password"]);
  const auth = {
    requireRole: (...roles) => (request, response, next) => (roles.includes(request.boxpilotSession.owner.role) ? next() : response.status(403).json({ error: "forbidden" })),
    requireCsrf: (_request, _response, next) => next(),
    checkPasswordOrElevation: async (_request, _owner, password) => ({ ok: passwordOk.has(password), blocked: false }),
    rejectThrottled: (response) => response.status(429).json({ error: "throttled" }),
  };
  const state = { ...store, findOwnerById: (id) => ({ id, role: "owner" }) };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.get("/api/v1/family-status", familyStatusDoor({ familyStatus, allowed: async () => allow }));
    app.use((request, _response, next) => { request.boxpilotSession = { owner: { id: "owner-1", role: request.get("x-test-role") ?? "owner" } }; next(); });
    app.use("/api/v1", createSettingsRouter({ state, notifications: { describe: () => ({ configured: false }) }, familyStatus, auth }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server?.close());

  const look = (key) => fetch(`${base}/api/v1/family-status`, { headers: key === undefined ? {} : { [statusKeyHeader]: key } });
  const send = (method, url, body, role = "owner") => fetch(`${base}${url}`, { method, headers: { "Content-Type": "application/json", "x-test-role": role }, body: body ? JSON.stringify(body) : undefined });

  it("makes a link only with the owner's password, and shows the key that once", async () => {
    expect((await send("POST", "/api/v1/settings/family-status/link", { password: "wrong" })).status).toBe(401);
    expect((await send("POST", "/api/v1/settings/family-status/link", { password: "right password" }, "operator")).status).toBe(403);
    const response = await send("POST", "/api/v1/settings/family-status/link", { password: "right password" });
    expect(response.status).toBe(201);
    made = await response.json();
    expect(made.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const owner = await (await send("GET", "/api/v1/settings/family-status")).json();
    expect(JSON.stringify(owner)).not.toContain(made.key);
    expect(owner.link).not.toBeNull();
  });

  it("keeps the owner's settings from every other role", async () => {
    for (const role of ["operator", "viewer"]) {
      expect((await send("GET", "/api/v1/settings/family-status", null, role)).status).toBe(403);
      expect((await send("PUT", "/api/v1/settings/family-status", { title: "x" }, role)).status).toBe(403);
      expect((await send("DELETE", "/api/v1/settings/family-status/link", null, role)).status).toBe(403);
    }
  });

  it("answers the page with the key in the header, and a wrong or missing key like a missing page", async () => {
    const page = await look(made.key);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await page.json()).apps).toEqual([{ name: "Jellyfin", state: "up", uptime: { day: null, week: null } }]);
    const missing = await look(undefined);
    const wrong = await look("A".repeat(43));
    expect([missing.status, wrong.status]).toEqual([404, 404]);
    expect(await wrong.json()).toEqual(await missing.json());
    // The key never works from the address, where logs would keep it.
    expect((await fetch(`${base}/api/v1/family-status?key=${made.key}`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/family-status/${made.key}`)).status).toBe(404);
  });

  it("turns away a source over its limit before any key is compared", async () => {
    allow = false;
    try {
      const response = await look(made.key);
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("60");
    } finally { allow = true; }
  });

  it("refuses a bad choice in words, and turning the link off needs no password", async () => {
    const bad = await send("PUT", "/api/v1/settings/family-status", { title: "ok", apps: ["Not An Id"] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/not an app id/);
    expect((await send("PUT", "/api/v1/settings/family-status", { title: "Ours", apps: null })).status).toBe(200);
    expect((await send("DELETE", "/api/v1/settings/family-status/link")).status).toBe(200);
    expect((await look(made.key)).status).toBe(404);
  });
});
