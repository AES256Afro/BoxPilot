/**
 * The Cloudflare checks: plain code over one collected snapshot. Every result names the zone,
 * Worker, tunnel or token it is about, and every failure carries the fix and a link to the
 * dashboard page where it is made. Nothing here calls Cloudflare.
 *
 * The baseline is the owner's own template (SSL Full strict, TLS 1.2, HTTPS always, HSTS, DNSSEC,
 * AI training blocked, SPF -all, DMARC reject) and the gaps found by hand on 2026-12-20: a skip rule
 * that turned off the AI-crawler block, a Worker still answering on workers.dev after its site moved,
 * and tunnels left behind.
 */
import { result } from "../findings.mjs";
import { cloudflareTokenPage } from "./client.mjs";

const source = "cloudflare";
const dash = "https://dash.cloudflare.com";
const day = 86_400_000;

const zoneLink = (zone, page) => (zone.accountId ? `${dash}/${zone.accountId}/${zone.name}/${page}` : dash);
const accountLink = (accountId, page) => (accountId ? `${dash}/${accountId}/${page}` : dash);

const isPrivateAddress = (value) => {
  if (typeof value !== "string") return false;
  if (/^(10\.|127\.|192\.168\.|169\.254\.)/.test(value)) return true;
  const m = /^172\.(\d+)\./.exec(value);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  const c = /^100\.(\d+)\./.exec(value);
  if (c && Number(c[1]) >= 64 && Number(c[1]) <= 127) return true;
  return /^(fc|fd|fe80:)/i.test(value) || value === "::1";
};

/** Cloudflare's placeholder addresses for a proxied name with no origin (100:: and 192.0.2.x). */
const isPlaceholder = (value) => value === "100::" || /^192\.0\.2\./.test(value ?? "");

function daysUntil(iso, now) {
  const at = Date.parse(iso ?? "");
  return Number.isFinite(at) ? Math.floor((at - now.getTime()) / day) : null;
}

/** Every permission that only reads is named "... Read"; "Cache Purge" or "Revoke" says neither Edit nor Write. */
export const writePermission = (name) => !/\bread$/i.test(String(name ?? "").trim());

/** One check over one zone setting part, `unknown` or `unavailable` when it was not read. */
function settingResult(zone, part, { check, title, problem = "", judge, fix, page, permission }) {
  const subject = { kind: "zone", name: zone.name, id: zone.id };
  if (!part?.ok) {
    return result({ source, check, subject, status: part?.denied ? "unavailable" : "unknown", title, detail: part?.denied ? `The audit token cannot read this; it needs ${permission}.` : `Not read: ${part?.message ?? "no answer"}.` });
  }
  const verdict = judge(part.value);
  if (verdict === null) return result({ source, check, subject, status: "unknown", title, detail: "Cloudflare's answer did not say." });
  if (verdict === true) return result({ source, check, subject, status: "pass", title });
  return result({ source, check, subject, status: "fail", severity: verdict.severity, title, problem: verdict.problem ?? problem, detail: verdict.detail, fix: { ...fix, link: zoneLink(zone, page) }, evidence: { value: part.value } });
}

