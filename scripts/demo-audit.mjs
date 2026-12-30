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

/** What the demo's page has beside the sample account: many alerts of one package, a Worker deployed from a computer, a website behind its repository and one that does not answer. */
function withMoreToFix(account, now) {
  const ago = (hours) => new Date(now.getTime() - hours * 3600_000).toISOString();
  const wall = "example-org/photo-wall";
  const alert = (number, severity, name, fixed, summary, scope = "runtime") => ({ number, state: "open", html_url: `https://github.com/${wall}/security/dependabot/${number}`, security_advisory: { summary }, dependency: { package: { ecosystem: "npm", name }, manifest_path: "package-lock.json", scope }, security_vulnerability: { severity, package: { ecosystem: "npm", name }, first_patched_version: { identifier: fixed } } });
  const pages = (name, domain, repository, hours) => ({ name, domains: [`${name}.pages.dev`, domain], source: { type: "github", config: { owner: "example-org", repo_name: repository, production_branch: "main" } }, canonical_deployment: { created_on: ago(hours), deployment_trigger: { metadata: { branch: "main", commit_hash: "9".repeat(40) } } } });
  account.repos.push({ ...account.repos[0], full_name: wall, html_url: `https://github.com/${wall}` });
  account.details[wall] = account.details["example-org/web-shop"];
  account.trees[wall] = ["package.json", "package-lock.json", "wrangler.jsonc", "scripts/deploy.sh", ".github/dependabot.yml"];
  account.files[wall] = { ".github/dependabot.yml": account.files["example-org/recipes"][".github/dependabot.yml"], "wrangler.jsonc": "{ \"name\": \"photo-wall\" }" };
  account.branches[wall] = account.branches["example-org/web-shop"];
  account.dynamic[wall] = account.dynamic["example-org/recipes"];
  account.fixes[wall] = { enabled: false, paused: false };
  account.alerts[wall] = [...[1, 2, 3, 4, 5].map((number) => alert(number, number === 2 ? "high" : "medium", "tar", "7.5.3", "tar can write outside the folder it unpacks to")), alert(6, "medium", "undici", "6.23.0", "undici reads an answer of any size", "development")];
  account.cloudflare.workers.push({ ...account.cloudflare.workers[1], id: "photo-wall", tag: "4".repeat(32) });
  account.cloudflare.domains.push({ ...account.cloudflare.domains[0], id: "cd3", hostname: "photos.shop.example", service: "photo-wall" });
  account.deployments["photo-wall"] = [{ created_on: ago(400) }];
  account.pages.push(pages("status-page", "status.example", "status-page", 200), pages("summer-fair", "fair.example", "old-site", 9000));
  account.answers["fair.example"] = 522;
  account.mentions["blog-api"] = [{ repository: "example-org/notes", path: "README.md" }];
}

/**
 * The same account under Updates: the real service and root task over packages/audit's repositories
 * and websites. In "trouble" the GitHub token was made before Updates asked for more permissions.
 * @param {{ world?: "default" | "fresh" | "trouble", now?: Date, writer?: boolean, deployer?: boolean }} [options] writer, deployer: whether the tokens that may update the repositories and deploy the websites are saved
 */
export async function demoSourceUpdates({ world = "default", now = new Date(), writer = false, deployer = writer } = {}) {
  const saved = world !== "fresh";
  const account = sampleUpdates({ now });
  withMoreToFix(account, now);
  if (world === "trouble") account.denied = ["contents", "actions"];
  const helper = {
    async request(operation, parameters) {
      if (operation === "audit.tokens.inspect") return { tokens: { cloudflare: { saved }, github: { saved } }, writer: { saved: writer }, deployer: { saved: deployer } };
      if (operation === "audit.updates.collect") return auditUpdates(parameters, { credentials: sampleCredentials(saved), fetcher: sampleUpdatesFetch({ world: account }), sleep: async () => {}, now: () => new Date(now.getTime() - 2 * 3600_000) });
      throw new Error(`The demo has no ${operation}`);
    },
  };
  const service = createSourceUpdates({ store: memoryStore(), helper, domains: () => ["parked.example"], now: () => now });
  await service.read();
  for (const site of (await service.look()).cloudflare?.data.sites ?? []) if (site.name === "shop-front") service.link([{ site: site.id, repository: "example-org/web-shop" }], null);
  return service;
}
