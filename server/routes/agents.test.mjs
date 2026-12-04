/**
 * The Agents routes over HTTP (M37): the real runner talking to the web service the way
 * runner-main does - its key, loopback, long poll, tools, finish - while a page follows the run's
 * trace as server-sent events; and the owner's settings behind the password. Roles and casing for
 * every route are in route-matrix.test.mjs.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { createRunner, createRunnerApi } from "../agents/runner.mjs";
import { registry } from "../ops/index.mjs";
import { createAgentRunnerRouter } from "./agent-runner.mjs";
import { createAgentsRouter } from "./agents.mjs";

let h;
let server;
let base;
let token;

const auth = {
  requireCsrf: (_request, _response, next) => next(),
  requireRole: (role) => (request, response, next) => (request.boxpilotSession.owner.role === role ? next() : response.status(403).json({ error: "forbidden" })),
  checkPassword: async (_request, _owner, password) => ({ ok: password === "right", blocked: false }),
  // A window a password opened on this session, as security.mjs reads it: here, a header says so.
  checkPasswordOrElevation: async (request, _owner, password) => (password ? { ok: password === "right", blocked: false } : { ok: request.headers["x-test-elevated"] === "yes", blocked: false }),
  rejectThrottled: (response) => response.status(429).json({ error: "throttled" }),
};

beforeAll(async () => {
  h = await createAgentsHarness({ start: new Date() });
  const app = express();
  app.use(express.json());
  app.use("/api/v1", createAgentRunnerRouter({ agents: h.service }));
  app.use((request, _response, next) => {
    const role = request.headers["x-test-role"] ?? "owner";
    request.boxpilotSession = { owner: { id: h.accounts[role]?.id ?? h.accounts.owner.id, role } };
    next();
  });
  app.use("/api/v1", createAgentsRouter({ agents: h.service, state: h.state, auth }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server?.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await h.close();
});

const request = async (method, pathname, { role = "owner", body, headers = {} } = {}) => {
  const response = await fetch(`${base}${pathname}`, { method, headers: { "Content-Type": "application/json", "x-test-role": role, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
};

describe("turning Agents on", () => {
  it("is the owner's, with the password, and issues the runner's key", async () => {
    expect((await request("PUT", "/api/v1/settings/agents", { role: "operator", body: { enabled: true, password: "right" } })).status).toBe(403);
    expect((await request("PUT", "/api/v1/settings/agents", { body: { enabled: true, password: "wrong" } })).status).toBe(401);
    expect(await request("PUT", "/api/v1/settings/agents", { body: { runtime: { driver: "external", endpoint: "http://192.168.1.20:8080" }, password: "right" } })).toMatchObject({ status: 400, body: { code: "invalid_setting" } });
    const saved = await request("PUT", "/api/v1/settings/agents", { body: { enabled: true, quietHours: { start: "01:00", end: "05:00" }, runtime: { driver: "external", endpoint: h.fake.url }, password: "right" } });
    expect(saved).toMatchObject({ status: 200, body: { module: { enabled: true, quietHours: { start: "01:00", end: "05:00" } }, runtime: { driver: "external", endpoint: h.fake.url } } });
    // The key is written in the background once Agents are on: waited for, not given 50 ms, which a
    // loaded CI runner need not keep to.
    token = await vi.waitFor(async () => (await readFile(path.join(h.directory, "agents", "runner.token"), "utf8")).trim(), { timeout: 5_000, interval: 20 });
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(JSON.stringify(h.state.listAudit(20))).not.toContain("right");
  });
});

describe("a run, from the question to the answer, over HTTP", () => {
  it("is taken by the runner with its key, streamed to the page step by step, and answered", async () => {
    const created = await request("POST", "/api/v1/agents", { body: { template: "it-support" } });
    expect(created.status).toBe(201);
    const asked = await request("POST", `/api/v1/agents/${created.body.id}/ask`, { role: "viewer", body: { question: "What is this server called?" } });
    expect(asked).toMatchObject({ status: 202, body: { state: "queued" } });

    // The page follows the run...
    const events = [];
    // The route subscribes in the same turn it sends the headers, so once they are here the page
    // hears every step; a fixed 100 ms wait left that to how busy the machine was.
    const following = await fetch(`${base}/api/v1/agents/runs/${asked.body.id}/stream`, { headers: { "x-test-role": "viewer" } });
    expect(following.headers.get("content-type")).toContain("text/event-stream");
    const stream = following.text().then((text) => {
      for (const match of text.matchAll(/event: (\w+)\ndata: ([^\n]*)\n\n/g)) events.push([match[1], JSON.parse(match[2])]);
    });

    // ...while the runner, as runner-main starts it, takes the run over HTTP and carries it out.
    const api = createRunnerApi({ base, token, runnerId: h.runnerId });
    const runner = createRunner({ api, runtime: h.runtime, client: h.client });
    const response = await api.next({ waitMs: 0 });
    expect(response.claim.run.id).toBe(asked.body.id);
    await runner.execute(response.claim);
    await stream;

    expect(events[0][0]).toBe("snapshot");
    expect(events.filter(([event]) => event === "step").map(([, step]) => step.kind)).toEqual(expect.arrayContaining(["model", "tool"]));
    const [, final] = events.at(-1);
    expect(final).toMatchObject({ id: asked.body.id, state: "completed" });
    expect(final.answer).toContain("testbox");
    const run = await request("GET", `/api/v1/agents/runs/${asked.body.id}`, { role: "viewer" });
    expect(run.body.steps.length).toBeGreaterThan(2);
  });

  it("refuses the runner without its key, and a stale lease", async () => {
    const wrong = createRunnerApi({ base, token: "x".repeat(43), runnerId: h.runnerId });
    await expect(wrong.next({ waitMs: 0 })).rejects.toMatchObject({ status: 401 });
    const api = createRunnerApi({ base, token, runnerId: h.runnerId });
    await expect(api.tool("11111111-2222-4333-8444-555555555555", "not-a-lease", "server_facts", "{}")).rejects.toMatchObject({ status: 409 });
  });
});

describe("the module's switches, over HTTP", () => {
  it("pauses until tomorrow, resumes, and stops everything with the kill switch", async () => {
    expect((await request("POST", "/api/v1/agents/module/pause", { role: "operator", body: { until: "tomorrow" } })).body).toMatchObject({ paused: true });
    expect((await request("POST", "/api/v1/agents/module/resume", { role: "operator" })).body).toMatchObject({ paused: false });
    expect((await request("POST", "/api/v1/agents/module/kill", { role: "operator" })).body).toMatchObject({ module: { paused: true } });
    expect((await request("POST", "/api/v1/agents/module/resume", { role: "operator" })).status).toBe(403);
    expect((await request("POST", "/api/v1/agents/module/resume")).status).toBe(200);
  });
});

describe("the window a password opened, on the agents' settings (M111, audit QoL 6.1)", () => {
  const elevated = { "x-test-elevated": "yes" };
  it("stands in for the password, a password sent still decides, and turning Agents off needs neither", async () => {
    expect(await request("PUT", "/api/v1/settings/agents", { body: { notify: false } })).toMatchObject({ status: 401, body: { code: "reauthentication_required" } });
    expect(await request("PUT", "/api/v1/settings/agents", { body: { notify: false }, headers: elevated })).toMatchObject({ status: 200, body: { module: { notify: false } } });
    expect((await request("PUT", "/api/v1/settings/agents", { body: { notify: true, password: "wrong" }, headers: elevated })).status).toBe(401);
    expect((await request("PUT", "/api/v1/settings/agents", { body: { notify: true, password: "right" } })).status).toBe(200);
    // Who in Zulip asks as whom: the same rule. Past the check it is the service's to answer.
    expect((await request("PUT", "/api/v1/agents/zulip/people", { body: { people: [] } })).status).toBe(401);
    expect((await request("PUT", "/api/v1/agents/zulip/people", { body: { people: [] }, headers: elevated })).status).not.toBe(401);

    // Off, and nothing else: no password, no window. Off with anything else is a change like any other.
    expect((await request("PUT", "/api/v1/settings/agents", { body: { enabled: false, quietHours: { start: "00:00", end: "06:00" } } })).status).toBe(401);
    expect(await request("PUT", "/api/v1/settings/agents", { body: { enabled: false } })).toMatchObject({ status: 200, body: { module: { enabled: false } } });
    expect((await request("PUT", "/api/v1/settings/agents", { role: "operator", body: { enabled: false } })).status).toBe(403);
    // On again is not the safe direction.
    expect((await request("PUT", "/api/v1/settings/agents", { body: { enabled: true } })).status).toBe(401);
  });
});

describe("the operations the Builder offers by name (M111, audit QoL 2.1)", () => {
  it("are what a plan may propose: every registered operation that changes something and is not BoxPilot's own plumbing", async () => {
    const { status, body } = await request("GET", "/api/v1/agents/catalog", { role: "viewer" });
    expect(status).toBe(200);
    const offered = new Map(body.operations.map((operation) => [operation.id, operation]));
    const all = registry.list();
    const wanted = all.filter((operation) => !operation.internal && !operation.readOnly);
    expect(wanted.length).toBeGreaterThan(10);
    expect([...offered.keys()].sort()).toEqual(wanted.map((operation) => operation.id).sort());
    for (const operation of wanted) expect(offered.get(operation.id)).toEqual({ id: operation.id, title: operation.title, risk: operation.risk });
    // A read and an internal step are both registered, and neither is offered.
    expect(all.some((operation) => operation.readOnly && !offered.has(operation.id))).toBe(true);
    expect(all.some((operation) => operation.internal && !offered.has(operation.id))).toBe(true);
    // The apps are read from the app catalog when the Builder opens, not kept with this one.
    expect(body).not.toHaveProperty("apps");
  });
});

describe("the raise on a limit card, over HTTP (M67.2)", () => {
  it("raises the limit for whoever may edit the agent, and refuses a viewer", async () => {
    h.enable();
    const scout = h.service.createAgent(h.caller("owner"), { template: "environment-scout" });
    const card = h.store.createProposal({ agentId: scout.id, kind: "escalation", title: "Environment Scout needs you to look", reason: "It reached its limit.", flags: { raise: { field: "stepsPerRun", from: scout.spec.budget.stepsPerRun, to: 20 } }, forRole: "owner", expiresAt: new Date(h.now().getTime() + 86_400_000).toISOString() });
    expect((await request("POST", `/api/v1/agents/proposals/${card.id}/raise`, { role: "viewer" })).status).toBe(404);
    const { status, body } = await request("POST", `/api/v1/agents/proposals/${card.id}/raise`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ raised: true, field: "stepsPerRun", to: 20, card: { state: "dismissed" } });
    expect(h.store.getAgent(scout.id).spec.budget.stepsPerRun).toBe(20);
    expect((await request("POST", `/api/v1/agents/proposals/${card.id}/raise`)).status).toBe(409);
  });
});
