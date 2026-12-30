/**
 * Root tasks that put a website's newest commit live, and connect a Worker to its repository
 * (ADR-025). One round starts a deploy or reads how the one it started stands: a build takes
 * minutes, so a round never waits for it (server/repository-run.mjs asks for the next).
 *
 * The tokens are read here, each used in one header to its own API, and are never in the result.
 */
import { createGithubReader } from "../../packages/audit/src/index.mjs";
import { deployOf, workerOf } from "../../packages/audit/src/github/updates.mjs";
import { auditCredentials } from "../audit.mjs";
import { createCredentialStore } from "../credentials.mjs";
import { createRepositoryWriter, writerCredential, writerPermissions } from "../repository-writer.mjs";
import { createWebsiteDeployer, deployerCredential, deployerPermissions, siteParts } from "../website-deployer.mjs";

const textOf = (file) => Buffer.from(String(file?.content ?? ""), "base64").toString("utf8");
const words = (value, limit = 200) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
const good = new Set(["success", "skipped", "neutral"]);
/** A started workflow is on GitHub's list within seconds. */
const listedMs = 5 * 60_000;
const refused = "Cloudflare no longer accepts the token: it has expired or was deleted. Save a new one under Updates";
/** Where the owner lets Cloudflare read a repository. */
const dash = "https://dash.cloudflare.com";
const cloudflareOnGithub = "https://github.com/apps/cloudflare-workers-and-pages/installations/new";

