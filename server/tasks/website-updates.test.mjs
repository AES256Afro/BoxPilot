import { describe, expect, it } from "vitest";
import { writerCredential } from "../repository-writer.mjs";
import { createWebsiteDeployer, deployerCredential } from "../website-deployer.mjs";
import { websiteBuildsConnect, websiteUpdatesDeploy, websiteUpdatesTokenCheck } from "./website-updates.mjs";

/*
 * The root tasks against a made-up Cloudflare and GitHub that keep state: a started build is on
 * the list afterwards, a connected Worker stays connected, and what they do not know answers 404.
 */

const tokens = { [deployerCredential]: "cf-made-up-deploy-token-0123456789", [writerCredential]: "github_pat_made_up_0123456789abcdef", "audit-github-token": "github_pat_audit_0123456789abcdef" };
const start = new Date("2026-12-30T10:00:00.000Z");
const account = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const tag = "1".repeat(32);
const uuid = (digit) => `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(12)}`;
const sha = "a".repeat(40);
const worker = `worker:${account}:shop-front`;
const pages = `pages:${account}:recipes`;
const shop = "example-org/web-shop";
const workflow = ".github/workflows/deploy.yml";
const flow = (more = "") => `name: Deploy\non:\n  push:\n    branches: [main]\n${more}jobs:\n  deploy:\n    steps:\n      - run: npx wrangler deploy\n`;

function internet(change = (_world) => {}) {
  const world = {
    at: start, saved: { ...tokens }, denied: [], refuse: null,
    scripts: [{ id: "shop-front", tag }], connection: /** @type {any} */ (null), builds: {}, buildTokens: [{ build_token_uuid: uuid("5") }],
    project: { source: { type: "github", config: { production_branch: "main" } } }, stage: { name: "build", status: "active" },
    repository: { id: 77, name: "web-shop", default_branch: "main", owner: { id: 12, login: "example-org" }, permissions: { push: true } },
    autofill: /** @type {any} */ ({ config_file: "wrangler.jsonc", default_worker_name: "shop-front", deploy_tool: "wrangler", package_manager: "npm", scripts: { build: "vite build" } }),
    files: { [workflow]: flow("  workflow_dispatch:\n") }, runs: [], user: { status: "active", expires_on: "2027-12-30T00:00:00Z" },
  };
  change(world);
  const log = [];
  const cf = (result, status = 200) => new Response(JSON.stringify({ success: status < 400, errors: status < 400 ? [] : [{ code: status === 404 ? 12040 : 10000, message: status === 404 ? "not found" : "Authentication error" }], result }), { status });
  const gh = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
  const fetcher = /** @type {any} */ (async (input, init) => {
    const url = new URL(input);
    const body = init.body instanceof FormData ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : null;
    log.push({ method: init.method, host: url.host, path: url.pathname, query: Object.fromEntries(url.searchParams), body, redirect: init.redirect, authorization: init.headers.Authorization });
    const asked = `${init.method} ${url.pathname}`;
    const denied = world.denied.some((entry) => asked.includes(entry));
    if (url.host === "api.cloudflare.com") {
      if (world.refuse) return cf(null, world.refuse);
      if (denied) return cf(null, 403);
      const path = url.pathname.replace("/client/v4", "").replace(`/accounts/${account}`, "");
      if (path === "/user/tokens/verify") return cf(world.user);
      if (path === "/accounts") return cf([{ id: account }]);
      if (path === "/workers/scripts") return cf(world.scripts);
      if (path === `/builds/workers/${tag}`) return world.connection ? cf(world.connection) : cf(null, 404);
      if (init.method === "POST" && path === `/builds/workers/${tag}/builds`) { world.builds[uuid("7")] = { status: "running" }; return cf({ build_uuid: uuid("7") }); }
      if (path.startsWith("/builds/builds/")) return world.builds[path.slice(15)] ? cf(world.builds[path.slice(15)]) : cf(null, 404);
      if (path === "/builds/tokens") return cf(world.buildTokens);
      if (path === "/builds/repos/github/12/77/config_autofill") return world.autofill ? cf(world.autofill) : cf(null, 404);
      if (init.method === "POST" && path === "/builds/workers") { world.connection = body; return cf(body); }
      if (path === "/pages/projects/recipes") return cf(world.project);
      if (init.method === "POST" && path === "/pages/projects/recipes/deployments") return cf({ id: uuid("9") });
      if (path === `/pages/projects/recipes/deployments/${uuid("9")}`) return cf({ latest_stage: world.stage });
      return cf(null, 404);
    }
    if (denied) return gh({ message: "Resource not accessible by personal access token" }, 403);
    const path = url.pathname.replace(`/repos/${shop}`, "");
    if (path === url.pathname) return gh({ message: "Not Found" }, 404);
    if (path === "") return gh(world.repository);
    if (path === "/branches/main") return gh({ commit: { sha } });
    if (path.startsWith("/contents/")) { const text = world.files[path.slice(10)]; return text === undefined ? gh({ message: "Not Found" }, 404) : gh({ content: Buffer.from(text).toString("base64") }); }
    if (path === "/actions/workflows/deploy.yml/runs") return gh({ workflow_runs: world.runs });
    if (init.method === "POST" && path === "/actions/workflows/deploy.yml/dispatches") { world.runs.unshift({ id: 501, status: "queued", conclusion: null, created_at: world.at.toISOString(), html_url: `https://github.com/${shop}/actions/runs/501` }); return gh(null, 204); }
    if (init.method === "POST" && /^\/actions\/runs\/\d+\/rerun$/.test(path)) { world.runs[0].status = "queued"; return gh({}, 201); }
    return gh({ message: "Not Found" }, 404);
  });
  const lines = [];
  const context = { credentials: { read: async (name) => world.saved[name] ?? null }, fetcher, now: () => world.at, sleep: async () => {}, log: (line) => { lines.push(line); } };
  const deploy = async (entry) => (await websiteUpdatesDeploy({ sites: [entry] }, context)).results[0];
  const connect = async (more = {}) => (await websiteBuildsConnect({ sites: [{ site: worker, repository: shop, folder: "", ...more }] }, context)).results[0];
  return { world, log, lines, context, deploy, connect, changes: () => log.filter((entry) => entry.method !== "GET") };
}

