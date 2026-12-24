import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { helperError } from "../helper-errors.mjs";
import { createHostRouter } from "./host.mjs";

const servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.close(resolve); }))); });

async function get(pathname, { role = "owner", ...services }) {
  const app = express();
  app.use((request, _response, next) => { /** @type {any} */ (request).boxpilotSession = { owner: { id: "o1", role } }; next(); });
  const pass = (_request, _response, next) => next();
  const auth = { requireCsrf: pass, requireRole: () => pass };
  app.use(createHostRouter(/** @type {any} */ ({ auth, helper: {}, ...services })));
  const server = await new Promise((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  servers.push(server);
  const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`);
  return { status: response.status, body: await response.json() };
}

describe("GET /runtimes", () => {
  it("reads nodejs.org again for someone who may change things, never for a viewer", async () => {
    const runtimes = { inspect: vi.fn(async () => ({ rows: [] })) };
    await get("/runtimes", { runtimes });
    await get("/runtimes?refresh=1", { runtimes, role: "operator" });
    await get("/runtimes?refresh=1", { runtimes, role: "viewer" });
    expect(runtimes.inspect.mock.calls.map(([options]) => options)).toEqual([{ refresh: false, people: true, owner: true }, { refresh: true, people: true, owner: false }, { refresh: false, people: false, owner: false }]);
  });

  it("says in plain words when the admin service does not answer, and keeps other errors to itself", async () => {
    const down = await get("/runtimes", { runtimes: { inspect: async () => { throw helperError("helper_unavailable", "connect ENOENT /run/boxpilot/helper.sock"); } } });
    expect(down).toMatchObject({ status: 503, body: { code: "helper_unavailable" } });
    expect(JSON.stringify(down.body)).not.toContain("ENOENT");
    const other = await get("/runtimes", { runtimes: { inspect: async () => { throw new TypeError("x is undefined"); } } });
    expect(other).toMatchObject({ status: 503, body: { code: "runtimes_unreadable" } });
    expect(JSON.stringify(other.body)).not.toContain("undefined");
  });
});

describe("GET /updates/overview", () => {
  it("asks Ubuntu, GitHub and nodejs.org again for someone who may change things, never for a viewer", async () => {
    const updatesOverview = { inspect: vi.fn(async () => ({ groups: [] })) };
    await get("/updates/overview", { updatesOverview });
    await get("/updates/overview?refresh=1", { updatesOverview, role: "operator" });
    await get("/updates/overview?refresh=1", { updatesOverview, role: "viewer" });
    expect(updatesOverview.inspect.mock.calls.map(([options]) => options)).toEqual([{ refresh: false, people: true, owner: true }, { refresh: true, people: true, owner: false }, { refresh: false, people: false, owner: false }]);
    expect(await get("/updates/overview", {})).toMatchObject({ status: 503, body: { code: "updates_unavailable" } });
  });
});

describe("GET /updates/window", () => {
  it("answers every role, and says in whose name it runs to the owner only", async () => {
    const updateNights = { status: vi.fn((_options) => ({ nights: [] })) };
    await get("/updates/window", { updateNights });
    await get("/updates/window", { updateNights, role: "operator" });
    await get("/updates/window", { updateNights, role: "viewer" });
    expect(updateNights.status.mock.calls.map(([options]) => [options.people, options.owner])).toEqual([[true, true], [true, false], [false, false]]);
    expect(await get("/updates/window", {})).toMatchObject({ status: 503, body: { code: "updates_unavailable" } });
  });
});
