/**
 * The few calls to Cloudflare's API (v4) that publishing an app needs (M42, ADR-011), and the rules
 * for changing a tunnel's routes without disturbing the ones BoxPilot did not make.
 *
 * Only the root tasks in server/tasks/cloudflare.mjs use this: they have the network the helper does
 * not, and they read the owner's API token from the credential store themselves. The token goes
 * into one header and nowhere else. Redirects are never followed while it rides along, and every
 * error is said in plain words, with the token scrubbed out of anything Cloudflare sent back.
 */
import { readBounded } from "../packages/harness/src/index.mjs";
import { sameName } from "./cloudflare-tunnel.mjs";

export const cloudflareApiBase = "https://api.cloudflare.com/client/v4";
/** What the last rule of a tunnel's routes answers when no name matched. */
export const catchAllService = "http_status:404";
/** What a token needs, said the way Cloudflare's token page lists them. */
export const tokenPermissions = Object.freeze(["Account · Cloudflare Tunnel · Edit", "Zone · DNS · Edit", "Zone · Zone · Read"]);
/** What Site traffic needs on top of those: publishing works without it. */
export const analyticsPermission = "Zone · Analytics · Read";

const rejected = "Cloudflare did not accept this token";

export class CloudflareError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = "CloudflareError";
    this.status = status;
    this.code = code;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const segment = (value) => encodeURIComponent(String(value ?? ""));

/**
 * A client for one token. `fetcher` is injectable so tests never touch the network. Each call is
 * bounded by `timeoutMs`; `what` names the step for the error ("listing your domains").
 *
 * @param {{ token?: string, fetcher?: typeof fetch, timeoutMs?: number, base?: string }} options
 */