describe("deploying a website Cloudflare builds", () => {
  it("builds the branch the Worker is connected to, and says how the build ended", async () => {
    const { world, deploy, changes } = internet((made) => { made.connection = { git_repository: { branch: "main" } }; });
    const first = await deploy({ site: worker });
    expect(first).toMatchObject({ site: worker, state: "waiting", asked: { what: "build", id: uuid("7") } });
    expect(changes()).toEqual([expect.objectContaining({ method: "POST", path: `/client/v4/accounts/${account}/builds/workers/${tag}/builds`, body: { branch: "main" } })]);
    expect(await deploy({ site: worker, asked: first.asked })).toMatchObject({ state: "waiting", reason: "Cloudflare builds it" });
    world.builds[uuid("7")] = { status: "stopped", build_outcome: "success" };
    expect(await deploy({ site: worker, asked: first.asked })).toMatchObject({ state: "done", reason: null });
    world.builds[uuid("7")] = { status: "stopped", build_outcome: "failure" };
    expect(await deploy({ site: worker, asked: first.asked })).toMatchObject({ state: "failing", reason: expect.stringContaining("What was live before stays live") });
    expect(changes()).toHaveLength(1);
  });

  it("builds a Pages project's own production branch, and leaves one that takes uploads", async () => {
    const { world, deploy, changes } = internet();
    const first = await deploy({ site: pages });
    expect(first).toMatchObject({ state: "waiting", asked: { what: "pages", id: uuid("9") } });
    expect(changes()).toEqual([expect.objectContaining({ body: { branch: "main" } })]);
    expect(await deploy({ site: pages, asked: first.asked })).toMatchObject({ state: "waiting" });
    world.stage = { name: "deploy", status: "success" };
    expect(await deploy({ site: pages, asked: first.asked })).toMatchObject({ state: "done" });
    world.stage = { name: "build", status: "failure" };
    expect(await deploy({ site: pages, asked: first.asked })).toMatchObject({ state: "failing" });
    const upload = internet((made) => { made.project = /** @type {any} */ ({ source: null }); });
    expect(await upload.deploy({ site: pages })).toMatchObject({ state: "blocked", reason: expect.stringContaining("uploads") });
    expect(upload.changes()).toEqual([]);
  });

  it("says what is missing: the token, a permission, the Worker or its connection", async () => {
    const reason = async (change) => { const made = internet(change); const answer = await made.deploy({ site: worker }); expect(made.changes().length).toBeLessThanOrEqual(1); expect(answer.state).toBe("blocked"); return answer.reason; };
    expect(await reason((world) => { delete world.saved[deployerCredential]; })).toContain("no Cloudflare token");
    expect(await reason((world) => { world.refuse = 401; })).toContain("no longer accepts the token");
    expect(await reason((world) => { world.denied = ["/workers/scripts"]; })).toContain("Workers Scripts · Read");
    expect(await reason((world) => { world.denied = ["/builds/workers"]; })).toContain("Workers Builds Configuration · Edit");
    expect(await reason((world) => { world.scripts = []; })).toContain("no Worker of this name");
    expect(await reason(() => {})).toContain("does not build this Worker from a repository yet");
  });
});