function zoneChecks(zone) {
  const out = [];
  const subject = { kind: "zone", name: zone.name, id: zone.id };
  if (zone.paused) {
    out.push(result({ source, check: "zone-paused", subject, status: "fail", severity: "medium", title: "Cloudflare is paused for this domain", detail: "Visitors reach the origin directly: no proxy, no WAF, no bot or AI-crawler settings.", fix: { summary: "Resume Cloudflare on this domain.", steps: ["Overview, bottom right: Advanced actions, Resume Cloudflare."], link: zoneLink(zone, "") } }));
  }
  if (zone.status && zone.status !== "active") {
    out.push(result({ source, check: "zone-status", subject, status: "fail", severity: "low", title: `The domain is ${zone.status}, not active`, detail: "A zone that is not active does not serve traffic through Cloudflare.", fix: { summary: "Finish moving the name servers to Cloudflare, or remove the zone.", link: zoneLink(zone, "") } }));
  }
  const s = zone.settings ?? {};
  const permission = "Zone · Zone Settings · Read";
  out.push(settingResult(zone, s.ssl, {
    check: "ssl-mode", title: "SSL/TLS mode is Full (strict)", page: "ssl-tls", permission,
    judge: (value) => (value === "strict" ? true : value === "off" ? { severity: "critical", problem: "SSL is off", detail: "SSL is off: visitors connect over plain HTTP." } : value === "flexible" ? { severity: "high", problem: "SSL/TLS mode is Flexible", detail: "Flexible: Cloudflare talks to the origin over plain HTTP." } : value === "full" ? { severity: "medium", problem: "SSL/TLS mode is Full, not Full (strict)", detail: "Full: the origin's certificate is not checked." } : value ? { severity: "medium", problem: `SSL/TLS mode is ${value}`, detail: `Mode is ${value}.` } : null),
    fix: { summary: "Set the encryption mode to Full (strict).", steps: ["SSL/TLS, Overview: Configure, Full (strict).", "The origin needs a valid certificate first (a Cloudflare Origin CA certificate is enough)."] },
  }));
  out.push(settingResult(zone, s.min_tls_version, {
    check: "min-tls", title: "Minimum TLS version is 1.2 or higher", problem: "Minimum TLS version is below 1.2", page: "ssl-tls/edge-certificates", permission,
    judge: (value) => (typeof value !== "string" ? null : Number(value) >= 1.2 ? true : { severity: "medium", detail: `Minimum TLS version is ${value}.` }),
    fix: { summary: "Set Minimum TLS Version to TLS 1.2.", steps: ["SSL/TLS, Edge Certificates: Minimum TLS Version, TLS 1.2."] },
  }));
  out.push(settingResult(zone, s.always_use_https, {
    check: "always-https", title: "Always Use HTTPS is on", problem: "Always Use HTTPS is off", page: "ssl-tls/edge-certificates", permission,
    judge: (value) => (value === "on" ? true : value === "off" ? { severity: "medium", detail: "Plain HTTP requests are served instead of redirected." } : null),
    fix: { summary: "Turn on Always Use HTTPS.", steps: ["SSL/TLS, Edge Certificates: Always Use HTTPS, on."] },
  }));
  out.push(settingResult(zone, s.security_header, {
    check: "hsts", title: "HSTS is on", page: "ssl-tls/edge-certificates", permission,
    judge: (value) => {
      const hsts = value?.strict_transport_security;
      if (!hsts || typeof hsts.enabled !== "boolean") return null;
      if (!hsts.enabled) return { severity: "medium", problem: "HSTS is off", detail: "Browsers are not told to use HTTPS only." };
      if (Number(hsts.max_age) < 15_552_000) return { severity: "low", problem: "HSTS max-age is under six months", detail: `max-age is ${hsts.max_age} s, under six months.` };
      return true;
    },
    fix: { summary: "Enable HSTS with a max-age of 12 months, include subdomains, nosniff.", steps: ["SSL/TLS, Edge Certificates: HTTP Strict Transport Security (HSTS), Enable HSTS."] },
  }));
  out.push(settingResult(zone, s.tls_1_3, {
    check: "tls-1-3", title: "TLS 1.3 is on", problem: "TLS 1.3 is off", page: "ssl-tls/edge-certificates", permission,
    judge: (value) => (value === "on" || value === "zrt" ? true : value === "off" ? { severity: "low", detail: "TLS 1.3 is off." } : null),
    fix: { summary: "Turn on TLS 1.3.", steps: ["SSL/TLS, Edge Certificates: TLS 1.3, on."] },
  }));
  out.push(settingResult(zone, s.automatic_https_rewrites, {
    check: "https-rewrites", title: "Automatic HTTPS Rewrites is on", problem: "Automatic HTTPS Rewrites is off", page: "ssl-tls/edge-certificates", permission,
    judge: (value) => (value === "on" ? true : value === "off" ? { severity: "low", detail: "Mixed-content links are not rewritten." } : null),
    fix: { summary: "Turn on Automatic HTTPS Rewrites.", steps: ["SSL/TLS, Edge Certificates: Automatic HTTPS Rewrites, on."] },
  }));
  out.push(settingResult(zone, zone.dnssec, {
    check: "dnssec", title: "DNSSEC is active", page: "dns/settings", permission: "Zone · DNS · Read",
    judge: (value) => (value?.status === "active" ? true : value?.status === "pending" ? { severity: "low", problem: "DNSSEC is pending", detail: "DNSSEC is pending: the registrar has not published the DS record yet." } : value?.status ? { severity: "medium", problem: `DNSSEC is ${value.status}`, detail: `DNSSEC is ${value.status}.` } : null),
    fix: { summary: "Enable DNSSEC and make sure the DS record reaches the registrar.", steps: ["DNS, Settings: DNSSEC, Enable.", "With Cloudflare Registrar the DS record is added for you; elsewhere, copy it to the registrar."] },
  }));
  out.push(...botChecks(zone));
  out.push(...dnsChecks(zone));
  out.push(...ruleChecks(zone));
  return out.filter(Boolean);
}

