/**
 * The Audit page in the demo (M117): the real audit service, the real root task and every real check,
 * run over packages/audit's made-up Cloudflare account and GitHub repositories (shop.example,
 * example-org). Nothing is fetched: the sample answers each GET the audit makes, as Cloudflare and
 * GitHub would. Two runs a day apart, so the page has something new and something fixed to show.
 *
 * - default: both tokens saved, a run this morning after one yesterday.
 * - fresh: no token saved, never run.
 * - trouble: the Cloudflare token saved can change the account, which the audit calls critical.
 */
import { createAuditService } from "../server/audit.mjs";
import { createSourceUpdates } from "../server/source-updates.mjs";
import { auditCollect, auditUpdates } from "../server/tasks/audit.mjs";
import { sampleCloudflare, sampleFetch, sampleGithub } from "../packages/audit/src/sample.mjs";
import { sampleUpdates, sampleUpdatesFetch } from "../packages/audit/src/sample-updates.mjs";

function memoryStore() {
  const values = new Map();
  return { values, getSetting: (key, fallback) => (values.has(key) ? structuredClone(values.get(key)) : fallback), setSetting: (key, value) => { values.set(key, structuredClone(value)); } };
}

/** The made-up credential store: two stand-in values, read by the real task, sent nowhere. */
function sampleCredentials(saved) {
  const values = { "audit-cloudflare-token": "demo-cloudflare-read-only-0000", "audit-github-token": "demo-github-read-only-00000000" };
  return { read: async (name) => (saved ? values[name] ?? null : null) };
}

/**
 * GET /api/v1/account-audit's answer for one world, as the real service builds it.
 * @param {{ world?: "default" | "fresh" | "trouble", now?: Date }} [options]
 */
export async function demoAuditStatus(options = {}) {
  return (await demoAuditWorld(options)).status();
}

/**
 * One world's audit service after its runs: its status, and its report as the download gives it.
 * @param {{ world?: "default" | "fresh" | "trouble", now?: Date }} [options]
 */
export async function demoAuditWorld({ world = "default", now = new Date() } = {}) {
  const saved = world !== "fresh";
  let clock = now.getTime() - 26 * 3600_000;
  const store = memoryStore();
  let fetcher = sampleFetch();
  const helper = {
    async request(operation, parameters) {
      if (operation === "audit.tokens.inspect") return { tokens: { cloudflare: { saved, savedAt: new Date(now.getTime() - 30 * 86_400_000).toISOString() }, github: { saved, savedAt: new Date(now.getTime() - 30 * 86_400_000).toISOString() } } };
      if (operation === "audit.collect") return auditCollect(parameters, { credentials: sampleCredentials(saved), fetcher, now: () => new Date(clock) });
      throw new Error(`The demo has no ${operation}`);
    },
  };
  const service = createAuditService({ store, helper, now: () => new Date(clock), warn: () => {} });
  if (!saved) return service;
  // Yesterday parked.example still allowed TLS 1.0 (fixed since) and blog.example's DNSSEC was on
  // (turned off since, so it shows as new).
  const yesterday = sampleCloudflare({ now: new Date(clock) });
  const zoneId = (name) => yesterday.zones.find((zone) => zone.name === name)?.id;
  yesterday.settings[zoneId("parked.example")] = { ...yesterday.settings[zoneId("parked.example")], min_tls_version: "1.0" };
  yesterday.dnssec[zoneId("blog.example")] = "active";
  fetcher = sampleFetch({ cloudflare: yesterday, github: sampleGithub({ now: new Date(clock) }) });
  await service.run("schedule");
  clock = now.getTime() - 3 * 3600_000;
  fetcher = sampleFetch({ cloudflare: sampleCloudflare({ now: new Date(clock), selfCanWrite: world === "trouble" }), github: sampleGithub({ now: new Date(clock) }) });
  await service.run("schedule");
  clock = now.getTime();
  return service;
}

/** What the demo says when asked to run the audit or change it: the results are made up, and stay as they are. */
export const demoAuditRefusal = "The demo does not run the audit: these results come from a made-up Cloudflare account and made-up repositories.";

/**
 * The same account under Updates: the real service and root task over packages/audit's repositories
 * and websites. In "trouble" the GitHub token was made before Updates asked for more permissions.
 * @param {{ world?: "default" | "fresh" | "trouble", now?: Date, writer?: boolean }} [options] writer: whether the token that may update the repositories is saved
 */
export async function demoSourceUpdates({ world = "default", now = new Date(), writer = false } = {}) {
  const saved = world !== "fresh";
  const account = sampleUpdates({ now });
  if (world === "trouble") account.denied = ["contents", "actions"];
  const helper = {
    async request(operation, parameters) {
      if (operation === "audit.tokens.inspect") return { tokens: { cloudflare: { saved }, github: { saved } }, writer: { saved: writer } };
      if (operation === "audit.updates.collect") return auditUpdates(parameters, { credentials: sampleCredentials(saved), fetcher: sampleUpdatesFetch({ world: account }), now: () => new Date(now.getTime() - 2 * 3600_000) });
      throw new Error(`The demo has no ${operation}`);
    },
  };
  const service = createSourceUpdates({ store: memoryStore(), helper, now: () => now });
  await service.read();
  for (const site of (await service.look()).cloudflare?.data.sites ?? []) if (site.name === "shop-front") service.link(site.id, "example-org/web-shop", null);
  return service;
}
