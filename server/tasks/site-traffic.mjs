/**
 * Site traffic's network half: a root task, because the helper has no network and the Cloudflare
 * API token is in the root-only credential store. It reads each domain's traffic from Cloudflare's
 * GraphQL Analytics API (what Cloudflare saw in front of the site, wherever the site runs) and the
 * domain's own DNS records, to say where the site is served from. It only reads, and the answer
 * holds no token.
 */
import { CloudflareError, analyticsPermission, createCloudflareApi } from "../cloudflare-api.mjs";
import { cloudflareApiCredential, createTunnelStateStore } from "../cloudflare-tunnel.mjs";
import { createCredentialStore } from "../credentials.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const dayMs = 86_400_000;
const isoDate = (at) => new Date(at).toISOString().slice(0, 10);
/** At most this many days back: Cloudflare refuses a daily window wider than a year. */
const longestBackfill = 364;
const concurrency = 3;

const daysQuery = `query Days($zone: String!, $since: Date!, $until: Date!, $mapsSince: Date!, $hoursSince: Time!, $hoursUntil: Time!) {
  viewer { zones(filter: { zoneTag: $zone }) {
    days: httpRequests1dGroups(limit: 400, filter: { date_geq: $since, date_leq: $until }, orderBy: [date_ASC]) {
      dimensions { date }
      sum { requests cachedRequests bytes cachedBytes pageViews threats }
      uniq { uniques }
    }
    maps: httpRequests1dGroups(limit: 40, filter: { date_geq: $mapsSince, date_leq: $until }) {
      sum {
        countryMap { clientCountryName requests bytes }
        responseStatusMap { edgeResponseStatus requests }
        browserMap { uaBrowserFamily pageViews }
      }
    }
    hours: httpRequests1hGroups(limit: 72, filter: { datetime_geq: $hoursSince, datetime_lt: $hoursUntil }, orderBy: [datetime_ASC]) {
      dimensions { datetime }
      sum { requests bytes cachedBytes pageViews }
      uniq { uniques }
    }
  } }
}`;

const pathsQuery = `query Paths($zone: String!, $since: Time!, $until: Time!) {
  viewer { zones(filter: { zoneTag: $zone }) {
    paths: httpRequestsAdaptiveGroups(limit: 10, filter: { datetime_geq: $since, datetime_lt: $until }, orderBy: [count_DESC]) {
      count
      dimensions { clientRequestPath }
      sum { edgeResponseBytes }
    }
  } }
}`;

// Cloudflare's daily figures cannot be filtered by address; this sampled dataset can, for the last day only.
const ownQuery = `query Own($zone: String!, $since: Time!, $until: Time!, $addresses: [String!]) {
  viewer { zones(filter: { zoneTag: $zone }) {
    own: httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: $since, datetime_lt: $until, clientIP_in: $addresses }) {
      count
      sum { edgeResponseBytes }
    }
  } }
}`;

/** Adds up one field of the daily maps over every day they cover, largest first. */
function sumMap(groups, field, keyField, valueFields, limit) {
  const totals = new Map();
  for (const group of groups) {
    for (const entry of Array.isArray(group?.sum?.[field]) ? group.sum[field] : []) {
      if (!isObject(entry)) continue;
      const key = String(entry[keyField] ?? "").trim() || "Unknown";
      const row = totals.get(key) ?? Object.fromEntries(valueFields.map((name) => [name, 0]));
      for (const name of valueFields) row[name] += number(entry[name]);
      totals.set(key, row);
    }
  }
  return [...totals.entries()].map(([key, values]) => ({ key, ...values })).sort((a, b) => b[valueFields[0]] - a[valueFields[0]]).slice(0, limit);
}

