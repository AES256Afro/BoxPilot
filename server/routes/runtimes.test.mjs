import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { helperError } from "../helper-errors.mjs";
import { createHostRouter } from "./host.mjs";

const servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.close(resolve); }))); });

const get = (pathname, services) => call("GET", pathname, services);
async function call(method, pathname, { role = "owner", body = undefined, ...services }) {
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => { /** @type {any} */ (request).boxpilotSession = { owner: { id: "o1", role } }; next(); });
  const pass = (_request, _response, next) => next();
  const auth = { requireCsrf: pass, requireRole: () => pass };
  app.use(createHostRouter(/** @type {any} */ ({ auth, helper: {}, ...services })));
  const server = await new Promise((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  servers.push(server);
  const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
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

describe("/updates/run", () => {
  const services = (more = {}) => ({ updateNights: { status: vi.fn(() => ({ run: null })), run: vi.fn(async () => null), stopRun: vi.fn() }, repositoryRun: { status: vi.fn(() => null), begin: vi.fn(async () => null), stop: vi.fn(async () => {}) }, ...more });
  const update = { repository: "example-org/web-shop", number: 41 };

  it("starts what was chosen on the server and in the repositories, in the owner's name", async () => {
    const made = services();
    expect(await call("POST", "/updates/run", { ...made, body: { rows: ["app:wiki"], updates: [update], setup: [] } })).toMatchObject({ status: 202, body: { started: true, problems: [] } });
    expect(made.updateNights.run).toHaveBeenCalledWith(["app:wiki"], "o1");
    expect(made.repositoryRun.begin).toHaveBeenCalledWith({ updates: [update], setup: [], sites: [], by: "o1" });
    expect(await call("POST", "/updates/run/stop", { ...made })).toMatchObject({ status: 200 });
    expect(made.updateNights.stopRun).toHaveBeenCalled();
    expect(made.repositoryRun.stop).toHaveBeenCalled();
  });

  it("starts one half when the other cannot, and says why", async () => {
    const made = services();
    made.repositoryRun.begin.mockResolvedValue(/** @type {any} */ ("BoxPilot has no GitHub token"));
    expect(await call("POST", "/updates/run", { ...made, body: { rows: ["app:wiki"], updates: [update] } })).toMatchObject({ status: 202, body: { started: true, problems: ["BoxPilot has no GitHub token"] } });
    expect(await call("POST", "/updates/run", { ...made, body: { updates: [update] } })).toMatchObject({ status: 409, body: { started: false, error: "BoxPilot has no GitHub token", code: "run_refused" } });
  });

  it("takes names and numbers only", async () => {
    const made = services();
    for (const body of [{}, { rows: "app:wiki" }, { rows: [1] }, { rows: [""] }, { updates: [{ repository: "a/b" }] }, { updates: [null] }, { updates: [{ ...update, unchecked: "yes" }] }, { setup: [{}] }, { rows: Array.from({ length: 201 }, (_, index) => `app:${index}`) }]) {
      expect(await call("POST", "/updates/run", { ...made, body }), JSON.stringify(body).slice(0, 80)).toMatchObject({ status: 400, body: { code: "invalid_run" } });
    }
    expect(made.updateNights.run).not.toHaveBeenCalled();
    expect(await call("POST", "/updates/run", { body: { rows: ["app:wiki"] } })).toMatchObject({ status: 503 });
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
