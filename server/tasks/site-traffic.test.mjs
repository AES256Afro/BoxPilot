import { describe, expect, it } from "vitest";
import { hostingOf, siteTrafficCollect, zoneTrafficFrom } from "./site-traffic.mjs";

const token = "cf-traffic-token-0123456789abcdefghij";
const now = new Date("2026-12-20T12:30:00Z");
const zones = [{ id: "zone-a", name: "example.com", account: { id: "acct", name: "Owner" } }, { id: "zone-b", name: "example.org", account: { id: "acct", name: "Owner" } }];

const day = (date, requests, uniques) => ({ dimensions: { date }, sum: { requests, cachedRequests: Math.floor(requests / 2), bytes: requests * 1000, cachedBytes: requests * 400, pageViews: Math.floor(requests / 3), threats: 1 }, uniq: { uniques } });
const zoneAnswer = {
  days: [day("2026-12-18", 90, 30), day("2026-12-19", 120, 40), day("2026-12-20", 30, 12)],
  maps: [
    { sum: { countryMap: [{ clientCountryName: "US", requests: 50, bytes: 5000 }, { clientCountryName: "DE", requests: 20, bytes: 900 }], responseStatusMap: [{ edgeResponseStatus: 200, requests: 60 }, { edgeResponseStatus: 404, requests: 10 }], browserMap: [{ uaBrowserFamily: "Chrome", pageViews: 9 }] } },
    { sum: { countryMap: [{ clientCountryName: "DE", requests: 40, bytes: 4000 }], responseStatusMap: [{ edgeResponseStatus: 200, requests: 40 }], browserMap: [{ uaBrowserFamily: "", pageViews: 2 }] } },
  ],
  hours: [{ dimensions: { datetime: "2026-12-20T11:00:00Z" }, sum: { requests: 10, bytes: 9000, cachedBytes: 3000, pageViews: 4 }, uniq: { uniques: 3 } }],
};

/** A Cloudflare that knows two zones, their traffic and their DNS, and that checks the token rides only in its header. */
function cloudflare({ analytics = true, seen = [] } = {}) {
  return async (url, init) => {
    seen.push({ url, body: init.body ?? null });
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(url).not.toContain(token);
    const { pathname, searchParams } = new URL(url);
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (pathname.endsWith("/zones")) return reply(200, { success: true, result: zones, result_info: { total_pages: 1 } });
    if (pathname.endsWith("/dns_records")) {
      const name = searchParams.get("name");
      if (name === "example.com") return reply(200, { success: true, result: [{ id: "r1", type: "CNAME", name, content: "tunnel-1.cfargotunnel.com", proxied: true }] });
      return reply(200, { success: true, result: [] });
    }
    if (pathname.endsWith("/graphql")) {
      if (!analytics) return reply(200, { data: null, errors: [{ message: "not authorized for that account" }] });
      const { query } = JSON.parse(init.body);
      if (query.includes("Own")) {
        const { variables } = JSON.parse(init.body);
        if (variables.zone === "zone-b") return reply(200, { data: null, errors: [{ message: "too many requests" }] });
        return reply(200, { data: { viewer: { zones: [{ own: [{ count: 12, sum: { edgeResponseBytes: 3400 } }] }] } } });
      }
      if (query.includes("Paths")) return reply(200, { data: { viewer: { zones: [{ paths: [{ count: 7, dimensions: { clientRequestPath: "/" }, sum: { edgeResponseBytes: 700 } }] }] } } });
      return reply(200, { data: { viewer: { zones: [zoneAnswer] } } });
    }
    return reply(404, { success: false, errors: [{ message: "no such path" }] });
  };
}

const credentialsWith = (value) => ({ read: async (name) => (name === "cloudflare-api-token" ? value : null) });
const state = { read: async () => ({ tunnelId: "tunnel-1" }) };

describe("a zone's traffic from Cloudflare's answer", () => {
  it("keeps one compact row a day and adds the maps up over every day", () => {
    const traffic = zoneTrafficFrom(zoneAnswer);
    expect(traffic.days[1]).toEqual(["2026-12-19", 120, 60, 120000, 48000, 40, 40, 1]);
    expect(traffic.countries).toEqual([{ country: "DE", requests: 60, bytes: 4900 }, { country: "US", requests: 50, bytes: 5000 }]);
    expect(traffic.statuses[0]).toEqual({ status: "200", requests: 100 });
    expect(traffic.browsers).toContainEqual({ browser: "Unknown", pageViews: 2 });
    expect(traffic.hours).toEqual([["2026-12-20T11:00:00Z", 10, 9000, 3000, 4, 3]]);
  });

  it("is empty, not broken, for an answer with nothing in it", () => {
    expect(zoneTrafficFrom(null)).toEqual({ days: [], hours: [], countries: [], statuses: [], browsers: [] });
  });
});