/** Pure, for tests: Cloudflare's answer for one zone, in the compact shape the web service keeps. */
export function zoneTrafficFrom(zone) {
  const days = (Array.isArray(zone?.days) ? zone.days : []).filter((group) => typeof group?.dimensions?.date === "string")
    .map((group) => [group.dimensions.date, number(group.sum?.requests), number(group.sum?.cachedRequests), number(group.sum?.bytes), number(group.sum?.cachedBytes), number(group.sum?.pageViews), number(group.uniq?.uniques), number(group.sum?.threats)]);
  const maps = Array.isArray(zone?.maps) ? zone.maps : [];
  const hours = (Array.isArray(zone?.hours) ? zone.hours : []).filter((group) => typeof group?.dimensions?.datetime === "string")
    .map((group) => [group.dimensions.datetime, number(group.sum?.requests), number(group.sum?.bytes), number(group.sum?.cachedBytes), number(group.sum?.pageViews), number(group.uniq?.uniques)]);
  return {
    days,
    hours,
    countries: sumMap(maps, "countryMap", "clientCountryName", ["requests", "bytes"], 12).map((row) => ({ country: row.key, requests: row.requests, bytes: row.bytes })),
    statuses: sumMap(maps, "responseStatusMap", "edgeResponseStatus", ["requests"], 12).map((row) => ({ status: row.key, requests: row.requests })),
    browsers: sumMap(maps, "browserMap", "uaBrowserFamily", ["pageViews"], 10).map((row) => ({ browser: row.key, pageViews: row.pageViews })),
  };
}

/**
 * Where a domain's site is served from, by its apex and www records. A Worker's custom domain and a
 * Worker route show as a placeholder address, so those are said as "on Cloudflare".
 * @param {Array<{ type: string, content: string }>} records
 * @param {string | null} ownTunnelId the tunnel this server's Cloudflare Tunnel app runs
 * @param {string | null} site the domain itself
 */
export function hostingOf(records, ownTunnelId = null, site = null) {
  // www pointing at the bare name says nothing about where that is served from.
  const itself = (record) => record.type === "CNAME" && site !== null && String(record.content ?? "").toLowerCase().replace(/\.$/, "") === site.toLowerCase();
  const web = (Array.isArray(records) ? records : []).filter((record) => ["A", "AAAA", "CNAME"].includes(record?.type) && !itself(record));
  if (!web.length) return { kind: "none", label: "No website at this name" };
  const cname = web.find((record) => record.type === "CNAME");
  const target = String(cname?.content ?? "").toLowerCase();
  if (target.endsWith(".cfargotunnel.com")) {
    const id = target.slice(0, -".cfargotunnel.com".length);
    return ownTunnelId && id === String(ownTunnelId).toLowerCase() ? { kind: "server", label: "This server, through its tunnel" } : { kind: "tunnel", label: "Another Cloudflare tunnel" };
  }
  if (target.endsWith(".pages.dev")) return { kind: "pages", label: `Cloudflare Pages (${target.slice(0, -".pages.dev".length)})` };
  if (target.endsWith(".github.io")) return { kind: "github", label: "GitHub Pages" };
  const placeholder = web.every((record) => record.type !== "CNAME" && (record.content === "100::" || /^192\.0\.2\.\d+$/.test(record.content)));
  if (placeholder) return { kind: "cloudflare", label: "On Cloudflare (a Worker or a rule)" };
  return { kind: "elsewhere", label: cname ? `Elsewhere (${target})` : "Elsewhere (an address)" };
}

async function inBatches(items, size, work) {
  const results = [];
  for (let index = 0; index < items.length; index += size) results.push(...await Promise.all(items.slice(index, index + size).map(work)));
  return results;
}

/**
 * Every active domain's traffic: daily figures from `backfillDays` ago to today, the last 30 days'
 * countries, answers and browsers, the last 48 hours by the hour, and the last day's busiest paths.
 * A domain that could not be read is kept with its error; a token that may not read analytics at
 * all ends the run with the permission it needs.
 * With the owner's own addresses, also how much of the last day came from them.
 * @param {{ backfillDays?: number, ownAddresses?: string[] }} [parameters]
 * @param {{ credentials?: any, state?: any, fetcher?: typeof fetch, now?: () => Date, log?: (line: string, stream?: string) => void }} [context]
 */