function botChecks(zone) {
  const subject = { kind: "zone", name: zone.name, id: zone.id };
  const link = zoneLink(zone, "security/bots");
  if (!zone.bots?.ok) {
    const status = zone.bots?.denied ? "unavailable" : "unknown";
    return [result({ source, check: "ai-training", subject, status, title: "AI training crawlers are blocked", detail: zone.bots?.denied ? "The audit token needs Zone · Bot Management · Read." : `Not read: ${zone.bots?.message ?? "no answer"}.` })];
  }
  const bots = zone.bots.value ?? {};
  const out = [];
  const trainingBlocked = bots.aiTraining === "disallow" || bots.aiTraining === "block" || bots.aiBotsProtection === "block";
  const trainingKnown = bots.aiTraining !== null || bots.aiBotsProtection !== null;
  out.push(result({
    source, check: "ai-training", subject, status: !trainingKnown ? "unknown" : trainingBlocked ? "pass" : "fail", severity: "medium",
    title: "AI training crawlers are blocked",
    problem: "AI training crawlers are allowed",
    detail: "Crawlers that collect pages for AI training (GPTBot, ClaudeBot, CCBot and others) are allowed on this domain.",
    fix: { summary: "Block crawlers that collect pages for AI training.", steps: ["Security, Settings, Bot traffic: AI Crawler and Agent access policies.", "Training: Disallow. Agents acting for a person: only on ad pages. Save."], link },
  }));
  out.push(result({
    source, check: "ai-labyrinth", subject, status: bots.crawlerProtection === null ? "unknown" : bots.crawlerProtection === "enabled" ? "pass" : "fail", severity: "low",
    title: "AI Labyrinth (crawler protection) is on",
    problem: "AI Labyrinth is off",
    detail: "Crawlers that ignore robots.txt are not sent into generated decoy pages.",
    fix: { summary: "Turn on AI Labyrinth.", steps: ["Security, Settings, Bot traffic: AI Labyrinth, on."], link },
  }));
  out.push(result({
    source, check: "bot-fight-mode", subject, status: bots.fightMode === null ? "unknown" : bots.fightMode ? "pass" : "fail", severity: "low",
    title: "Bot Fight Mode is on",
    problem: "Bot Fight Mode is off",
    detail: "Known bad bots are not challenged.",
    fix: { summary: "Turn on Bot Fight Mode with JavaScript detections.", steps: ["Security, Settings, Bot traffic: Bot Fight Mode, on (JS detections on too)."], link },
  }));
  out.push(result({
    source, check: "robots-managed", subject, status: bots.robotsManaged === null ? "unknown" : bots.robotsManaged ? "pass" : "fail", severity: "low",
    title: "Cloudflare manages the AI lines in robots.txt",
    problem: "robots.txt has no AI crawler lines from Cloudflare",
    detail: "robots.txt does not carry the Content-Signal line and the Disallow lines for AI crawlers.",
    fix: { summary: "Turn on Bot Preference Sync (managed robots.txt).", steps: ["Security, Settings, Bot traffic: Instruct AI bot traffic with robots.txt, on."], link },
  }));
  return out;
}