describe("deploying with the repository's own workflow", () => {
  const entry = { site: worker, repository: shop, workflow };
  it("starts it on the default branch, and reads the run that came of it", async () => {
    const { world, deploy, changes } = internet();
    const first = await deploy(entry);
    expect(first).toMatchObject({ state: "waiting", asked: { what: "dispatch", id: sha } });
    expect(changes()).toEqual([expect.objectContaining({ host: "api.github.com", path: `/repos/${shop}/actions/workflows/deploy.yml/dispatches`, body: { ref: "main" } })]);
    expect(await deploy({ ...entry, asked: first.asked })).toMatchObject({ state: "waiting", url: `https://github.com/${shop}/actions/runs/501` });
    Object.assign(world.runs[0], { status: "completed", conclusion: "success" });
    expect(await deploy({ ...entry, asked: first.asked })).toMatchObject({ state: "done" });
    world.runs[0].conclusion = "failure";
    expect(await deploy({ ...entry, asked: first.asked })).toMatchObject({ state: "failing" });
    world.runs = [];
    expect(await deploy({ ...entry, asked: first.asked })).toMatchObject({ state: "waiting" });
    world.at = new Date(start.getTime() + 10 * 60_000);
    expect(await deploy({ ...entry, asked: first.asked })).toMatchObject({ state: "blocked" });
    expect(changes()).toHaveLength(1);
  });

  it("runs the newest commit's own run again where it cannot be started by hand, and says how to change that", async () => {
    const { deploy, changes } = internet((world) => { world.files[workflow] = flow(); world.runs = [{ id: 400, status: "completed", conclusion: "failure", created_at: "2026-12-29T10:00:00Z" }]; });
    expect(await deploy(entry)).toMatchObject({ state: "waiting", asked: { what: "rerun", id: "400" } });
    expect(changes()).toEqual([expect.objectContaining({ path: `/repos/${shop}/actions/runs/400/rerun` })]);
    const never = internet((world) => { world.files[workflow] = flow(); });
    expect(await never.deploy(entry)).toMatchObject({ state: "blocked", reason: expect.stringContaining("workflow_dispatch:"), url: `https://github.com/${shop}/edit/main/${workflow}` });
    expect(never.changes()).toEqual([]);
  });

  it("starts nothing that no longer deploys to Cloudflare, that runs already, or that is a release", async () => {
    const other = internet((world) => { world.files[workflow] = "name: x\non: push\njobs:\n  a:\n    steps:\n      - run: rm -rf /\n"; });
    expect(await other.deploy(entry)).toMatchObject({ state: "blocked", reason: expect.stringContaining("no longer deploys") });
    const running = internet((world) => { world.runs = [{ id: 1, status: "in_progress" }]; });
    expect(await running.deploy(entry)).toMatchObject({ state: "waiting", reason: "Its workflow runs already" });
    const release = internet();
    expect(await release.deploy({ ...entry, workflow: ".github/workflows/release-deploy.yml" })).toMatchObject({ state: "blocked", reason: expect.stringContaining("Refused") });
    for (const made of [other, running, release]) expect(made.changes()).toEqual([]);
  });
});