export async function siteTrafficCollect({ backfillDays = 35, ownAddresses = [] } = {}, { credentials = createCredentialStore(), state = createTunnelStateStore(), fetcher = fetch, now = () => new Date(), log = () => {} } = {}) {
  const startedAt = now().toISOString();
  const token = await credentials.read(cloudflareApiCredential);
  if (!token) return { startedAt, finishedAt: now().toISOString(), zones: [], error: "BoxPilot has no Cloudflare API token: connect Cloudflare first (Apps, Cloudflare Tunnel, Tunnel tab)", needsPermission: null };
  const api = createCloudflareApi({ token, fetcher });
  const days = Math.min(longestBackfill, Math.max(1, Math.round(number(backfillDays)) || 35));
  const today = now().getTime();
  const hourNow = Math.floor(today / 3_600_000) * 3_600_000;
  const ownTunnelId = await state.read().then((record) => record?.tunnelId ?? null, () => null);

  let zones;
  try {
    zones = await api.listZones();
  } catch (error) {
    return { startedAt, finishedAt: now().toISOString(), zones: [], error: String(error?.message ?? error).slice(0, 300), needsPermission: null };
  }
  log(`Reading traffic for ${zones.length} ${zones.length === 1 ? "domain" : "domains"}, ${days} days back`, "stdout");

  // The owner may grant analytics on some domains only: the rest are given up on when the first few
  // were all refused, not at the first one.
  let refused = null;
  let refusals = 0;
  let answered = 0;
  const read = await inBatches(zones, concurrency, async (zone) => {
    const base = { id: zone.id, name: zone.name };
    if (refused) return { ...base, error: refused };
    try {
      const data = await api.graphql(daysQuery, {
        zone: zone.id,
        since: isoDate(today - days * dayMs),
        until: isoDate(today),
        mapsSince: isoDate(today - 29 * dayMs),
        hoursSince: new Date(hourNow - 47 * 3_600_000).toISOString(),
        hoursUntil: new Date(hourNow + 3_600_000).toISOString(),
      }, { what: `reading ${zone.name}'s traffic` });
      answered += 1;
      const traffic = zoneTrafficFrom(data?.viewer?.zones?.[0] ?? {});
      // Paths come from a sampled dataset with its own limits: a refusal there costs only the paths.
      const paths = await api.graphql(pathsQuery, { zone: zone.id, since: new Date(today - dayMs).toISOString(), until: new Date(today).toISOString() }, { what: `reading ${zone.name}'s busiest pages` })
        .then((answer) => (Array.isArray(answer?.viewer?.zones?.[0]?.paths) ? answer.viewer.zones[0].paths : []).map((group) => ({ path: String(group?.dimensions?.clientRequestPath ?? "").slice(0, 300), requests: number(group?.count), bytes: number(group?.sum?.edgeResponseBytes) })).filter((row) => row.path), () => null);
      const own = Array.isArray(ownAddresses) && ownAddresses.length
        ? await api.graphql(ownQuery, { zone: zone.id, since: new Date(today - dayMs).toISOString(), until: new Date(today).toISOString(), addresses: ownAddresses }, { what: `reading ${zone.name}'s traffic from your own addresses` })
          .then((answer) => { const groups = Array.isArray(answer?.viewer?.zones?.[0]?.own) ? answer.viewer.zones[0].own : []; return { requests: groups.reduce((total, group) => total + number(group?.count), 0), bytes: groups.reduce((total, group) => total + number(group?.sum?.edgeResponseBytes), 0) }; }, () => null)
        : undefined;
      const records = (await Promise.all([zone.name, `www.${zone.name}`].map((name) => api.dnsRecords(zone.id, name).catch(() => null))));
      return { ...base, hosting: records.includes(null) ? null : hostingOf(records.flat(), ownTunnelId, zone.name), ...traffic, paths, ...(own === undefined ? {} : { own }) };
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 300);
      if (error instanceof CloudflareError && message.includes(analyticsPermission)) {
        refusals += 1;
        if (answered === 0 && refusals >= Math.min(concurrency, zones.length)) refused = message;
      }
      return { ...base, error: message };
    }
  });

  const answer = { startedAt, finishedAt: now().toISOString(), backfillDays: days, zones: read, error: refused, needsPermission: refused ? analyticsPermission : null };
  // A token must never leave this task, whatever Cloudflare echoed back.
  if (JSON.stringify(answer).includes(token)) throw new Error("Cloudflare's answer held the token, so it was not kept");
  return answer;
}