export function createCloudflareApi({ token, fetcher = fetch, timeoutMs = 20_000, base = cloudflareApiBase } = {}) {
  if (typeof token !== "string" || !token) throw new Error("No Cloudflare API token is saved; connect Cloudflare first");
  const scrub = (message) => String(message ?? "").split(token).join("[token]").slice(0, 300);

  async function call(method, route, { query = null, body = null, what = "asking Cloudflare" } = {}) {
    const url = new URL(`${base}${route}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let raw = "";
    try {
      response = await fetcher(url.toString(), {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body !== null ? { "Content-Type": "application/json" } : {}) },
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
        // The token is in a header: a redirect is returned, never chased to another host.
        redirect: "manual",
        signal: controller.signal,
      });
      // Bounded (M50): an answer is kilobytes, and the whole of it was read before.
      raw = await readBounded(response, 4 * 1024 * 1024);
    } catch (error) {
      throw new CloudflareError(error?.name === "AbortError"
        ? `Cloudflare did not answer within ${Math.round(timeoutMs / 1000)} seconds while ${what}`
        : `Could not reach Cloudflare while ${what} (${scrub(error?.cause?.code ?? error?.message ?? "network error")})`);
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try { payload = JSON.parse(raw); } catch { payload = null; }
    const first = Array.isArray(payload?.errors) ? payload.errors.find(isObject) ?? null : null;
    // Which of the three this step uses, so the owner fixes one line of the token and not all of it.
    const needs = route === "/graphql" ? analyticsPermission : route.includes("/dns_records") ? tokenPermissions[1] : route.startsWith("/zones") ? tokenPermissions[2] : tokenPermissions[0];
    // 401: the token itself is refused, revoked or mistyped. The step's permission is still said, in
    // case Cloudflare answers a missing one this way.
    if (response.status === 401) {
      throw new CloudflareError(`${rejected} while ${what}: it was not recognised, so it may have been revoked or not pasted whole. Paste it again, or make a new one with the three permissions (${tokenPermissions.join("; ")}); this step uses ${needs}.`, { status: response.status, code: first?.code ?? null });
    }
    if (response.status === 403) {
      // Reading a tunnel's key is a GET that needs Edit all the same.
      const edits = route.includes("/cfd_tunnel") && (method !== "GET" || route.endsWith("/token"));
      const readOnly = edits ? " A token that may only read tunnels gets this far and no further: the permission must be Edit, not Read." : "";
      throw new CloudflareError(`${rejected} while ${what}. This step needs ${needs}.${readOnly} Check that it has the three permissions (${tokenPermissions.join("; ")}) and covers this account and domain.`, { status: response.status, code: first?.code ?? null });
    }
    if (response.status >= 300 && response.status < 400) throw new CloudflareError(`Cloudflare answered with a redirect while ${what}, which BoxPilot does not follow with your token`, { status: response.status });
    if (response.ok && !isObject(payload)) throw new CloudflareError(`Cloudflare sent an answer BoxPilot could not read while ${what}`, { status: response.status });
    if (!response.ok || payload.success === false) {
      const said = first?.message ? `: ${scrub(first.message)}${first.code ? ` (code ${first.code})` : ""}` : ` (HTTP ${response.status})`;
      throw new CloudflareError(`Cloudflare refused ${what}${said}`, { status: response.status, code: first?.code ?? null });
    }
    return payload;
  }

  /** Every active domain the token can read, with the account each belongs to. */
  async function listZones() {
    const zones = [];
    for (let page = 1; page <= 10; page += 1) {
      const payload = await call("GET", "/zones", { query: { per_page: 50, status: "active", page }, what: "listing your domains" });
      for (const zone of Array.isArray(payload.result) ? payload.result : []) {
        if (isObject(zone) && typeof zone.id === "string" && typeof zone.name === "string") {
          zones.push({ id: zone.id, name: zone.name.toLowerCase(), account: isObject(zone.account) && typeof zone.account.id === "string" ? { id: zone.account.id, name: typeof zone.account.name === "string" ? zone.account.name : zone.account.id } : null });
        }
      }
      const pages = Number(payload.result_info?.total_pages ?? 1);
      if (!Number.isFinite(pages) || page >= pages) break;
    }
    return zones;
  }

  const describeTunnel = (tunnel) => ({
    id: tunnel.id,
    name: tunnel.name,
    status: typeof tunnel.status === "string" ? tunnel.status : null,
    remoteConfig: tunnel.remote_config === true || tunnel.config_src === "cloudflare",
    // Only when Cloudflare says so: a reply that names neither is not taken for a file on a machine.
    localConfig: tunnel.remote_config !== true && tunnel.config_src !== "cloudflare" && (tunnel.remote_config === false || tunnel.config_src === "local"),
    deleted: Boolean(tunnel.deleted_at),
    connections: Array.isArray(tunnel.connections) ? tunnel.connections.filter(isObject) : [],
    ...(typeof tunnel.token === "string" ? { runKey: tunnel.token } : {}),
  });

  /** The tunnel with exactly this name, not deleted, or null. */
  async function findTunnel(accountId, name) {
    const payload = await call("GET", `/accounts/${segment(accountId)}/cfd_tunnel`, { query: { name, is_deleted: "false" }, what: "looking for the tunnel" });
    const found = (Array.isArray(payload.result) ? payload.result : []).find((tunnel) => isObject(tunnel) && tunnel.name === name && !tunnel.deleted_at && typeof tunnel.id === "string");
    return found ? describeTunnel(found) : null;
  }

  /** A new tunnel whose routes are kept at Cloudflare (so BoxPilot can change them through this API). */
  async function createTunnel(accountId, name) {
    const payload = await call("POST", `/accounts/${segment(accountId)}/cfd_tunnel`, { body: { name, config_src: "cloudflare" }, what: "making the tunnel" });
    if (!isObject(payload.result) || typeof payload.result.id !== "string") throw new CloudflareError("Cloudflare made no tunnel");
    return describeTunnel(payload.result);
  }

  /** The key a connector runs the tunnel with (cloudflared's TUNNEL_TOKEN). */
  async function tunnelRunKey(accountId, tunnelId) {
    const payload = await call("GET", `/accounts/${segment(accountId)}/cfd_tunnel/${segment(tunnelId)}/token`, { what: "reading the tunnel's key" });
    if (typeof payload.result !== "string" || payload.result.length < 20) throw new CloudflareError("Cloudflare gave no key for the tunnel");
    return payload.result;
  }

  async function tunnel(accountId, tunnelId) {
    const payload = await call("GET", `/accounts/${segment(accountId)}/cfd_tunnel/${segment(tunnelId)}`, { what: "reading the tunnel" });
    if (!isObject(payload.result)) throw new CloudflareError("Cloudflare did not describe the tunnel");
    return describeTunnel(payload.result);
  }

  /** The tunnel's configuration as Cloudflare keeps it, and its routes (empty when it has none). */
  async function configuration(accountId, tunnelId) {
    const payload = await call("GET", `/accounts/${segment(accountId)}/cfd_tunnel/${segment(tunnelId)}/configurations`, { what: "reading the tunnel's routes" });
    const config = isObject(payload.result?.config) ? payload.result.config : {};
    return { config, ingress: Array.isArray(config.ingress) ? config.ingress.filter(isObject) : [] };
  }

  async function setConfiguration(accountId, tunnelId, config) {
    await call("PUT", `/accounts/${segment(accountId)}/cfd_tunnel/${segment(tunnelId)}/configurations`, { body: { config }, what: "changing the tunnel's routes" });
  }

  async function dnsRecords(zoneId, name) {
    const payload = await call("GET", `/zones/${segment(zoneId)}/dns_records`, { query: { name }, what: `looking up ${name}` });
    return (Array.isArray(payload.result) ? payload.result : []).filter((record) => isObject(record) && typeof record.id === "string" && sameName(record.name, name))
      .map((record) => ({ id: record.id, type: String(record.type ?? ""), name: record.name, content: String(record.content ?? ""), proxied: record.proxied === true, comment: typeof record.comment === "string" ? record.comment : "" }));
  }

  async function createCname(zoneId, { name, target, comment }) {
    const payload = await call("POST", `/zones/${segment(zoneId)}/dns_records`, { body: { type: "CNAME", name, content: target, proxied: true, comment }, what: `adding ${name} to your domain` });
    if (!isObject(payload.result) || typeof payload.result.id !== "string") throw new CloudflareError(`Cloudflare did not add ${name}`);
    return { id: payload.result.id, type: "CNAME", name, content: target, proxied: true, comment };
  }

  async function deleteDnsRecord(zoneId, recordId) {
    await call("DELETE", `/zones/${segment(zoneId)}/dns_records/${segment(recordId)}`, { what: "removing the name from your domain" });
  }

  /**
   * One query to Cloudflare's GraphQL Analytics API (Site traffic). It answers 200 with `errors` for
   * a field the plan or the token may not read, so those are said here, with the permission named
   * when the words are about access.
   */
  async function graphql(query, variables, { what = "reading your traffic" } = {}) {
    const payload = await call("POST", "/graphql", { body: { query, variables }, what });
    const errors = Array.isArray(payload.errors) ? payload.errors.filter(isObject) : [];
    if (errors.length && !isObject(payload.data)) {
      const said = scrub(errors[0].message ?? "an error");
      const access = /not (?:authorized|allowed)|does not have access|permission|forbidden/i.test(said);
      throw new CloudflareError(access ? `${rejected} while ${what}: ${said}. This step needs ${analyticsPermission}.` : `Cloudflare refused ${what}: ${said}`, { status: 200, code: errors[0].extensions?.code ?? null });
    }
    return isObject(payload.data) ? payload.data : {};
  }

  return { listZones, findTunnel, createTunnel, tunnelRunKey, tunnel, configuration, setConfiguration, dnsRecords, createCname, deleteDnsRecord, graphql };
}

/** The last rule, which every tunnel's routes end with: no path, and no name or the name "*". */
const isCatchAll = (rule) => (!rule?.hostname || rule.hostname === "*") && !rule?.path;
/** One of BoxPilot's rules for this name: the whole name, no path. */
const isRuleFor = (rule, hostname) => sameName(rule?.hostname, hostname) && !rule?.path;
/** Whether a rule's name takes in this one: "*", or "*.example.com" for any name under example.com, as cloudflared matches them. */
const covers = (rule, hostname) => typeof rule?.hostname === "string" && (rule.hostname === "*" || (rule.hostname.startsWith("*.") && hostname.toLowerCase().endsWith(rule.hostname.slice(1).toLowerCase())));

function split(ingress) {
  const rules = (Array.isArray(ingress) ? ingress : []).filter(isObject);
  // The owner's own catch-all is kept (they may answer with something other than 404); one is added if there is none.
  const catchAll = [...rules].reverse().find(isCatchAll) ?? { service: catchAllService };
  return { rules: rules.filter((rule) => !isCatchAll(rule)), catchAll };
}

/**
 * The routes with this name sent to `service`. The first rule that matches a request answers it, so
 * the name's rule goes where it stood when it had one, otherwise last, and in either case before the
 * first rule whose wildcard takes the name in, or it would never be reached. Every other rule stays
 * as it is, in its order, and the catch-all is last, as Cloudflare requires.
 */
export function withRoute(ingress, { hostname, service, originRequest = {} }) {
  const { rules, catchAll } = split(ingress);
  const stood = rules.findIndex((rule) => isRuleFor(rule, hostname));
  const others = rules.filter((rule) => !isRuleFor(rule, hostname));
  const wildcard = others.findIndex((rule) => covers(rule, hostname));
  const at = Math.min(stood < 0 ? others.length : stood, wildcard < 0 ? others.length : wildcard);
  return [...others.slice(0, at), { hostname, service, originRequest }, ...others.slice(at), catchAll];
}

/** The routes without this name's rule; everything else as it was, the catch-all last. */
export function withoutRoute(ingress, hostname) {
  const { rules, catchAll } = split(ingress);
  return [...rules.filter((rule) => !isRuleFor(rule, hostname)), catchAll];
}

/** The names a tunnel's routes answer for. */
export const routeNames = (ingress) => (Array.isArray(ingress) ? ingress : []).filter((rule) => isObject(rule) && typeof rule.hostname === "string" && rule.hostname).map((rule) => rule.hostname.toLowerCase());