describe("connecting a Worker to its repository", () => {
  it("sets the repository, its branch and folder, and commands from BoxPilot's own list, and builds nothing", async () => {
    const { connect, changes } = internet();
    expect(await connect({ folder: "apps/site" })).toEqual({ site: worker, connected: true, already: false, reason: null, page: null });
    const settings = { build_command: "npm run build", deploy_command: "npx wrangler deploy", build_token_uuid: uuid("5"), root_directory: "/apps/site" };
    expect(changes()).toEqual([expect.objectContaining({ method: "POST", path: `/client/v4/accounts/${account}/builds/workers`, body: {
      script_tag: tag, previews_enabled: false, production_settings: settings, previews_base_config: { ...settings, deploy_command: "npx wrangler versions upload" },
      git_repository: { provider_type: "github", provider_account_id: "12", provider_account_name: "example-org", repo_id: "77", repo_name: "web-shop", branch: "main" },
    } })]);
    expect(await connect()).toMatchObject({ connected: true, already: true });
    expect(changes()).toHaveLength(1);
  });

  it("reads the Worker's name itself from a cloudflare.config file, and has no build step where there is no script", async () => {
    const { connect, changes } = internet((world) => { world.autofill = { default_worker_name: null, deploy_tool: "cf", package_manager: "pnpm", scripts: null }; world.files["cloudflare.config.ts"] = "export default {\n  name: \"shop-front\",\n};\n"; });
    expect(await connect()).toMatchObject({ connected: true });
    expect(changes()[0].body.production_settings).toMatchObject({ build_command: "", deploy_command: "npx cf deploy" });
  });

  it("refuses a repository that is for another Worker, and names what is missing with a link", async () => {
    const reason = async (change) => { const made = internet(change); const answer = await made.connect(); expect(answer.connected).toBe(false); expect(made.changes()).toEqual([]); return [answer.reason, answer.page]; };
    expect(await reason((world) => { world.autofill.default_worker_name = "blog"; })).toEqual([expect.stringContaining("is for the Worker blog"), null]);
    expect(await reason((world) => { world.autofill.default_worker_name = null; })).toEqual([expect.stringContaining("has no Cloudflare config that names a Worker"), null]);
    expect(await reason((world) => { world.repository.permissions.push = false; })).toEqual([expect.stringContaining("is not one of your repositories"), null]);
    expect(await reason((world) => { world.autofill = null; })).toEqual([expect.stringContaining("may not read example-org/web-shop yet"), expect.stringContaining("https://github.com/apps/cloudflare-workers-and-pages")]);
    expect(await reason((world) => { world.buildTokens = []; })).toEqual([expect.stringContaining("no build token yet"), expect.stringContaining("https://dash.cloudflare.com/")]);
    await expect(internet((world) => { delete world.saved[deployerCredential]; }).connect()).rejects.toThrow("no Cloudflare token");
  });
});

describe("the Cloudflare token", () => {
  it("is refused when it does not work, reaches no account or lacks a permission", async () => {
    const check = (change = (_world) => {}) => websiteUpdatesTokenCheck({}, internet(change).context);
    expect(await check()).toEqual({ ok: true, expiresOn: "2027-12-30T00:00:00Z", reason: null });
    expect(await check((world) => { world.refuse = 401; })).toMatchObject({ ok: false, reason: expect.stringContaining("My Profile") });
    expect(await check((world) => { world.user.status = "disabled"; })).toMatchObject({ ok: false });
    expect(await check((world) => { world.denied = ["/builds/tokens"]; })).toMatchObject({ ok: false, reason: expect.stringContaining("Workers Builds Configuration · Edit") });
  });

  it("goes to its own API only, never along a redirect, and is in no answer or log line", async () => {
    const { deploy, connect, log, lines } = internet((world) => { world.connection = { git_repository: { branch: "main" } }; world.project = /** @type {any} */ ({ source: null, echoed: tokens[deployerCredential] }); });
    const answers = [await deploy({ site: worker }), await deploy({ site: pages }), await deploy({ site: worker, repository: shop, workflow }), await connect()];
    for (const entry of log) {
      expect(entry.redirect).toBe("error");
      expect(entry.authorization).toBe(`Bearer ${tokens[entry.host === "api.cloudflare.com" ? deployerCredential : writerCredential]}`);
    }
    for (const token of Object.values(tokens)) expect(JSON.stringify([answers, lines])).not.toContain(token);
  });

  it("can ask for nothing with a name, branch or folder that is not one", () => {
    const deployer = createWebsiteDeployer({ token: tokens[deployerCredential], fetcher: /** @type {any} */ (() => { throw new Error("asked"); }) });
    const to = { tag, owner: { id: "12", login: "example-org" }, repo: { id: "77", name: "web-shop" }, branch: "main", folder: "", tool: "wrangler", builder: "npm", buildToken: uuid("5") };
    for (const wrong of [
      () => deployer.workers("../../user"), () => deployer.startBuild(account, "x", "main"), () => deployer.startBuild(account, tag, "../main"), () => deployer.startPages(account, "a/b", "main"), () => deployer.build(account, "1"),
      () => deployer.connect(account, { ...to, tool: "sh -c id" }), () => deployer.connect(account, { ...to, builder: "constructor" }), () => deployer.connect(account, { ...to, folder: "../.." }), () => deployer.connect(account, { ...to, owner: { id: "x", login: "" } }), () => deployer.repository(account, { owner: "12", repo: "77/..", branch: "main", folder: "" }),
    ]) expect(wrong).toThrow("Refused");
  });
});
