/**
 * Cloudflare's API, read only. Every path this audit reads is listed below; anything else is refused
 * before a request is made, and the client has no method but GET.
 */
import { createReadOnlyClient } from "../http.mjs";

const cloudflareOrigin = "https://api.cloudflare.com";
const cloudflareBasePath = "/client/v4";
export const cloudflareTokenPage = "https://dash.cloudflare.com/profile/api-tokens";

/**
 * The permissions a read-only audit token needs, as Cloudflare's "Create Custom Token" page names
 * them. Each is Read; none is Edit. A token without one of them still runs, and the checks that
 * need it come back "unavailable" with the permission named.
 */
export const cloudflareReadPermissions = Object.freeze([
  "Account · Account Settings · Read",
  "Account · Workers Scripts · Read",
  "Account · Cloudflare Tunnel · Read",
  "Account · Account API Tokens · Read",
  "Zone · Zone · Read",
  "Zone · Zone Settings · Read",
  "Zone · DNS · Read",
  "Zone · Zone WAF · Read",
  "Zone · Single Redirect · Read",
  "Zone · Bot Management · Read",
  "Zone · Workers Routes · Read",
  "User · API Tokens · Read",
  "Account · Cloudflare Pages · Read (only if a site is on Pages)",
]);

const id = "[0-9a-f]{32}";
const name = "[A-Za-z0-9_-]{1,64}";
export const cloudflareReadPaths = Object.freeze([
  /^\/user\/tokens\/verify$/,
  /^\/user\/tokens$/,
  /^\/accounts$/,
  new RegExp(`^/accounts/${id}/tokens/verify$`),
  new RegExp(`^/accounts/${id}/tokens$`),
  new RegExp(`^/accounts/${id}/workers/scripts$`),
  new RegExp(`^/accounts/${id}/workers/scripts/${name}/subdomain$`),
  new RegExp(`^/accounts/${id}/workers/scripts/${name}/deployments$`),
  new RegExp(`^/accounts/${id}/pages/projects$`),
  // Which repository Cloudflare builds a Worker from (ADR-025).
  new RegExp(`^/accounts/${id}/builds/workers/${id}$`),
  new RegExp(`^/accounts/${id}/workers/subdomain$`),
  new RegExp(`^/accounts/${id}/workers/domains$`),
  new RegExp(`^/accounts/${id}/cfd_tunnel$`),
  /^\/zones$/,
  new RegExp(`^/zones/${id}/settings/(ssl|min_tls_version|always_use_https|security_header|tls_1_3|automatic_https_rewrites)$`),
  new RegExp(`^/zones/${id}/dnssec$`),
  new RegExp(`^/zones/${id}/bot_management$`),
  new RegExp(`^/zones/${id}/dns_records$`),
  new RegExp(`^/zones/${id}/workers/routes$`),
  new RegExp(`^/zones/${id}/rulesets/phases/(http_request_firewall_custom|http_request_dynamic_redirect)/entrypoint$`),
]);

export const isCloudflareId = (value) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

/** Cloudflare's envelope: `{ success, result, errors, result_info }`. */
function interpret(response, data) {
  if (response.ok && data && data.success === true) return { ok: true, result: data.result, info: data.result_info ?? null };
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  const said = errors.map((error) => (typeof error?.message === "string" ? error.message : "")).filter(Boolean).join("; ");
  return { ok: false, message: `Cloudflare answered HTTP ${response.status}${said ? `: ${said.slice(0, 300)}` : ""}` };
}

/**
 * @param {{ token: string, fetcher?: typeof fetch, sleep?: (ms: number) => Promise<void>, maxPages?: number }} options
 */
export function createCloudflareReader({ token, fetcher, sleep, maxPages = 40 }) {
  const client = createReadOnlyClient({ origin: cloudflareOrigin, basePath: cloudflareBasePath, allow: cloudflareReadPaths, token, fetcher, sleep, name: "Cloudflare" });

  const get = (path, query = {}) => client.get(path, { query, interpret });

  /** Every page of a list. A failed page fails the list; one longer than `maxPages` is marked `truncated`. */
  async function list(path, query = {}, perPage = 50) {
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const answer = await get(path, { ...query, page, per_page: perPage });
      if (!answer.ok) return answer;
      if (!Array.isArray(answer.result)) return { ok: false, status: answer.status, denied: false, missing: false, message: "Cloudflare's answer was not a list" };
      all.push(...answer.result);
      const total = Number(answer.info?.total_pages);
      const more = Number.isFinite(total) ? page < total : answer.result.length >= perPage;
      if (!more || !answer.result.length) return { ok: true, status: answer.status, result: all };
    }
    return { ok: true, result: all, truncated: true };
  }

  /**
   * What this token is: its id, status and expiry. A user token answers at /user/tokens/verify; an
   * account-owned token only under its account.
   */
  async function verify() {
    const user = await get("/user/tokens/verify");
    if (user.ok) return { ok: true, kind: "user", id: user.result?.id ?? null, status: user.result?.status ?? null, expiresOn: user.result?.expires_on ?? null, notBefore: user.result?.not_before ?? null };
    const accounts = await list("/accounts");
    if (accounts.ok) {
      for (const account of accounts.result) {
        if (!isCloudflareId(account?.id)) continue;
        const answer = await get(`/accounts/${account.id}/tokens/verify`);
        if (answer.ok) return { ok: true, kind: "account", accountId: account.id, id: answer.result?.id ?? null, status: answer.result?.status ?? null, expiresOn: answer.result?.expires_on ?? null, notBefore: answer.result?.not_before ?? null };
      }
    }
    return { ok: false, status: user.status, denied: user.denied, message: user.denied ? "Cloudflare did not accept this token: it may have been deleted, expired or not copied whole" : user.message };
  }

  return { get, list, verify, requests: client.requests };
}