/** @typedef {{ credentials?: any, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void>, log?: (line: string, stream?: string) => void }} Context */
/** @returns {Required<Context>} */
const defaults = () => ({ credentials: createCredentialStore(), fetcher: fetch, now: () => new Date(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log: () => {} });

/** A token must never leave this task, whatever an API echoed back. */
function clean(result, tokens) {
  const text = JSON.stringify(result);
  if (tokens.some((token) => token && text.includes(token))) throw new Error("The answer held a token, so it was not kept");
  return result;
}

const lacks = (answer, permission) => (answer.status === 401 ? refused : answer.denied ? `The Cloudflare token may not do this: it needs ${permission}` : answer.message);

/** A Worker's tag, by its name; the list is read once for an account. */
async function tagOf(deployer, lists, { account, name }) {
  if (!lists.has(account)) lists.set(account, await deployer.workers(account));
  const answer = lists.get(account);
  if (!answer.ok) return { reason: lacks(answer, deployerPermissions.scripts) };
  const found = (Array.isArray(answer.result) ? answer.result : []).find((entry) => entry?.id === name);
  return found?.tag ? { tag: found.tag } : { reason: "Cloudflare has no Worker of this name any more. Check everything again" };
}

/**
 * The next thing for one site: `{ state, reason, asked, url }`. `asked` is the deploy that was
 * started, handed back in with the next round.
 */
async function deployStep({ site, repository, workflow, asked }, { deployer, writer, lists, now, log }) {
  const say = (state, reason = null, more = {}) => ({ state, reason, asked, url: null, ...more });
  const started = (what, id, reason) => { log(`${site.split(":")[2]}: ${reason}`, "stdout"); return say("waiting", reason, { asked: { what, id: String(id), at: now().toISOString() } }); };
  const place = siteParts(site);

  if (workflow) return onGithub();
  if (!deployer) return say("blocked", "BoxPilot has no Cloudflare token that may deploy your websites. Add one under Updates");
  return place.kind === "pages" ? onPages() : onWorkers();

  async function onPages() {
    if (asked) {
      const answer = await deployer.pagesDeployment(place.account, place.name, asked.id);
      if (!answer.ok) return answer.status === 0 || answer.status >= 500 ? say("waiting", answer.message) : say("blocked", lacks(answer, deployerPermissions.pages));
      const stage = answer.result?.latest_stage ?? {};
      if (stage.name === "deploy" && stage.status === "success") return say("done");
      return ["failure", "canceled"].includes(stage.status) ? say("failing", `Cloudflare's build stopped at "${words(stage.name, 40)}". What was live before stays live`, { url: `${dash}/${place.account}/pages/view/${place.name}/${asked.id}` }) : say("waiting", "Cloudflare builds it");
    }
    const about = await deployer.pagesProject(place.account, place.name);
    if (!about.ok) return say("blocked", lacks(about, deployerPermissions.pages));
    const source = about.result?.source;
    if (source?.type !== "github" || !source.config?.production_branch) return say("blocked", "This Pages project takes uploads from a computer and is not connected to a repository");
    const answer = await deployer.startPages(place.account, place.name, source.config.production_branch);
    return answer.ok ? started("pages", answer.result?.id, "Cloudflare builds it") : say("blocked", lacks(answer, deployerPermissions.pages));
  }

  async function onWorkers() {
    if (asked) {
      const answer = await deployer.build(place.account, asked.id);
      if (!answer.ok) return answer.status === 0 || answer.status >= 500 ? say("waiting", answer.message) : say("blocked", lacks(answer, deployerPermissions.builds));
      if (answer.result?.status !== "stopped") return say("waiting", "Cloudflare builds it");
      return answer.result.build_outcome === "success" ? say("done") : say("failing", `Cloudflare's build ended with "${words(answer.result.build_outcome, 40) || "no result"}". What was live before stays live`, { url: `${dash}/${place.account}/workers/services/view/${place.name}/production/builds/${asked.id}` });
    }
    const { tag, reason } = await tagOf(deployer, lists, place);
    if (!tag) return say("blocked", reason);
    const connection = await deployer.connection(place.account, tag);
    if (!connection.ok) return say("blocked", connection.status === 404 ? "Cloudflare does not build this Worker from a repository yet" : lacks(connection, deployerPermissions.builds));
    const answer = await deployer.startBuild(place.account, tag, connection.result?.git_repository?.branch);
    return answer.ok ? started("build", answer.result?.build_uuid, "Cloudflare builds it") : say("blocked", lacks(answer, deployerPermissions.builds));
  }

  async function onGithub() {
    if (!writer) return say("blocked", "BoxPilot has no GitHub token that may update your repositories. Add one under Updates");
    const cannot = (answer) => (answer.denied || answer.status === 404 ? `The GitHub token may not do this: it needs ${writerPermissions.rerun} for this repository` : answer.message);
    const about = await writer.repository(repository);
    if (!about.ok) return say("blocked", cannot(about));
    const branch = about.result?.default_branch;
    const head = await writer.branch(repository, branch);
    const sha = asked?.what === "dispatch" ? asked.id : head.result?.commit?.sha;
    const runs = await writer.workflowRuns(repository, workflow, sha);
    if (!runs.ok) return say("blocked", cannot(runs));
    const list = Array.isArray(runs.result?.workflow_runs) ? runs.result.workflow_runs : [];
    if (asked) {
      const run = asked.what === "rerun" ? list.find((entry) => String(entry?.id) === asked.id) : list.find((entry) => Date.parse(entry?.created_at) >= Date.parse(asked.at) - 60_000);
      if (!run) return now().getTime() - Date.parse(asked.at) < listedMs ? say("waiting", "Its workflow is about to start") : say("blocked", "GitHub did not start its workflow, or newer code came in meanwhile. Check everything again");
      if (run.status !== "completed") return say("waiting", "Its workflow runs on GitHub", { url: run.html_url ?? null });
      return good.has(run.conclusion) ? say("done") : say("failing", "Its workflow failed. Its log on GitHub says why", { url: run.html_url ?? null });
    }
    // Read again at this commit: only a workflow that deploys to Cloudflare from the default branch is started.
    const file = await writer.workflow(repository, workflow, sha);
    const deploy = file.ok ? deployOf(workflow, textOf(file.result)) : null;
    if (!deploy) return say("blocked", "Its workflow no longer deploys to Cloudflare from the default branch. Check everything again");
    if (list.some((entry) => entry?.status !== "completed")) return say("waiting", "Its workflow runs already");
    if (deploy.dispatch) {
      const answer = await writer.dispatch(repository, workflow, branch);
      return answer.ok ? started("dispatch", sha, "Started its workflow on GitHub") : say("blocked", cannot(answer));
    }
    if (!Number.isInteger(list[0]?.id)) return say("blocked", `Its workflow has not run for the newest commit and cannot be started by hand. Add "workflow_dispatch:" under "on:" in ${workflow}`, { url: `https://github.com/${repository}/edit/${branch}/${workflow}` });
    const answer = await writer.runAgain(repository, list[0].id);
    return answer.ok ? started("rerun", list[0].id, "Started its workflow again on GitHub") : say("blocked", cannot(answer));
  }
}

/** The two clients there is a token for. */
async function clients({ credentials, fetcher, sleep, now }) {
  const [cloudflare, github] = await Promise.all([credentials.read(deployerCredential), credentials.read(writerCredential)]);
  return { tokens: [cloudflare, github], deployer: cloudflare ? createWebsiteDeployer({ token: cloudflare, fetcher }) : null, writer: github ? createRepositoryWriter({ token: github, fetcher, sleep, now }) : null };
}

/**
 * One round over the sites it is given: starts the deploy of each, or reads how it stands.
 * @param {{ sites?: any[] }} [parameters]
 * @param {Context} [context]
 */
export async function websiteUpdatesDeploy({ sites = [] } = {}, context = {}) {
  const all = { ...defaults(), ...context };
  const { tokens, deployer, writer } = await clients(all);
  const say = (line, stream) => all.log(writer ? writer.scrub(deployer ? deployer.scrub(line) : line) : deployer ? deployer.scrub(line) : line, stream);
  const lists = new Map();
  const results = [];
  for (const entry of sites) {
    let step;
    try { step = await deployStep({ workflow: null, repository: null, asked: null, ...entry }, { deployer, writer, lists, now: all.now, log: say }); } catch (error) { step = { state: "blocked", reason: words(error.message, 300), asked: entry.asked ?? null, url: null }; }
    if (step.reason) say(`${siteParts(entry.site).name}: ${step.reason}`);
    results.push({ site: entry.site, ...step });
  }
  return clean({ results, at: all.now().toISOString() }, tokens);
}

/**
 * Connects Workers to the repositories they are made from, so that Cloudflare builds and deploys
 * each new commit. Nothing is built now. The repository must hold a config that names the Worker:
 * otherwise a build would replace it with something else.
 * @param {{ sites?: Array<{ site: string, repository: string, folder: string }> }} [parameters]
 * @param {Context} [context]
 */
export async function websiteBuildsConnect({ sites = [] } = {}, context = {}) {
  const all = { ...defaults(), ...context };
  const { tokens, deployer } = await clients(all);
  if (!deployer) throw new Error("BoxPilot has no Cloudflare token that may deploy your websites. Add one under Updates");
  const audit = await all.credentials.read(auditCredentials.github);
  // Either GitHub token will do: this only looks a repository up, with a reader that has GET.
  const readers = [audit, tokens[1]].filter(Boolean).map((token) => createGithubReader({ token, fetcher: all.fetcher, sleep: all.sleep }));
  if (!readers.length) throw new Error("BoxPilot has no GitHub token, so the repositories cannot be looked up. Add one under Updates");
  const lists = new Map();
  const results = [];
  for (const entry of sites) {
    let result;
    try { result = await connectOne(deployer, readers, lists, entry); } catch (error) { result = { reason: words(error.message, 300) }; }
    all.log(deployer.scrub(`${siteParts(entry.site).name}: ${result.reason ?? (result.already ? "was connected already" : `connected to ${entry.repository}`)}`), result.reason ? "stderr" : "stdout");
    results.push({ site: entry.site, connected: !result.reason, already: false, reason: null, page: null, ...result });
  }
  return clean({ results, at: all.now().toISOString() }, [...tokens, audit]);
}

/** Cloudflare says which Worker a Wrangler config is for, and not for a cloudflare.config file: that one is read here. */
async function workerNamedIn(reader, repository, folder) {
  for (const extension of ["ts", "js", "mjs"]) {
    const path = `${folder ? `${folder}/` : ""}cloudflare.config.${extension}`;
    const file = await reader.get(`/repos/${repository}/contents/${path}`);
    if (file.ok) return workerOf(path, textOf(file.result))?.name ?? null;
  }
  return null;
}

async function connectOne(deployer, readers, lists, { site, repository, folder }) {
  const place = siteParts(site);
  if (place.kind !== "worker") return { reason: "Cloudflare connects only Workers this way" };
  const { tag, reason } = await tagOf(deployer, lists, place);
  if (!tag) return { reason };
  const before = await deployer.connection(place.account, tag);
  if (before.ok) return { already: true };
  if (before.status !== 404) return { reason: lacks(before, deployerPermissions.builds) };
  let [reader] = readers;
  let about = await reader.get(`/repos/${repository}`);
  if (!about.ok && readers[1]) { [, reader] = readers; about = await reader.get(`/repos/${repository}`); }
  if (!about.ok) return { reason: about.message };
  const { id, name, default_branch: branch, owner, permissions } = about.result ?? {};
  // Whoever can push to it decides what goes live, so it must be a repository of the person whose token this is.
  const me = lists.get("me") ?? await reader.get("/user");
  lists.set("me", me);
  if (permissions?.push !== true && !(me.ok && Number.isInteger(owner?.id) && me.result?.id === owner.id)) return { reason: `${repository} is not one of your repositories, so BoxPilot does not connect a website to it` };
  const config = await deployer.repository(place.account, { owner: String(owner?.id), repo: String(id), branch, folder });
  if (!config.ok) return config.status === 404 ? { reason: `Cloudflare may not read ${repository} yet. Open its GitHub app, choose Configure, and add the repository under Repository access`, page: cloudflareOnGithub } : { reason: lacks(config, deployerPermissions.builds) };
  const named = config.result?.default_worker_name ?? await workerNamedIn(reader, repository, folder);
  if (named !== place.name) return { reason: `${folder ? `The folder ${folder} of ${repository}` : repository} ${named ? `is for the Worker ${words(named, 64)}` : "has no Cloudflare config that names a Worker"}, so a build would not be this website` };
  const buildTokens = await deployer.buildTokens(place.account);
  if (!buildTokens.ok) return { reason: lacks(buildTokens, deployerPermissions.builds) };
  const buildToken = (Array.isArray(buildTokens.result) ? buildTokens.result : [])[0]?.build_token_uuid;
  if (!buildToken) return { reason: "Cloudflare has no build token yet. Connect one Worker by hand first: open its Settings, Build, press Connect, and Cloudflare makes one", page: `${dash}/${place.account}/workers/services/view/${place.name}/production/settings` };
  const scripts = config.result.scripts ?? {};
  const builds = Array.isArray(scripts) ? scripts.includes("build") : Boolean(scripts.build);
  const manager = ["npm", "pnpm", "yarn", "bun"].includes(config.result.package_manager) ? config.result.package_manager : "npm";
  const answer = await deployer.connect(place.account, { tag, owner: { id: String(owner.id), login: String(owner.login) }, repo: { id: String(id), name: String(name) }, branch, folder, tool: config.result.deploy_tool === "cf" ? "cf" : "wrangler", builder: builds ? manager : "none", buildToken });
  return answer.ok ? {} : { reason: lacks(answer, deployerPermissions.builds) };
}

/** A token just saved, checked before it is kept: that it works and that it reaches an account. @param {any} [_parameters] @param {Context} [context] */
export async function websiteUpdatesTokenCheck(_parameters = {}, context = {}) {
  const { deployer } = await clients({ ...defaults(), ...context });
  if (!deployer) throw new Error("No token is saved");
  const token = await deployer.verify();
  if (!token.ok) return { ok: false, reason: token.denied || token.status === 400 ? "Cloudflare did not accept this token. Make it under My Profile, API Tokens: a token of the account cannot start builds" : token.message };
  if (token.result?.status !== "active") return { ok: false, reason: `Cloudflare says the token is ${words(token.result?.status, 40)}` };
  const accounts = await deployer.accounts();
  const account = accounts.ok ? (Array.isArray(accounts.result) ? accounts.result : [])[0]?.id : null;
  if (!account) return { ok: false, reason: "The token reaches no account. Under Account Resources, include yours" };
  // Each permission by a read it allows; Edit itself shows only at the first deploy.
  const [scripts, builds] = await Promise.all([deployer.workers(account), deployer.buildTokens(account)]);
  const missing = [!scripts.ok && scripts.denied && deployerPermissions.scripts, !builds.ok && builds.denied && deployerPermissions.builds].filter(Boolean);
  if (missing.length) return { ok: false, reason: `The token lacks ${missing.join(" and ")}. Add ${missing.length === 1 ? "it" : "them"} on Cloudflare's token page, then paste the token again` };
  return { ok: true, expiresOn: typeof token.result.expires_on === "string" ? token.result.expires_on.slice(0, 40) : null, reason: null };
}
