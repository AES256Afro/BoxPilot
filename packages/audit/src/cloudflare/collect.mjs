/**
 * One read of the Cloudflare account: the token itself, every zone's settings, DNS, rules and bot
 * settings, the Workers and how each is reachable, the tunnels, and the API tokens. Each part is
 * `{ ok: true, value }` or `{ ok: false, message, denied }`, so a part that could not be read is
 * told apart from one that is empty.
 *
 * What is kept is what the checks and the page need: names, ids, settings, record contents and rule
 * expressions. Nothing here is a secret: Cloudflare never returns a token's value, and no Worker's
 * secrets or code are read.
 */
import { isCloudflareId } from "./client.mjs";

const zoneSettings = ["ssl", "min_tls_version", "always_use_https", "security_header", "tls_1_3", "automatic_https_rewrites"];
const rulePhases = { custom: "http_request_firewall_custom", redirect: "http_request_dynamic_redirect" };

const part = (answer, map = (value) => value) => (answer.ok ? { ok: true, value: map(answer.result), ...(answer.truncated ? { truncated: true } : {}) } : { ok: false, denied: Boolean(answer.denied), missing: Boolean(answer.missing), message: answer.message ?? "could not be read" });
const str = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : null);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Runs `work` over `items`, at most `limit` at a time, keeping the order. */
export async function mapLimited(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await work(items[index], index);
    }
  });
  await Promise.all(lanes);
  return out;
}

function tokenSummary(token) {
  const policies = (Array.isArray(token?.policies) ? token.policies : []).filter(isObject).map((policy) => ({
    effect: str(policy.effect, 10),
    permissions: (Array.isArray(policy.permission_groups) ? policy.permission_groups : []).map((group) => str(group?.name, 120)).filter(Boolean),
    resources: Object.keys(isObject(policy.resources) ? policy.resources : {}).slice(0, 50).map((key) => str(key, 200)),
  }));
  return {
    id: str(token?.id, 64),
    name: str(token?.name, 120),
    status: str(token?.status, 20),
    issuedOn: str(token?.issued_on, 40),
    modifiedOn: str(token?.modified_on, 40),
    lastUsedOn: str(token?.last_used_on, 40),
    expiresOn: str(token?.expires_on, 40),
    notBefore: str(token?.not_before, 40),
    ipLimited: Boolean((token?.condition?.request_ip?.in ?? []).length),
    policies,
  };
}

function dnsSummary(record) {
  return {
    id: str(record?.id, 64),
    type: str(record?.type, 10),
    name: str(record?.name, 253)?.toLowerCase() ?? null,
    content: str(record?.content, 600),
    proxied: record?.proxied === true,
    ttl: Number.isInteger(record?.ttl) ? record.ttl : null,
    comment: str(record?.comment, 200),
  };
}

function ruleSummary(rule) {
  return {
    id: str(rule?.id, 64),
    description: str(rule?.description, 200),
    action: str(rule?.action, 40),
    enabled: rule?.enabled !== false,
    expression: str(rule?.expression, 800),
    skips: rule?.action === "skip" && isObject(rule?.action_parameters) ? {
      ruleset: str(rule.action_parameters.ruleset, 20),
      phases: (Array.isArray(rule.action_parameters.phases) ? rule.action_parameters.phases : []).map((value) => str(value, 60)).filter(Boolean),
      products: (Array.isArray(rule.action_parameters.products) ? rule.action_parameters.products : []).map((value) => str(value, 40)).filter(Boolean),
    } : null,
    redirect: rule?.action === "redirect" && isObject(rule?.action_parameters?.from_value) ? {
      status: Number.isInteger(rule.action_parameters.from_value.status_code) ? rule.action_parameters.from_value.status_code : null,
      target: str(rule.action_parameters.from_value.target_url?.value ?? rule.action_parameters.from_value.target_url?.expression, 400),
      keepQuery: rule.action_parameters.from_value.preserve_query_string === true,
    } : null,
  };
}

async function readZone(reader, zone) {
  const settings = {};
  for (const name of zoneSettings) {
    // One request each: the batch settings endpoint is deprecated.
    settings[name] = part(await reader.get(`/zones/${zone.id}/settings/${name}`), (result) => result?.value ?? null);
  }
  const [dnssec, bots, dns, routes, custom, redirect] = await Promise.all([
    reader.get(`/zones/${zone.id}/dnssec`),
    reader.get(`/zones/${zone.id}/bot_management`),
    reader.list(`/zones/${zone.id}/dns_records`, {}, 100),
    reader.list(`/zones/${zone.id}/workers/routes`),
    reader.get(`/zones/${zone.id}/rulesets/phases/${rulePhases.custom}/entrypoint`),
    reader.get(`/zones/${zone.id}/rulesets/phases/${rulePhases.redirect}/entrypoint`),
  ]);
  // A phase with no rules yet answers 404: that is an empty list, not an unread one.
  const rulesOf = (answer) => (answer.missing ? { ok: true, value: [] } : part(answer, (result) => (Array.isArray(result?.rules) ? result.rules : []).filter(isObject).map(ruleSummary)));
  return {
    id: zone.id,
    name: str(zone.name, 253)?.toLowerCase() ?? zone.id,
    status: str(zone.status, 20),
    paused: zone.paused === true,
    plan: str(zone.plan?.legacy_id ?? zone.plan?.name, 40),
    accountId: isCloudflareId(zone.account?.id) ? zone.account.id : null,
    accountName: str(zone.account?.name, 120),
    nameServers: (Array.isArray(zone.name_servers) ? zone.name_servers : []).slice(0, 4).map((value) => str(value, 253)),
    settings,
    dnssec: part(dnssec, (result) => ({ status: str(result?.status, 20) })),
    bots: part(bots, (result) => (isObject(result) ? {
      fightMode: typeof result.fight_mode === "boolean" ? result.fight_mode : null,
      enableJs: typeof result.enable_js === "boolean" ? result.enable_js : null,
      aiBotsProtection: str(result.ai_bots_protection, 30),
      aiTraining: str(result.ai_training, 30),
      aiUser: str(result.ai_user, 30),
      crawlerProtection: str(result.crawler_protection, 30),
      robotsManaged: typeof result.bot_preference_sync_enabled === "boolean" ? result.bot_preference_sync_enabled : typeof result.is_robots_txt_managed === "boolean" ? result.is_robots_txt_managed : null,
    } : null)),
    dns: part(dns, (result) => result.filter(isObject).map(dnsSummary)),
    workerRoutes: part(routes, (result) => result.filter(isObject).map((route) => ({ id: str(route.id, 64), pattern: str(route.pattern, 300), script: str(route.script, 64) }))),
    rules: { custom: rulesOf(custom), redirect: rulesOf(redirect) },
  };
}

