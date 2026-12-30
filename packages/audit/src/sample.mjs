/**
 * A made-up Cloudflare account and GitHub user, served by a fetch stand-in. The tests run the real
 * readers and rules against it, and the public demo shows a run made from it. Nothing here is the
 * owner's: example domains, a sample organisation, invented ids.
 */

const accountId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const tokenId = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const zoneIds = { shop: "11111111111111111111111111111111", blog: "22222222222222222222222222222222", status: "33333333333333333333333333333333", parked: "44444444444444444444444444444444" };

const ok = (result, info = null) => ({ success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
const fail = (status, message) => ({ status, body: { success: false, errors: [{ code: status, message }], messages: [], result: null } });

/** The made-up account, as `sampleCloudflare({ now })` builds it; dates are relative to `now`. */
export function sampleCloudflare({ now = new Date(), selfCanWrite = false, denyBots = [] } = {}) {
  const days = (count) => new Date(now.getTime() + count * 86_400_000).toISOString();
  const zones = [
    { id: zoneIds.shop, name: "shop.example", status: "active", paused: false, plan: { legacy_id: "free" }, account: { id: accountId, name: "Example Household" }, name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] },
    { id: zoneIds.blog, name: "blog.example", status: "active", paused: false, plan: { legacy_id: "free" }, account: { id: accountId, name: "Example Household" }, name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] },
    { id: zoneIds.status, name: "status.example", status: "active", paused: false, plan: { legacy_id: "free" }, account: { id: accountId, name: "Example Household" }, name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] },
    { id: zoneIds.parked, name: "parked.example", status: "active", paused: false, plan: { legacy_id: "free" }, account: { id: accountId, name: "Example Household" }, name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] },
  ];
  const strict = { ssl: "strict", min_tls_version: "1.2", always_use_https: "on", security_header: { strict_transport_security: { enabled: true, max_age: 31_536_000, include_subdomains: true, nosniff: true } }, tls_1_3: "on", automatic_https_rewrites: "on" };
  const settings = {
    [zoneIds.shop]: strict,
    [zoneIds.blog]: { ...strict, ssl: "flexible", always_use_https: "off", security_header: { strict_transport_security: { enabled: false, max_age: 0 } } },
    [zoneIds.status]: { ...strict, min_tls_version: "1.0" },
    [zoneIds.parked]: strict,
  };
  const goodBots = { fight_mode: true, enable_js: true, ai_training: "disallow", ai_user: "only_on_ad_pages", crawler_protection: "enabled", bot_preference_sync_enabled: true };
  const bots = {
    [zoneIds.shop]: goodBots,
    [zoneIds.blog]: { ...goodBots, ai_training: "allow", crawler_protection: "disabled", bot_preference_sync_enabled: false },
    [zoneIds.status]: { ...goodBots, fight_mode: false },
    [zoneIds.parked]: goodBots,
  };
  const dnssec = { [zoneIds.shop]: "active", [zoneIds.blog]: "disabled", [zoneIds.status]: "pending", [zoneIds.parked]: "active" };
  const rec = (id, type, name, content, proxied = false) => ({ id, type, name, content, proxied, ttl: 1, comment: null });
  const dns = {
    [zoneIds.shop]: [
      rec("r1", "A", "shop.example", "203.0.113.10", true),
      rec("r2", "A", "origin.shop.example", "203.0.113.10", false),
      rec("r3", "MX", "shop.example", "route1.mx.cloudflare.net"),
      rec("r4", "TXT", "shop.example", "\"v=spf1 include:_spf.mx.cloudflare.net ~all\""),
      rec("r5", "TXT", "_dmarc.shop.example", "\"v=DMARC1; p=reject\""),
    ],
    [zoneIds.blog]: [
      rec("r6", "CNAME", "blog.example", "blog-example.pages.dev", true),
      rec("r7", "A", "nas.blog.example", "192.168.1.20", false),
      rec("r8", "TXT", "_dmarc.blog.example", "\"v=DMARC1; p=none\""),
    ],
    [zoneIds.status]: [
      rec("r9", "AAAA", "status.example", "100::", true),
      rec("r10", "TXT", "status.example", "\"v=spf1 -all\""),
      rec("r11", "TXT", "_dmarc.status.example", "\"v=DMARC1; p=reject\""),
    ],
    [zoneIds.parked]: [],
  };
  const custom = {
    [zoneIds.status]: [{ id: "c1", description: "Skip security for status.example", action: "skip", enabled: true, expression: "(http.host eq \"status.example\")", action_parameters: { phases: ["http_request_sbfm"], products: ["bic", "securityLevel"] } }],
    [zoneIds.shop]: [{ id: "c2", description: "Challenge filtered search", action: "managed_challenge", enabled: true, expression: "(http.request.uri.path eq \"/search\" and not cf.client.bot)" }],
  };
  const redirect = {
    [zoneIds.parked]: [{ id: "d1", description: "Send parked.example to shop.example", action: "redirect", enabled: true, expression: "true", action_parameters: { from_value: { status_code: 301, target_url: { value: "https://shop.example/" }, preserve_query_string: false } } }],
  };
  const routes = { [zoneIds.blog]: [{ id: "w1", pattern: "blog.example/api/*", script: "blog-api" }] };
  const workers = [
    { id: "shop-front", tag: "11111111111111111111111111111111", created_on: days(-300), modified_on: days(-10), usage_model: "standard" },
    { id: "blog-api", tag: "22222222222222222222222222222222", created_on: days(-400), modified_on: days(-200), usage_model: "standard" },
    { id: "old-experiment", tag: "33333333333333333333333333333333", created_on: days(-700), modified_on: days(-650), usage_model: "bundled" },
  ];
  const workersDev = { "shop-front": true, "blog-api": false, "old-experiment": false };
  const domains = [
    { id: "cd1", hostname: "shop.example", service: "shop-front", zone_name: "shop.example", environment: "production" },
    { id: "cd2", hostname: "old.shop.example", service: "retired-site", zone_name: "shop.example", environment: "production" },
  ];
  const tunnels = [
    { id: "t-1", name: "home-server", status: "healthy", created_at: days(-120), connections: [{}, {}, {}, {}], remote_config: true },
    { id: "t-2", name: "old-laptop", status: "inactive", created_at: days(-380), connections: [], remote_config: false },
  ];
  const readOnlyPolicy = { effect: "allow", permission_groups: [{ name: "Zone Read" }, { name: "Zone Settings Read" }, { name: "DNS Read" }, { name: "Workers Scripts Read" }, { name: "API Tokens Read" }], resources: { [`com.cloudflare.api.account.${accountId}`]: "*" } };
  const userTokens = [
    { id: tokenId, name: "BoxPilot audit (read only)", status: "active", issued_on: days(-30), last_used_on: days(0), expires_on: days(9), policies: [selfCanWrite ? { ...readOnlyPolicy, permission_groups: [...readOnlyPolicy.permission_groups, { name: "DNS Write" }] } : readOnlyPolicy] },
    { id: "t0000000000000000000000000000001", name: "Deploy from laptop", status: "active", issued_on: days(-500), last_used_on: days(-240), expires_on: null, policies: [{ effect: "allow", permission_groups: [{ name: "Workers Scripts Edit" }, { name: "DNS Edit" }], resources: {} }] },
    { id: "t0000000000000000000000000000002", name: "CI release", status: "active", issued_on: days(-200), last_used_on: days(-1), expires_on: days(160), policies: [{ effect: "allow", permission_groups: [{ name: "Workers Scripts Edit" }], resources: {} }] },
    { id: "t0000000000000000000000000000003", name: "Old backup", status: "expired", issued_on: days(-800), last_used_on: days(-420), expires_on: days(-400), policies: [] },
  ];
  return { accountId, tokenId, zones, settings, bots, dnssec, dns, custom, redirect, routes, workers, workersDev, domains, tunnels, userTokens, denyBots };
}

