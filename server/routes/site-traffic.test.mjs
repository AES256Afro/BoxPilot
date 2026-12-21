/**
 * The site traffic settings route: the owner's own addresses are single IP addresses, since
 * Cloudflare's filter matches whole addresses; a range or a word is refused, not quietly dropped.
 */
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSiteTrafficRouter } from "./site-traffic.mjs";

let server; let base;
const auth = {
  requireRole: (role) => (request, response, next) => (request.headers["x-test-role"] === role ? next() : response.status(403).json({ error: "forbidden" })),
  requireCsrf: (_request, _response, next) => next(),
};
const siteTraffic = { setSettings: vi.fn((patch) => ({ enabled: true, everyHours: 6, ownAddresses: [], ...patch })), status: vi.fn(), runNow: vi.fn() };
const put = (body, role = "owner") => fetch(`${base}/api/v1/site-traffic/settings`, { method: "PUT", headers: { "Content-Type": "application/json", "x-test-role": role }, body: JSON.stringify(body) });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => { request.boxpilotSession = { owner: { id: "owner-1", role: request.headers["x-test-role"] } }; next(); });
  app.use("/api/v1", createSiteTrafficRouter({ siteTraffic, auth }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());

describe("PUT /site-traffic/settings", () => {
  it("saves the owner's own addresses", async () => {
    const answer = await put({ ownAddresses: ["203.0.113.7", "2001:db8::1"] });
    expect(answer.status).toBe(200);
    expect(siteTraffic.setSettings).toHaveBeenLastCalledWith({ ownAddresses: ["203.0.113.7", "2001:db8::1"] }, "owner-1");
  });

  it("refuses a range, a word, too many addresses, and anyone but the owner", async () => {
    siteTraffic.setSettings.mockClear();
    expect((await put({ ownAddresses: ["203.0.113.0/24"] })).status).toBe(400);
    expect((await (await put({ ownAddresses: ["home"] })).json()).error).toMatch(/home is not one IP address/);
    expect((await put({ ownAddresses: "203.0.113.7" })).status).toBe(400);
    expect((await put({ ownAddresses: Array.from({ length: 11 }, (_, index) => `203.0.113.${index}`) })).status).toBe(400);
    expect((await put({ ownAddresses: ["203.0.113.7"] }, "operator")).status).toBe(403);
    expect(siteTraffic.setSettings).not.toHaveBeenCalled();
  });
});