async function readAccount(reader, account) {
  const [scripts, domains, subdomain, tunnels, tokens] = await Promise.all([
    reader.list(`/accounts/${account.id}/workers/scripts`, {}, 100),
    reader.list(`/accounts/${account.id}/workers/domains`, {}, 100),
    reader.get(`/accounts/${account.id}/workers/subdomain`),
    reader.list(`/accounts/${account.id}/cfd_tunnel`, { is_deleted: "false" }, 50),
    reader.list(`/accounts/${account.id}/tokens`),
  ]);
  let workers = part(scripts, (result) => result.filter(isObject).map((script) => ({
    name: str(script.id, 64),
    createdOn: str(script.created_on, 40),
    modifiedOn: str(script.modified_on, 40),
    usageModel: str(script.usage_model, 20),
    compatibilityDate: str(script.compatibility_date, 20),
    workersDev: null,
  })));
  if (workers.ok && "value" in workers) {
    workers.value = await mapLimited(workers.value, 4, async (script) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(script.name ?? "")) return script;
      const answer = await reader.get(`/accounts/${account.id}/workers/scripts/${script.name}/subdomain`);
      return { ...script, workersDev: answer.ok ? answer.result?.enabled === true : null };
    });
  }
  return {
    id: account.id,
    name: str(account.name, 120),
    workers,
    customDomains: part(domains, (result) => result.filter(isObject).map((domain) => ({ id: str(domain.id, 64), hostname: str(domain.hostname, 253)?.toLowerCase() ?? null, service: str(domain.service, 64), zoneName: str(domain.zone_name, 253), environment: str(domain.environment, 40) }))),
    workersSubdomain: subdomain.ok ? str(subdomain.result?.subdomain, 63) : null,
    tunnels: part(tunnels, (result) => result.filter(isObject).map((tunnel) => ({
      id: str(tunnel.id, 64),
      name: str(tunnel.name, 120),
      status: str(tunnel.status, 20),
      createdAt: str(tunnel.created_at, 40),
      connections: Array.isArray(tunnel.connections) ? tunnel.connections.length : 0,
      remoteConfig: tunnel.remote_config === true || tunnel.config_src === "cloudflare",
    }))),
    tokens: part(tokens, (result) => result.filter(isObject).map(tokenSummary)),
  };
}

/**
 * @param {ReturnType<typeof import("./client.mjs").createCloudflareReader>} reader
 * @param {{ now?: () => Date, zoneLimit?: number, concurrency?: number }} [options]
 */
export async function collectCloudflare(reader, { now = () => new Date(), zoneLimit = 200, concurrency = 4 } = {}) {
  const startedAt = now().toISOString();
  const token = await reader.verify();
  if (!token.ok) return { ok: false, startedAt, finishedAt: now().toISOString(), message: token.message, token: null, accounts: [], zones: [], userTokens: null, requests: reader.requests.slice() };
  const [accounts, zones, userTokens] = await Promise.all([
    reader.list("/accounts"),
    reader.list("/zones", {}, 50),
    token.kind === "user" ? reader.list("/user/tokens") : Promise.resolve({ ok: false, message: "an account token cannot list user tokens" }),
  ]);
  const accountList = accounts.ok ? accounts.result.filter((account) => isCloudflareId(account?.id)) : [];
  const zoneList = zones.ok ? zones.result.filter((zone) => isCloudflareId(zone?.id)).slice(0, zoneLimit) : [];
  const [accountReads, zoneReads] = await Promise.all([
    mapLimited(accountList, 2, (account) => readAccount(reader, account)),
    mapLimited(zoneList, concurrency, (zone) => readZone(reader, zone)),
  ]);
  return {
    ok: true,
    startedAt,
    finishedAt: now().toISOString(),
    token: { kind: token.kind, id: token.id, status: token.status, expiresOn: token.expiresOn, notBefore: token.notBefore, accountId: token.accountId ?? null },
    accountsRead: part(accounts, () => accountList.length),
    zonesRead: part(zones, () => zoneList.length),
    accounts: accountReads,
    zones: zoneReads,
    userTokens: part(userTokens, (result) => result.filter(isObject).map(tokenSummary)),
    requests: reader.requests.slice(),
  };
}