/** A made-up GitHub user with three repositories. */
export function sampleGithub({ now = new Date(), classicScopes = null } = {}) {
  const days = (count) => new Date(now.getTime() + count * 86_400_000).toISOString();
  const repos = [
    { full_name: "example-org/web-shop", private: false, archived: false, fork: false, default_branch: "main", pushed_at: days(-1), html_url: "https://github.com/example-org/web-shop" },
    { full_name: "example-org/home-scripts", private: true, archived: false, fork: false, default_branch: "main", pushed_at: days(-20), html_url: "https://github.com/example-org/home-scripts" },
    { full_name: "example-org/old-site", private: false, archived: true, fork: false, default_branch: "master", pushed_at: days(-900), html_url: "https://github.com/example-org/old-site" },
  ];
  const details = {
    "example-org/web-shop": { security_and_analysis: { secret_scanning: { status: "enabled" }, secret_scanning_push_protection: { status: "enabled" }, dependabot_security_updates: { status: "enabled" } } },
    "example-org/home-scripts": { security_and_analysis: { secret_scanning: { status: "disabled" }, secret_scanning_push_protection: { status: "disabled" }, dependabot_security_updates: { status: "disabled" } } },
  };
  const dependabotOn = { "example-org/web-shop": true, "example-org/home-scripts": false };
  const dependabot = {
    "example-org/web-shop": [
      { number: 14, html_url: "https://github.com/example-org/web-shop/security/dependabot/14", created_at: days(-3), dependency: { package: { name: "express", ecosystem: "npm" }, manifest_path: "package-lock.json", scope: "runtime" }, security_advisory: { ghsa_id: "GHSA-0000-1111-2222", summary: "Open redirect in res.location", severity: "medium", identifiers: [{ type: "GHSA", value: "GHSA-0000-1111-2222" }, { type: "CVE", value: "CVE-2099-0001" }] }, security_vulnerability: { package: { name: "express", ecosystem: "npm" }, severity: "medium", vulnerable_version_range: "< 4.21.2", first_patched_version: { identifier: "4.21.2" } } },
      { number: 15, html_url: "https://github.com/example-org/web-shop/security/dependabot/15", created_at: days(-1), dependency: { package: { name: "image-resize", ecosystem: "npm" }, manifest_path: "package-lock.json", scope: "runtime" }, security_advisory: { ghsa_id: "GHSA-3333-4444-5555", summary: "Heap overflow when reading crafted images", severity: "critical", identifiers: [{ type: "CVE", value: "CVE-2099-0002" }] }, security_vulnerability: { package: { name: "image-resize", ecosystem: "npm" }, severity: "critical", vulnerable_version_range: "< 2.0.4", first_patched_version: { identifier: "2.0.4" } } },
    ],
    "example-org/home-scripts": [],
  };
  const secrets = {
    "example-org/web-shop": [
      { number: 3, secret_type: "stripe_api_key", secret_type_display_name: "Stripe API Key", validity: "active", publicly_leaked: false, push_protection_bypassed: true, created_at: days(-5), html_url: "https://github.com/example-org/web-shop/security/secret-scanning/3" },
      { number: 4, secret_type: "slack_incoming_webhook_url", secret_type_display_name: "Slack Incoming Webhook URL", validity: "unknown", publicly_leaked: false, push_protection_bypassed: false, created_at: days(-40), html_url: "https://github.com/example-org/web-shop/security/secret-scanning/4" },
    ],
    "example-org/home-scripts": [],
  };
  // Where each alert was found and who made that commit: never the value.
  const secretLocations = {
    "example-org/web-shop/3": [{ type: "commit", details: { path: "src/payments/config.js", start_line: 12, commit_sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" } }],
    "example-org/web-shop/4": [{ type: "commit", details: { path: "test/fixtures/notify.json", start_line: 3, commit_sha: "0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6" } }],
  };
  const commits = { a1b2c3d4e5f60718293a4b5c6d7e8f9012345678: "example-org", "0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6": "example-org" };
  return { login: "example-org", classicScopes, expiresOn: `${days(200).slice(0, 10)} 00:00:00 UTC`, repos, details, dependabotOn, dependabot, secrets, secretLocations, commits };
}

const json = (status, body, headers = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/**
 * A fetch that answers as Cloudflare and GitHub would for the made-up worlds above. Anything that is
 * not a GET, or not a known path, is an error, so a test learns at once if a reader asks for more.
 */
export function sampleFetch({ cloudflare = sampleCloudflare(), github = sampleGithub(), log = [] } = {}) {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    log.push({ method, url: url.toString(), headers: { ...(init.headers ?? {}) }, redirect: init.redirect ?? null, body: init.body ?? null });
    if (method !== "GET") return json(405, { message: "the sample world only answers GET" });
    if (url.origin === "https://api.cloudflare.com") return cloudflareAnswer(cloudflare, url);
    if (url.origin === "https://api.github.com") return githubAnswer(github, url);
    return json(404, { message: "unknown host" });
  };
}

function cloudflareAnswer(world, url) {
  const path = url.pathname.replace(/^\/client\/v4/, "");
  const page = Number(url.searchParams.get("page") ?? 1);
  const list = (items) => json(200, ok(page > 1 ? [] : items, { page, per_page: 50, total_pages: 1, count: items.length }));
  const zone = /^\/zones\/([0-9a-f]{32})(\/.*)?$/.exec(path);
  if (path === "/user/tokens/verify") return json(200, ok({ id: world.tokenId, status: "active", expires_on: world.userTokens[0].expires_on }));
  if (path === "/user/tokens") return list(world.userTokens);
  if (path === "/accounts") return list([{ id: world.accountId, name: "Example Household" }]);
  if (path === `/accounts/${world.accountId}/tokens`) { const answer = fail(403, "Authentication error"); return json(answer.status, answer.body); }
  if (path === `/accounts/${world.accountId}/workers/scripts`) return list(world.workers);
  if (path === `/accounts/${world.accountId}/workers/domains`) return list(world.domains);
  if (path === `/accounts/${world.accountId}/workers/subdomain`) return json(200, ok({ subdomain: "example-household" }));
  if (path === `/accounts/${world.accountId}/cfd_tunnel`) return list(world.tunnels);
  const sub = new RegExp(`^/accounts/${world.accountId}/workers/scripts/([^/]+)/subdomain$`).exec(path);
  if (sub) return json(200, ok({ enabled: world.workersDev[sub[1]] === true, previews_enabled: false }));
  if (path === "/zones") return list(world.zones);
  if (zone) {
    const [, id, rest = ""] = zone;
    const setting = /^\/settings\/(\w+)$/.exec(rest);
    if (setting) return json(200, ok({ id: setting[1], value: world.settings[id]?.[setting[1]] ?? null }));
    if (rest === "/dnssec") return json(200, ok({ status: world.dnssec[id] }));
    if (rest === "/bot_management") {
      if (world.denyBots.includes(id)) { const answer = fail(403, "Authentication error"); return json(answer.status, answer.body); }
      return json(200, ok(world.bots[id]));
    }
    if (rest === "/dns_records") return list(world.dns[id] ?? []);
    if (rest === "/workers/routes") return list(world.routes[id] ?? []);
    const phase = /^\/rulesets\/phases\/(\w+)\/entrypoint$/.exec(rest);
    if (phase) {
      const rules = (phase[1] === "http_request_firewall_custom" ? world.custom : world.redirect)[id];
      if (!rules) { const answer = fail(404, "could not find entrypoint ruleset"); return json(answer.status, answer.body); }
      return json(200, ok({ id: `rs-${id.slice(0, 4)}`, phase: phase[1], rules }));
    }
  }
  const answer = fail(404, "No route for that URI");
  return json(answer.status, answer.body);
}

function githubAnswer(world, url) {
  const path = url.pathname;
  const page = Number(url.searchParams.get("page") ?? 1);
  const headers = { "github-authentication-token-expiration": world.expiresOn, ...(world.classicScopes ? { "x-oauth-scopes": world.classicScopes.join(", ") } : {}) };
  const list = (items) => json(200, page > 1 ? [] : items, headers);
  if (path === "/user") return json(200, { login: world.login, id: 1 }, headers);
  if (path === "/user/repos") return list(world.repos);
  const repo = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
  if (repo) {
    const [, name, rest = ""] = repo;
    if (!world.details[name]) return json(404, { message: "Not Found" }, headers);
    if (rest === "") return json(200, { full_name: name, ...world.details[name] }, headers);
    if (rest === "/vulnerability-alerts") return world.dependabotOn[name] ? json(204, null, headers) : json(404, { message: "Vulnerability alerts are disabled." }, headers);
    if (rest === "/dependabot/alerts") return list(world.dependabot[name] ?? []);
    if (rest === "/secret-scanning/alerts") return list((world.secrets[name] ?? []).map((alert) => (url.searchParams.get("hide_secret") === "true" ? alert : { ...alert, secret: "sk_live_THIS_WOULD_BE_THE_VALUE" })));
    const located = /^\/secret-scanning\/alerts\/(\d+)\/locations$/.exec(rest);
    if (located) return json(200, world.secretLocations?.[`${name}/${located[1]}`] ?? [], headers);
    const commit = /^\/commits\/([0-9a-f]+)$/.exec(rest);
    if (commit) return world.commits?.[commit[1]] ? json(200, { sha: commit[1], author: { login: world.commits[commit[1]] } }, headers) : json(404, { message: "No commit found" }, headers);
    if (rest === "/code-scanning/alerts") return json(404, { message: "no analysis found" }, headers);
  }
  return json(404, { message: "Not Found" }, headers);
}