const spfOf = (records, name) => records.filter((record) => record.type === "TXT" && record.name === name && /^"?v=spf1\b/i.test(record.content ?? ""));
const dmarcOf = (records, name) => records.filter((record) => record.type === "TXT" && record.name === `_dmarc.${name}` && /^"?v=DMARC1\b/i.test(record.content ?? ""));

function dnsChecks(zone) {
  const subject = { kind: "zone", name: zone.name, id: zone.id };
  const link = zoneLink(zone, "dns/records");
  if (!zone.dns?.ok) return [result({ source, check: "dns-read", subject, status: zone.dns?.denied ? "unavailable" : "unknown", title: "DNS records were read", detail: zone.dns?.denied ? "The audit token needs Zone · DNS · Read." : `Not read: ${zone.dns?.message ?? "no answer"}.` })];
  const records = zone.dns.value;
  const out = [];
  const receivesMail = records.some((record) => record.type === "MX" && record.name === zone.name);
  const live = records.some((record) => ["A", "AAAA", "CNAME"].includes(record.type));

  const spf = spfOf(records, zone.name);
  if (spf.length > 1) {
    out.push(result({ source, check: "spf", subject, status: "fail", severity: "medium", title: "One SPF record at the apex", problem: "More than one SPF record at the apex", detail: `${spf.length} SPF records: receivers treat that as no SPF at all.`, fix: { summary: "Merge them into one v=spf1 record.", link } }));
  } else if (!spf.length) {
    out.push(result({ source, check: "spf", subject, status: "fail", severity: receivesMail ? "medium" : "low", title: "An SPF record at the apex", problem: "No SPF record", detail: receivesMail ? "Mail is received here, but no SPF record says who may send as this domain." : "No SPF record: anyone can send mail that claims to be from this domain.", fix: { summary: receivesMail ? "Add the SPF record for your mail provider, ending in -all." : "Add TXT v=spf1 -all at the apex (this domain sends no mail).", link } }));
  } else {
    const content = spf[0].content.replace(/"/g, "");
    if (/[+?]all\b/i.test(content) || !/[~-]all\b/i.test(content)) out.push(result({ source, check: "spf", subject, status: "fail", severity: "medium", title: "SPF ends in -all", problem: "SPF lets any server send", detail: `The SPF record lets any server send: ${content.slice(0, 200)}`, fix: { summary: "End the record with -all.", link }, evidence: { content } }));
    else if (/~all\b/i.test(content)) out.push(result({ source, check: "spf", subject, status: "fail", severity: "low", title: "SPF ends in -all", problem: "SPF ends in ~all (soft fail)", detail: "~all (soft fail) asks receivers to accept mail that fails SPF.", fix: { summary: "Change ~all to -all once every sender is listed.", link }, evidence: { content } }));
    else out.push(result({ source, check: "spf", subject, status: "pass", title: "SPF ends in -all" }));
  }

  const dmarc = dmarcOf(records, zone.name);
  const dmarcCname = records.some((record) => record.type === "CNAME" && record.name === `_dmarc.${zone.name}`);
  if (dmarcCname) out.push(result({ source, check: "dmarc", subject, status: "unknown", title: "DMARC policy is reject", detail: "DMARC is delegated by CNAME; its policy is set elsewhere." }));
  else if (!dmarc.length) out.push(result({ source, check: "dmarc", subject, status: "fail", severity: receivesMail ? "medium" : "low", title: "DMARC policy is reject", problem: "No DMARC record", detail: "No DMARC record.", fix: { summary: `Add TXT _dmarc.${zone.name}: v=DMARC1; p=reject`, link } }));
  else {
    const policy = /\bp=(\w+)/i.exec(dmarc[0].content.replace(/"/g, ""))?.[1]?.toLowerCase() ?? null;
    out.push(policy === "reject" ? result({ source, check: "dmarc", subject, status: "pass", title: "DMARC policy is reject" }) : result({ source, check: "dmarc", subject, status: "fail", severity: policy === "quarantine" ? "low" : "medium", title: "DMARC policy is reject", problem: policy ? `DMARC policy is ${policy}, not reject` : "DMARC record has no policy", detail: `DMARC policy is ${policy ?? "missing"}.`, fix: { summary: "Move the policy to p=reject once reports show your mail passing.", link }, evidence: { content: dmarc[0].content } }));
  }

  // A DNS-only A/AAAA record at the same address as a proxied one gives the origin away.
  const proxiedAddresses = new Set(records.filter((record) => record.proxied && ["A", "AAAA"].includes(record.type)).map((record) => record.content));
  const exposed = records.filter((record) => !record.proxied && ["A", "AAAA"].includes(record.type) && proxiedAddresses.has(record.content) && !isPlaceholder(record.content));
  for (const record of exposed) {
    out.push(result({ source, check: "origin-exposed", subject: { kind: "dns-record", name: record.name, id: record.id, parent: zone.name }, status: "fail", severity: "high", title: "No DNS-only record shares a proxied record's address", problem: "A DNS-only record gives away the origin address", detail: `${record.name} is DNS-only and points at ${record.content}, the same origin a proxied name hides.`, fix: { summary: `Proxy ${record.name}, or move it to a different address.`, link } }));
  }
  for (const record of records.filter((entry) => ["A", "AAAA"].includes(entry.type) && isPrivateAddress(entry.content))) {
    out.push(result({ source, check: "private-address", subject: { kind: "dns-record", name: record.name, id: record.id, parent: zone.name }, status: "fail", severity: "medium", title: "No private addresses in public DNS", problem: "A private address is in public DNS", detail: `${record.name} points at ${record.content}, an address inside a home or company network.`, fix: { summary: "Remove the record or serve it from a private DNS zone.", link } }));
  }
  if (!live) out.push(result({ source, check: "dns-live", subject, status: "pass", title: "Domain serves nothing", detail: "No A, AAAA or CNAME records." }));
  return out;
}

const botPhases = new Set(["http_request_sbfm", "http_request_firewall_managed", "http_request_firewall_custom", "http_ratelimit"]);
const botProducts = new Set(["bic", "hot", "securityLevel", "uaBlock", "zoneLockdown", "waf", "rateLimit"]);

function ruleChecks(zone) {
  const out = [];
  const subject = { kind: "zone", name: zone.name, id: zone.id };
  const custom = zone.rules?.custom;
  if (!custom?.ok) {
    out.push(result({ source, check: "custom-rules-read", subject, status: custom?.denied ? "unavailable" : "unknown", title: "Custom WAF rules were read", detail: custom?.denied ? "The audit token needs Zone · Zone WAF · Read." : `Not read: ${custom?.message ?? "no answer"}.` }));
    return out;
  }
  for (const rule of custom.value) {
    if (!rule.enabled || !rule.skips) continue;
    const skipsBots = rule.skips.phases.some((phase) => botPhases.has(phase)) || rule.skips.products.some((product) => botProducts.has(product)) || rule.skips.ruleset === "current";
    // A rule that matches a whole host (no path, user agent or address in the expression) is the case that bit on 2026-12-20.
    const wholeHost = rule.expression && !/(uri|user_agent|ip\.src|cf\.client\.bot|verified_bot|http\.cookie|http\.request\.headers)/.test(rule.expression);
    if (skipsBots && wholeHost) {
      out.push(result({
        source, check: "skip-rule-scope", subject: { kind: "rule", name: rule.description || rule.id, id: rule.id, parent: zone.name }, status: "fail", severity: "medium",
        title: "No skip rule turns off protections for a whole host",
        problem: "A skip rule turns off protections for a whole host",
        detail: `"${rule.description || rule.id}" skips ${[...rule.skips.phases, ...rule.skips.products].join(", ") || "the rest of the rules"} for every request matching ${rule.expression}. That also skips Bot Fight Mode and the AI-crawler block.`,
        fix: { summary: "Narrow the skip rule to the paths or clients that need it, or add a Block rule for AI training crawlers after it.", steps: ["Security, WAF, Custom rules: edit the rule's expression.", "Or add a last rule: cf.verified_bot_category eq \"AI Crawler\", action Block."], link: zoneLink(zone, "security/waf/custom-rules") },
        evidence: { expression: rule.expression, action: rule.action },
      }));
    }
  }
  return out;
}

function workerChecks(account, zones) {
  const out = [];
  if (!account.workers?.ok) {
    out.push(result({ source, check: "workers-read", subject: { kind: "account", name: account.name ?? account.id, id: account.id }, status: account.workers?.denied ? "unavailable" : "unknown", title: "Workers were read", detail: account.workers?.denied ? "The audit token needs Account · Workers Scripts · Read." : `Not read: ${account.workers?.message ?? "no answer"}.` }));
    return out;
  }
  const domains = account.customDomains?.ok ? account.customDomains.value : null;
  const routes = zones.filter((zone) => zone.accountId === account.id && zone.workerRoutes?.ok).flatMap((zone) => zone.workerRoutes.value.map((route) => ({ ...route, zone: zone.name })));
  const routesKnown = zones.filter((zone) => zone.accountId === account.id).every((zone) => zone.workerRoutes?.ok);
  const names = new Set(account.workers.value.map((script) => script.name));
  for (const script of account.workers.value) {
    const subject = { kind: "worker", name: script.name, parent: account.name ?? account.id };
    const link = accountLink(account.id, `workers/services/view/${script.name}/production/settings`);
    const ownDomains = (domains ?? []).filter((domain) => domain.service === script.name);
    const ownRoutes = routes.filter((route) => route.script === script.name);
    const published = ownDomains.length + ownRoutes.length > 0;
    if (script.workersDev === true && published) {
      out.push(result({
        source, check: "workers-dev-open", subject, status: "fail", severity: "low",
        title: "A Worker with its own domain is not also on workers.dev",
        problem: "The Worker also answers on workers.dev",
        detail: `${script.name} answers at ${ownDomains.map((domain) => domain.hostname).concat(ownRoutes.map((route) => route.pattern)).slice(0, 3).join(", ")} and also at its workers.dev address, where the zone's WAF, bot and AI-crawler settings do not apply.`,
        fix: { summary: "Turn off the workers.dev route for this Worker.", steps: ["Workers & Pages, the Worker, Settings, Domains & Routes: workers.dev, Disable.", "Or set workers_dev = false in its wrangler config and deploy."], link },
      }));
    } else if (script.workersDev === true && !(domains && routesKnown)) {
      out.push(result({ source, check: "workers-dev-open", subject, status: "unknown", title: "A Worker with its own domain is not also on workers.dev", detail: "It is on workers.dev, and its own domains and routes were not all read." }));
    } else if (script.workersDev === false || script.workersDev === true) {
      out.push(result({ source, check: "workers-dev-open", subject, status: "pass", title: "A Worker with its own domain is not also on workers.dev" }));
    }
    if (domains && routesKnown && script.workersDev === false && !published) {
      out.push(result({ source, check: "worker-unreachable", subject, status: "fail", severity: "info", title: "Every Worker is reachable or meant to be internal", problem: "The Worker is not reachable from anywhere", detail: `${script.name} has no custom domain, no route and no workers.dev address. It may be a leftover, or reached only through a binding.`, fix: { summary: "Delete it if nothing binds to it any more.", link } }));
    }
  }
  for (const domain of domains ?? []) {
    if (domain.service && !names.has(domain.service)) {
      out.push(result({ source, check: "domain-missing-worker", subject: { kind: "custom-domain", name: domain.hostname, parent: account.name ?? account.id }, status: "fail", severity: "medium", title: "Every Worker custom domain has its Worker", problem: "A custom domain points at a missing Worker", detail: `${domain.hostname} is attached to ${domain.service}, which is not in the account.`, fix: { summary: "Redeploy the Worker or remove the custom domain.", link: accountLink(account.id, "workers-and-pages") } }));
    }
  }
  for (const route of routes) {
    if (route.script && !names.has(route.script)) {
      out.push(result({ source, check: "route-missing-worker", subject: { kind: "worker-route", name: route.pattern, parent: route.zone }, status: "fail", severity: "medium", title: "Every Worker route has its Worker", problem: "A route points at a missing Worker", detail: `The route ${route.pattern} sends requests to ${route.script}, which is not in the account.`, fix: { summary: "Redeploy the Worker or remove the route.", link: accountLink(account.id, "workers-and-pages") } }));
    }
  }
  return out;
}

function tunnelChecks(account) {
  if (!account.tunnels?.ok) return [result({ source, check: "tunnels-read", subject: { kind: "account", name: account.name ?? account.id, id: account.id }, status: account.tunnels?.denied ? "unavailable" : "unknown", title: "Tunnels were read", detail: account.tunnels?.denied ? "The audit token needs Account · Cloudflare Tunnel · Read." : `Not read: ${account.tunnels?.message ?? "no answer"}.` })];
  const link = `https://one.dash.cloudflare.com/${account.id}/networks/tunnels`;
  return account.tunnels.value.map((tunnel) => {
    const subject = { kind: "tunnel", name: tunnel.name ?? tunnel.id, id: tunnel.id, parent: account.name ?? account.id };
    if (tunnel.status === "healthy") return result({ source, check: "tunnel-health", subject, status: "pass", title: "Every tunnel is healthy or removed" });
    if (tunnel.status === "inactive") return result({ source, check: "tunnel-health", subject, status: "fail", severity: "low", title: "Every tunnel is healthy or removed", problem: "The tunnel is unused", detail: `${tunnel.name} has never connected, or not for a long time. An unused tunnel keeps a credential that could still run it.`, fix: { summary: "Delete the tunnel if nothing runs it.", link } });
    if (tunnel.status === "down") return result({ source, check: "tunnel-health", subject, status: "fail", severity: "high", title: "Every tunnel is healthy or removed", problem: "The tunnel is down", detail: `${tunnel.name} is down: every name routed through it answers with an error.`, fix: { summary: "Start the connector (cloudflared) on the server that runs this tunnel.", link } });
    if (tunnel.status === "degraded") return result({ source, check: "tunnel-health", subject, status: "fail", severity: "medium", title: "Every tunnel is healthy or removed", problem: "The tunnel is degraded", detail: `${tunnel.name} is degraded: some connections are down.`, fix: { summary: "Check the connector's log and network.", link } });
    return result({ source, check: "tunnel-health", subject, status: "unknown", title: "Every tunnel is healthy or removed", detail: `Status ${tunnel.status ?? "missing"}.` });
  });
}

function tokenListChecks(list, { kind, accountId = null, accountName = null, self, now }) {
  const out = [];
  const link = kind === "user" ? cloudflareTokenPage : accountLink(accountId, "api-tokens");
  for (const token of list) {
    if (self && token.id === self) continue;
    const subject = { kind: "api-token", name: token.name ?? token.id, id: token.id, parent: kind === "user" ? "your profile" : accountName ?? accountId };
    const writes = token.policies.some((policy) => policy.effect === "allow" && policy.permissions.some(writePermission));
    const left = daysUntil(token.expiresOn, now);
    if (token.status === "active" && left !== null && left < 0) continue;
    if (token.status === "expired" || (left !== null && left < 0)) {
      out.push(result({ source, check: "token-expired", subject, status: "fail", severity: "info", title: "No expired tokens are kept", problem: "An expired token is still kept", detail: `${token.name} expired ${token.expiresOn?.slice(0, 10)}.`, fix: { summary: "Delete it, or roll it if something still uses it.", link } }));
      continue;
    }
    if (token.status !== "active") continue;
    if (left !== null && left <= 14) {
      out.push(result({ source, check: "token-expiring", subject, status: "fail", severity: left <= 3 ? "high" : "medium", title: "No token in use expires within two weeks", problem: `The token expires in ${left} days`, detail: `${token.name} expires in ${left} days (${token.expiresOn?.slice(0, 10)}). Whatever uses it stops then.`, fix: { summary: "Roll the token or extend its expiry, then update where it is used.", link } }));
    }
    if (writes && left === null && !token.ipLimited) {
      out.push(result({ source, check: "token-broad-write", subject, status: "fail", severity: "medium", title: "Tokens that can change the account expire or are limited to an address", problem: "The token can change the account, never expires and works from any address", detail: `${token.name} can change the account (${token.policies.flatMap((policy) => policy.permissions).filter(writePermission).slice(0, 4).join(", ")}), never expires and works from any address.`, fix: { summary: "Give it an expiry date or an IP address filter.", link } }));
    }
    const lastUsed = Date.parse(token.lastUsedOn ?? "");
    const issued = Date.parse(token.issuedOn ?? "");
    const idleSince = Number.isFinite(lastUsed) ? lastUsed : Number.isFinite(issued) ? issued : null;
    if (idleSince !== null && now.getTime() - idleSince > 180 * day) {
      out.push(result({ source, check: "token-unused", subject, status: "fail", severity: "low", title: "Every token has been used in the last 180 days", problem: "The token has not been used in 180 days", detail: `${token.name} was ${Number.isFinite(lastUsed) ? `last used ${token.lastUsedOn.slice(0, 10)}` : `made ${token.issuedOn.slice(0, 10)} and never used`}.`, fix: { summary: "Delete it if nothing needs it.", link } }));
    }
  }
  return out;
}

/** The audit token itself: still valid, not near expiry, and unable to change anything. */
function selfChecks(snapshot, now) {
  const token = snapshot.token;
  const subject = { kind: "audit-token", name: "Audit token", id: token.id ?? undefined };
  const out = [];
  const left = daysUntil(token.expiresOn, now);
  if (token.status !== "active") out.push(result({ source, check: "audit-token-active", subject, status: "fail", severity: "high", title: "The audit token is active", problem: `The audit token is ${token.status}`, detail: `Cloudflare says the token is ${token.status}.`, fix: { summary: "Make a new read-only token and save it in BoxPilot.", link: cloudflareTokenPage } }));
  if (left === null) out.push(result({ source, check: "audit-token-expiry", subject, status: "fail", severity: "low", title: "The audit token has an expiry date", problem: "The audit token never expires", detail: "It never expires. A read-only token still shows your whole account to whoever holds it.", fix: { summary: "Give it an expiry (a year is plenty); BoxPilot warns two weeks before.", link: cloudflareTokenPage } }));
  else if (left <= 14) out.push(result({ source, check: "audit-token-expiry", subject, status: "fail", severity: left <= 3 ? "high" : "medium", title: "The audit token has an expiry date", problem: `The audit token expires in ${left} days`, detail: `It expires in ${left} days (${token.expiresOn.slice(0, 10)}); the audit stops then.`, fix: { summary: "Roll the token or make a new one, and save it in BoxPilot.", link: cloudflareTokenPage } }));
  else out.push(result({ source, check: "audit-token-expiry", subject, status: "pass", title: "The audit token has an expiry date", detail: `Expires ${token.expiresOn.slice(0, 10)}.` }));

  const lists = [snapshot.userTokens, ...snapshot.accounts.map((account) => account.tokens)].filter((part) => part?.ok).flatMap((part) => part.value);
  const own = token.id ? lists.find((entry) => entry.id === token.id) : null;
  if (!own) {
    out.push(result({ source, check: "audit-token-read-only", subject, status: "unknown", title: "The audit token can only read", detail: "The token cannot see its own permissions. Add API Tokens Read so BoxPilot can check it cannot change anything." }));
  } else {
    const writes = own.policies.filter((policy) => policy.effect === "allow").flatMap((policy) => policy.permissions).filter(writePermission);
    out.push(writes.length
      ? result({ source, check: "audit-token-read-only", subject, status: "fail", severity: "critical", title: "The audit token can only read", problem: "The audit token can change the account", detail: `It can change the account: ${writes.slice(0, 6).join(", ")}. Anyone who reads it out of this server could use those.`, fix: { summary: "Make a new token with Read permissions only, save it, and delete this one.", link: cloudflareTokenPage } })
      : result({ source, check: "audit-token-read-only", subject, status: "pass", title: "The audit token can only read", detail: `${own.policies.flatMap((policy) => policy.permissions).length} permissions, all Read.` }));
  }
  return out;
}

/** The lists everything else starts from: one that was not read hides every finding under it, so it says so. */
function listChecks(snapshot) {
  const unread = (part, check, title, permission, parent = null) => (!part || part.ok ? [] : [result({
    source, check, subject: { kind: "account", name: parent?.name ?? parent?.id ?? "Cloudflare", ...(parent ? { id: parent.id } : {}) },
    status: part.denied ? "unavailable" : "unknown", title, detail: part.denied ? `The audit token needs ${permission}.` : `Not read: ${part.message ?? "no answer"}.`,
  })]);
  return [
    ...unread(snapshot.accountsRead, "accounts-read", "Accounts were read", "Account · Account Settings · Read"),
    ...unread(snapshot.zonesRead, "zones-read", "Domains were read", "Zone · Zone · Read"),
    ...(snapshot.token.kind === "user" ? unread(snapshot.userTokens, "tokens-read", "Your API tokens were read", "User · API Tokens · Read") : []),
    ...snapshot.accounts.flatMap((account) => unread(account.tokens, "tokens-read", "The account's API tokens were read", "Account · API Tokens · Read", account)),
  ];
}

/**
 * Every check over one snapshot from collectCloudflare.
 * @param {any} snapshot
 * @param {{ now?: Date }} [options]
 */
export function cloudflareChecks(snapshot, { now = new Date() } = {}) {
  if (!snapshot?.ok) {
    return [result({ source, check: "audit-token-active", subject: { kind: "audit-token", name: "Audit token" }, status: "fail", severity: "high", title: "The audit token is active", problem: "Cloudflare could not be read with the audit token", detail: snapshot?.message ?? "Cloudflare could not be read.", fix: { summary: "Check the token in Cloudflare and save it again in BoxPilot.", link: cloudflareTokenPage } })];
  }
  const out = [...selfChecks(snapshot, now), ...listChecks(snapshot)];
  for (const zone of snapshot.zones) out.push(...zoneChecks(zone));
  for (const account of snapshot.accounts) {
    out.push(...workerChecks(account, snapshot.zones));
    out.push(...tunnelChecks(account));
    if (account.tokens?.ok) out.push(...tokenListChecks(account.tokens.value, { kind: "account", accountId: account.id, accountName: account.name ?? null, self: snapshot.token.id, now }));
  }
  if (snapshot.userTokens?.ok) out.push(...tokenListChecks(snapshot.userTokens.value, { kind: "user", self: snapshot.token.id, now }));
  return out;
}

/**
 * What the page lists for the account, without the checks: zones with their key settings, Workers
 * and how each is reached, tunnels, rules and tokens (names, status, expiry; never a value).
 */
export function cloudflareInventory(snapshot) {
  if (!snapshot?.ok) return null;
  const domainsOf = (account, script) => (account.customDomains?.ok ? account.customDomains.value.filter((domain) => domain.service === script).map((domain) => domain.hostname) : []);
  return {
    token: snapshot.token,
    zones: snapshot.zones.map((zone) => ({
      id: zone.id, name: zone.name, status: zone.status, paused: zone.paused, plan: zone.plan, accountId: zone.accountId,
      ssl: zone.settings?.ssl?.ok ? zone.settings.ssl.value : null,
      minTls: zone.settings?.min_tls_version?.ok ? zone.settings.min_tls_version.value : null,
      dnssec: zone.dnssec?.ok ? zone.dnssec.value.status : null,
      aiTraining: zone.bots?.ok ? (zone.bots.value.aiTraining ?? zone.bots.value.aiBotsProtection) : null,
      records: zone.dns?.ok ? zone.dns.value.length : null,
      customRules: zone.rules?.custom?.ok ? zone.rules.custom.value.map((rule) => ({ description: rule.description, action: rule.action, enabled: rule.enabled, expression: rule.expression })) : null,
      redirects: zone.rules?.redirect?.ok ? zone.rules.redirect.value.map((rule) => ({ description: rule.description, enabled: rule.enabled, expression: rule.expression, target: rule.redirect?.target ?? null, status: rule.redirect?.status ?? null })) : null,
      workerRoutes: zone.workerRoutes?.ok ? zone.workerRoutes.value : null,
    })),
    accounts: snapshot.accounts.map((account) => ({
      id: account.id, name: account.name, workersSubdomain: account.workersSubdomain,
      workers: account.workers?.ok ? account.workers.value.map((script) => ({ ...script, domains: domainsOf(account, script.name) })) : null,
      tunnels: account.tunnels?.ok ? account.tunnels.value : null,
      tokens: account.tokens?.ok ? account.tokens.value.map(({ policies, ...rest }) => ({ ...rest, permissions: policies.flatMap((policy) => policy.permissions).length, canWrite: policies.some((policy) => policy.effect === "allow" && policy.permissions.some(writePermission)) })) : null,
    })),
    userTokens: snapshot.userTokens?.ok ? snapshot.userTokens.value.map(({ policies, ...rest }) => ({ ...rest, permissions: policies.flatMap((policy) => policy.permissions).length, canWrite: policies.some((policy) => policy.effect === "allow" && policy.permissions.some(writePermission)) })) : null,
    requests: snapshot.requests?.length ?? 0,
  };
}
