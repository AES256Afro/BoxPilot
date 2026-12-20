/**
 * Site traffic in the demo: the real service and the real root task, over a made-up Cloudflare that
 * answers the task's reads with a year of traffic for four placeholder domains. Nothing is fetched.
 *
 * - shop.example runs on this server through its tunnel, grows over the year, and had twice its
 *   usual visitors yesterday;
 * - blog.example is a Worker with a steady few visitors; docs.example is on Pages;
 * - mail.example has no website, so the page hides it until asked.
 */
import { createSiteTrafficService } from "../server/site-traffic.mjs";
import { siteTrafficCollect } from "../server/tasks/site-traffic.mjs";

const token = "demo-cloudflare-token-0000000000";
const tunnelId = "00000000-demo-tunnel-0000-000000000000";
const dayMs = 86_400_000;

const sites = [
  { id: "zone-shop", name: "shop.example", records: [{ type: "CNAME", content: `${tunnelId}.cfargotunnel.com` }], visitors: (age) => Math.round(30 + (364 - age) * 0.4 + (age % 7 === 2 ? 25 : 0)), spike: 2.4, countries: [["US", 55], ["GB", 12], ["DE", 9], ["CA", 7], ["BR", 5], ["IN", 4]], paths: [["/", 410], ["/products", 260], ["/cart", 90], ["/.env", 31], ["/robots.txt", 18]] },
  { id: "zone-blog", name: "blog.example", records: [{ type: "AAAA", content: "100::" }], visitors: (age) => 6 + (age % 5), spike: 1, countries: [["US", 40], ["DE", 20], ["FR", 10], ["XX", 5]], paths: [["/", 60], ["/posts/hello", 22], ["/feed.xml", 15], ["/.git/config", 9]] },
  { id: "zone-docs", name: "docs.example", records: [{ type: "CNAME", content: "example-docs.pages.dev" }], visitors: (age) => (age > 120 ? 0 : 14 + (age % 3)), spike: 1, countries: [["US", 30], ["JP", 12], ["NL", 6]], paths: [["/", 48], ["/getting-started", 30]] },
  { id: "zone-mail", name: "mail.example", records: [{ type: "MX", content: "mx.example" }], visitors: () => 0, spike: 1, countries: [], paths: [] },
];

const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** A Cloudflare that answers the task's GETs and GraphQL queries from `sites`, as of `now`. */
function sampleCloudflare(now) {
  const today = Date.parse(now.toISOString().slice(0, 10));
  const visitorsOn = (site, date) => {
    const age = Math.round((today - Date.parse(date)) / dayMs);
    const base = site.visitors(age);
    return age === 1 ? Math.round(base * site.spike) : age === 0 ? Math.round(base * (now.getUTCHours() / 24)) : base;
  };
  const day = (site, date) => {
    const people = visitorsOn(site, date);
    const requests = people * 14;
    return { dimensions: { date }, sum: { requests, cachedRequests: Math.round(requests * 0.35), bytes: requests * 48_000, cachedBytes: requests * 21_000, pageViews: people * 3, threats: Math.round(people / 9) }, uniq: { uniques: people } };
  };
  return async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/zones")) return reply({ success: true, result: sites.map((site) => ({ id: site.id, name: site.name, account: { id: "demo-account", name: "Demo" } })), result_info: { total_pages: 1 } });
    if (pathname.endsWith("/dns_records")) {
      const site = sites.find((entry) => pathname.includes(entry.id));
      return reply({ success: true, result: searchParams.get("name") === site?.name ? site.records.map((record, index) => ({ id: `r${index}`, name: site.name, proxied: true, ...record })) : [] });
    }
    const { query, variables } = JSON.parse(String(init.body ?? "{}"));
    const site = sites.find((entry) => entry.id === variables?.zone);
    if (!site) return reply({ data: { viewer: { zones: [] } } });
    if (query.includes("Paths")) return reply({ data: { viewer: { zones: [{ paths: site.paths.map(([path, count]) => ({ count, dimensions: { clientRequestPath: path }, sum: { edgeResponseBytes: count * 31_000 } })) }] } } });
    const dates = [];
    for (let at = Date.parse(variables.since); at <= Date.parse(variables.until); at += dayMs) dates.push(new Date(at).toISOString().slice(0, 10));
    const recent = dates.filter((date) => date >= variables.mapsSince);
    const requests30 = recent.reduce((total, date) => total + visitorsOn(site, date) * 14, 0);
    const shares = site.countries.reduce((total, [, weight]) => total + weight, 0) || 1;
    const hours = [];
    for (let at = Date.parse(variables.hoursSince); at < Math.min(Date.parse(variables.hoursUntil), now.getTime()); at += 3_600_000) {
      const hour = new Date(at).getUTCHours();
      const people = Math.round((site.visitors(0) / 24) * (0.4 + Math.sin(((hour - 8) / 24) * Math.PI * 2) * 0.5 + 0.6));
      hours.push({ dimensions: { datetime: new Date(at).toISOString().replace(".000", "") }, sum: { requests: people * 14, bytes: people * 14 * 48_000, cachedBytes: people * 14 * 21_000, pageViews: people * 3 }, uniq: { uniques: people } });
    }
    return reply({ data: { viewer: { zones: [{
      days: dates.map((date) => day(site, date)).filter((group) => group.sum.requests > 0),
      maps: requests30 ? [{ sum: {
        countryMap: site.countries.map(([code, weight]) => ({ clientCountryName: code, requests: Math.round((requests30 * weight) / shares), bytes: Math.round((requests30 * weight * 48_000) / shares) })),
        responseStatusMap: [{ edgeResponseStatus: 200, requests: Math.round(requests30 * 0.82) }, { edgeResponseStatus: 304, requests: Math.round(requests30 * 0.09) }, { edgeResponseStatus: 404, requests: Math.round(requests30 * 0.07) }, { edgeResponseStatus: 403, requests: Math.round(requests30 * 0.02) }],
        browserMap: [{ uaBrowserFamily: "Chrome", pageViews: Math.round(requests30 * 0.12) }, { uaBrowserFamily: "MobileSafari", pageViews: Math.round(requests30 * 0.06) }, { uaBrowserFamily: "Firefox", pageViews: Math.round(requests30 * 0.02) }],
      } }] : [],
      hours,
    }] } } });
  };
}

/** What GET /api/v1/site-traffic answers in the demo: one read, made just now. */
export async function demoTrafficStatus({ now = new Date() } = {}) {
  const values = new Map();
  const store = { getSetting: (key, fallback) => (values.has(key) ? structuredClone(values.get(key)) : fallback), setSetting: (key, value) => { values.set(key, structuredClone(value)); } };
  const context = { credentials: { read: async (name) => (name === "cloudflare-api-token" ? token : null) }, state: { read: async () => ({ tunnelId }) }, fetcher: sampleCloudflare(now), now: () => now };
  const service = createSiteTrafficService({ store, now: () => now, helper: { request: (_operation, parameters) => siteTrafficCollect(parameters, context) } });
  await service.run("schedule");
  return service.status();
}

export const demoTrafficRefusal = "The demo reads no real Cloudflare account, so its traffic cannot be read again or rescheduled.";
