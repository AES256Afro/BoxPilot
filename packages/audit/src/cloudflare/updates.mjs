/**
 * The websites a Cloudflare account serves, each with when it was last deployed: Workers that have a
 * hostname (a custom domain or a route) and Pages projects. A Pages project also says which
 * repository and commit it was built from; a Worker does not.
 */
import { isCloudflareId } from "./client.mjs";
import { mapLimited } from "./collect.mjs";

const str = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : null);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const scriptName = /^[A-Za-z0-9_-]{1,64}$/;
const hostname = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** "*.shop.example/api/*" is a route of shop.example's; a pattern with no plain hostname names none. */
export function hostOfRoute(pattern) {
  const host = String(pattern ?? "").toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\.?/, "");
  return hostname.test(host) ? host : null;
}
const unique = (values) => [...new Set(values.filter(Boolean))].slice(0, 20);

async function readAccount(reader, account, routes, problems) {
  const [scripts, domains, pages] = await Promise.all([
    reader.list(`/accounts/${account.id}/workers/scripts`, {}, 100),
    reader.list(`/accounts/${account.id}/workers/domains`, {}, 100),
    // This list refuses more than ten to a page.
    reader.list(`/accounts/${account.id}/pages/projects`, {}, 10),
  ]);
  const failed = (answer, what, permission) => { if (!answer.ok) problems.push({ what, permission: answer.denied || answer.missing ? permission : null, message: answer.message ?? "it could not be read" }); };
  failed(scripts, "Workers", "Account · Workers Scripts · Read");
  failed(domains, "the Workers' domains", "Account · Workers Scripts · Read");
  failed(pages, "Pages projects", "Account · Cloudflare Pages · Read");
  const named = (scripts.ok ? scripts.result : []).filter((script) => isObject(script) && scriptName.test(script.id ?? ""));
  const hostsOf = (name) => unique([
    ...(domains.ok ? domains.result : []).filter((domain) => domain?.service === name).map((domain) => str(domain.hostname, 253)?.toLowerCase()),
    ...routes.filter((route) => route.script === name).map((route) => hostOfRoute(route.pattern)),
  ]);
  const workers = await mapLimited(named.filter((script) => hostsOf(script.id).length), 4, async (script) => {
    // A saved secret moves the script's own date too; the list of deployments does not count it.
    const answer = await reader.get(`/accounts/${account.id}/workers/scripts/${script.id}/deployments`);
    const deployed = answer.ok ? str(answer.result?.deployments?.[0]?.created_on, 40) : null;
    return { id: `worker:${account.id}:${script.id}`, kind: "worker", name: script.id, hostnames: hostsOf(script.id), deployedAt: deployed ?? str(script.modified_on, 40), commit: null, branch: null, repository: null, page: `https://dash.cloudflare.com/${account.id}/workers/services/view/${script.id}/production/deployments` };
  });
  const projects = (pages.ok ? pages.result : []).filter((project) => isObject(project) && scriptName.test(project.name ?? "")).map((project) => {
    const live = isObject(project.canonical_deployment) ? project.canonical_deployment : null;
    const source = isObject(project.source?.config) && project.source.type === "github" ? project.source.config : null;
    const domainsOf = (Array.isArray(project.domains) ? project.domains : []).map((domain) => str(domain, 253)?.toLowerCase());
    // Its own domain first: the pages.dev name is there for every project.
    const hosts = unique([...domainsOf.filter((domain) => domain && !domain.endsWith(".pages.dev")), ...domainsOf]);
    return {
      id: `pages:${account.id}:${project.name}`, kind: "pages", name: project.name, hostnames: hosts, deployedAt: str(live?.created_on, 40),
      commit: str(live?.deployment_trigger?.metadata?.commit_hash, 40), branch: str(source?.production_branch, 200),
      repository: source ? str(`${source.owner}/${source.repo_name}`, 200) : null, page: `https://dash.cloudflare.com/${account.id}/pages/view/${project.name}`,
    };
  });
  return { sites: [...workers, ...projects.filter((project) => project.hostnames.length)], others: named.filter((script) => !hostsOf(script.id).length).map((script) => script.id) };
}

/** @param {ReturnType<typeof import("./client.mjs").createCloudflareReader>} reader */
export async function collectSites(reader) {
  const token = await reader.verify();
  if (!token.ok) return { ok: false, message: token.message, sites: [], others: [], problems: [] };
  const problems = [];
  const [accounts, zones] = await Promise.all([reader.list("/accounts"), reader.list("/zones", {}, 50)]);
  if (!accounts.ok) return { ok: false, message: accounts.message, sites: [], others: [], problems };
  if (!zones.ok) problems.push({ what: "the domains", permission: zones.denied ? "Zone · Zone · Read" : null, message: zones.message ?? "it could not be read" });
  const perZone = await mapLimited((zones.ok ? zones.result : []).filter((zone) => isCloudflareId(zone?.id)).slice(0, 200), 4, (zone) => reader.list(`/zones/${zone.id}/workers/routes`));
  const unreadRoutes = perZone.find((answer) => !answer.ok);
  if (unreadRoutes) problems.push({ what: "the Workers' routes", permission: unreadRoutes.denied ? "Zone · Workers Routes · Read" : null, message: unreadRoutes.message ?? "it could not be read" });
  const routes = perZone.flatMap((answer) => (answer.ok ? answer.result : [])).filter(isObject);
  const read = await mapLimited(accounts.result.filter((account) => isCloudflareId(account?.id)), 2, (account) => readAccount(reader, account, routes, problems));
  return { ok: true, message: null, sites: read.flatMap((account) => account.sites), others: read.flatMap((account) => account.others), problems };
}