describe("where a site is served from", () => {
  it("tells this server's tunnel from another one, Pages, GitHub Pages and a Worker", () => {
    expect(hostingOf([{ type: "CNAME", content: "Tunnel-1.cfargotunnel.com" }], "tunnel-1").kind).toBe("server");
    expect(hostingOf([{ type: "CNAME", content: "tunnel-2.cfargotunnel.com" }], "tunnel-1").kind).toBe("tunnel");
    expect(hostingOf([{ type: "CNAME", content: "my-site.pages.dev" }])).toEqual({ kind: "pages", label: "Cloudflare Pages (my-site)" });
    expect(hostingOf([{ type: "CNAME", content: "someone.github.io" }]).kind).toBe("github");
    expect(hostingOf([{ type: "AAAA", content: "100::" }, { type: "A", content: "192.0.2.1" }]).kind).toBe("cloudflare");
    expect(hostingOf([{ type: "A", content: "203.0.113.9" }])).toEqual({ kind: "elsewhere", label: "Elsewhere (an address)" });
    expect(hostingOf([{ type: "MX", content: "mail.example.com" }]).kind).toBe("none");
    // www pointing at the bare name says nothing about where that is served from.
    expect(hostingOf([{ type: "A", content: "203.0.113.9" }, { type: "CNAME", content: "Example.com" }], null, "example.com")).toEqual({ kind: "elsewhere", label: "Elsewhere (an address)" });
  });
});

describe("the traffic read", () => {
  it("reads every domain's traffic, pages and hosting, with the token only in its header", async () => {
    const seen = [];
    const answer = await siteTrafficCollect({ backfillDays: 3 }, { credentials: credentialsWith(token), state, fetcher: cloudflare({ seen }), now: () => now });
    expect(answer.error).toBeNull();
    expect(answer.zones.map((zone) => zone.name)).toEqual(["example.com", "example.org"]);
    expect(answer.zones[0]).toMatchObject({ hosting: { kind: "server" }, paths: [{ path: "/", requests: 7, bytes: 700 }] });
    expect(answer.zones[1].hosting.kind).toBe("none");
    const variables = JSON.parse(seen.find((call) => call.body?.includes("Days")).body).variables;
    expect(variables).toMatchObject({ since: "2026-12-17", until: "2026-12-20", mapsSince: "2026-11-21", hoursUntil: "2026-12-20T13:00:00.000Z" });
    expect(JSON.stringify(answer)).not.toContain(token);
  });

  it("reads the owner's own share of the last day only when asked, and loses only that when it is refused", async () => {
    const seen = [];
    const asked = await siteTrafficCollect({ backfillDays: 3, ownAddresses: ["203.0.113.7"] }, { credentials: credentialsWith(token), state, fetcher: cloudflare({ seen }), now: () => now });
    expect(asked.zones.map((zone) => [zone.name, zone.own, zone.error ?? null])).toEqual([["example.com", { requests: 12, bytes: 3400 }, null], ["example.org", null, null]]);
    const variables = JSON.parse(seen.find((call) => call.body?.includes("Own")).body).variables;
    expect(variables).toMatchObject({ addresses: ["203.0.113.7"], since: "2026-12-19T12:30:00.000Z", until: "2026-12-20T12:30:00.000Z" });
    const plain = [];
    const notAsked = await siteTrafficCollect({ backfillDays: 3 }, { credentials: credentialsWith(token), state, fetcher: cloudflare({ seen: plain }), now: () => now });
    expect(notAsked.zones[0]).not.toHaveProperty("own");
    expect(plain.some((call) => call.body?.includes("Own"))).toBe(false);
  });

  it("stops when the first domains are all refused and names the permission the token lacks", async () => {
    const answer = await siteTrafficCollect({}, { credentials: credentialsWith(token), state, fetcher: cloudflare({ analytics: false }), now: () => now });
    expect(answer.needsPermission).toBe("Zone · Analytics · Read");
    expect(answer.error).toMatch(/Zone · Analytics · Read/);
    expect(answer.zones.every((zone) => zone.error)).toBe(true);
  });

  it("says what to do when Cloudflare is not connected", async () => {
    const answer = await siteTrafficCollect({}, { credentials: credentialsWith(null), state, fetcher: cloudflare(), now: () => now });
    expect(answer.zones).toEqual([]);
    expect(answer.error).toMatch(/connect Cloudflare first/);
  });
});
