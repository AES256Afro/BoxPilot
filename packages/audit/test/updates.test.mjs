import { describe, expect, it } from "vitest";
import { hostOfRoute } from "../src/cloudflare/updates.mjs";
import { nextQuery } from "../src/github/client.mjs";
import { deployOf, ecosystemsOf, packageListsIn, workerOf } from "../src/github/updates.mjs";
import { runUpdates } from "../src/index.mjs";
import { sampleUpdates, sampleUpdatesFetch } from "../src/sample-updates.mjs";

const now = new Date("2026-12-23T14:10:00.000Z");
const tokens = { cloudflareToken: "cf-sample-token-0123456789abcdef", githubToken: "github_pat_sample_0123456789abcdef" };
async function read({ change = (_world) => {}, ...options } = {}) {
  const world = sampleUpdates({ now });
  change(world);
  const log = [];
  const run = await runUpdates({ ...tokens, fetcher: /** @type {any} */ (sampleUpdatesFetch({ world, log })), now: () => now, sleep: async () => {}, ...options });
  return { run, log, repo: (name) => run.github.repositories.find((entry) => entry.name === `example-org/${name}`) };
}

describe("reading what waits in the repositories", () => {
  it("keeps Dependabot's pull requests with their step and whether their checks pass, and nobody else's", async () => {
    const { repo } = await read();
    expect(repo("web-shop").pulls.map(({ number, package: name, from, to, checks }) => [number, name, from, to, checks])).toEqual([[41, "express", "4.19.2", "4.21.0", "passing"], [42, "vite", "7.3.1", "8.0.0", "failing"]]);
    expect(repo("status-page").pulls[0]).toMatchObject({ package: null, count: 3, checks: "pending" });
    expect(repo("web-shop")).toMatchObject({ alerts: { count: 2, worst: "high", off: false, packages: [{ package: "express", severity: "high", count: 1, fixedIn: "4.20.0" }, { package: "cookie", severity: "medium", count: 1, fixedIn: "0.7.0" }] }, fixes: { on: false, paused: false }, looked: { ok: true, at: "2026-12-23T08:10:00.000Z" }, config: { ecosystems: ["npm", "github-actions"] }, head: { at: "2026-12-22T08:10:00.000Z" } });
  });

  it("knows what GitHub needs before it merges by itself, from either kind of branch rule", async () => {
    const { repo } = await read();
    expect(repo("status-page").merge).toEqual({ allowed: true, methods: ["merge", "squash"], checks: ["test"], workflow: ".github/workflows/dependabot-auto-merge.yml" });
    expect(repo("web-shop").merge).toMatchObject({ allowed: false, checks: ["test"], workflow: null });
  });

  it("asks nothing about an archived repository or a fork", async () => {
    const { repo, log } = await read();
    expect([repo("old-site").skipped, repo("borrowed").skipped]).toEqual(["archived", "fork"]);
    expect(log.some(({ url }) => /old-site|borrowed/.test(url))).toBe(false);
  });

  it("names the permission a read lacks, and never takes it as nothing there", async () => {
    const { repo } = await read({ change: (world) => { world.denied = ["contents", "pulls", "actions"]; } });
    expect(repo("web-shop")).toMatchObject({ pulls: null, lists: null, looked: null, head: null });
    expect([...new Set(repo("web-shop").problems.map((problem) => problem.permission))].sort()).toEqual(["Actions · Read", "Contents · Read", "Pull requests · Read"]);
  });

  it("reads an empty repository as one with nothing in it", async () => {
    const { repo } = await read({ change: (world) => { delete world.trees["example-org/notes"]; delete world.branches["example-org/notes"]; } });
    expect(repo("notes")).toMatchObject({ lists: [], head: null, problems: [] });
  });

  it("tells an update nothing checks from one whose checks were not read", async () => {
    const { repo } = await read({ change: (world) => { world.runs["example-org/web-shop"] = world.runs["example-org/web-shop"].slice(0, 2); } });
    expect(repo("web-shop").pulls.map((pull) => pull.checks)).toEqual(["passing", "none"]);
    const answers = /** @type {any} */ (sampleUpdatesFetch({ world: sampleUpdates({ now }) }));
    const fetcher = /** @type {any} */ (async (input, init) => (String(input).includes("head_sha=") ? new Response("{}", { status: 502 }) : answers(input, init)));
    const run = await runUpdates({ ...tokens, fetcher, now: () => now, sleep: async () => {} });
    expect(run.github.repositories[0].pulls.map((pull) => pull.checks)).toEqual([null, null]);
  });

  it("counts the alerts of one package together, with the version that ends them all", async () => {
    const alert = (severity, name, fixed, scope = "runtime") => ({ state: "open", dependency: { manifest_path: "package-lock.json", scope }, security_vulnerability: { severity, package: { name }, first_patched_version: fixed && { identifier: fixed } } });
    const { repo } = await read({ change: (world) => { world.alerts["example-org/web-shop"] = [alert("low", "tar", "6.2.1"), alert("medium", "undici", "7.0.0", "development"), alert("high", "tar", "7.5.11"), alert("high", "tar", "7.5.9"), alert("medium", "tar", null)]; } });
    expect(repo("web-shop").alerts).toEqual({ count: 5, worst: "high", off: false, packages: [
      { package: "tar", manifest: "package-lock.json", severity: "high", count: 4, unfixed: 1, fixedIn: "7.5.11", development: false },
      { package: "undici", manifest: "package-lock.json", severity: "medium", count: 1, unfixed: 0, fixedIn: "7.0.0", development: true },
    ] });
  });

  it("tells security updates that are off from ones Dependabot paused", async () => {
    const { repo } = await read({ change: (world) => { world.fixes["example-org/recipes"] = { enabled: true, paused: true }; delete world.fixes["example-org/notes"]; } });
    expect(["web-shop", "recipes", "status-page", "notes"].map((name) => repo(name).fixes)).toEqual([{ on: false, paused: false }, { on: true, paused: true }, { on: true, paused: false }, null]);
  });

  it("says when an update fails only the checks its default branch fails too", async () => {
    const onMain = (workflow, conclusion) => (world) => { world.runs["example-org/web-shop"].push({ workflow_id: workflow, head_sha: "e".repeat(40), status: "completed", conclusion }); };
    const fails = async (change) => (await read({ change })).repo("web-shop").pulls.map((pull) => pull.failsAnyway);
    expect(await fails(onMain(1, "failure"))).toEqual([false, true]);
    expect(await fails(onMain(2, "failure"))).toEqual([false, false]);
    expect(await fails(onMain(1, "success"))).toEqual([false, false]);
  });

  it("follows GitHub's own link to the next hundred, and no other", () => {
    const link = (url) => `<${url}>; rel="next"`;
    expect(nextQuery(link("https://api.github.com/repositories/123/dependabot/alerts?state=open&per_page=100&after=Y3Vy"), "/repos/example-org/web-shop/dependabot/alerts")).toMatchObject({ after: "Y3Vy" });
    expect(nextQuery(link("https://api.github.com/repositories/123/pulls?page=2"), "/repos/example-org/web-shop/dependabot/alerts")).toBeNull();
    expect(nextQuery(link("https://api.example/repositories/123/dependabot/alerts?page=2"), "/repos/example-org/web-shop/dependabot/alerts")).toBeNull();
  });

  it("asks with the second token only what the first may not read", async () => {
    const second = "github_pat_second_0123456789abcdef";
    const answers = /** @type {any} */ (sampleUpdatesFetch({ world: sampleUpdates({ now }) }));
    const asked = [];
    const fetcher = /** @type {any} */ (async (input, init) => {
      const url = String(input);
      if (!url.startsWith("https://api.github.com")) return answers(input, init);
      const first = init.headers.Authorization === `Bearer ${tokens.githubToken}`;
      asked.push([first ? "first" : "second", init.method, new URL(url).pathname]);
      return first && url.includes("/actions/runs") ? new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: 403 }) : answers(input, init);
    });
    const run = await runUpdates({ ...tokens, githubSecond: second, fetcher, now: () => now, sleep: async () => {} });
    expect(run.github.repositories[0].pulls.map((pull) => pull.checks)).toEqual(["passing", "failing"]);
    expect(asked.every(([, method]) => method === "GET")).toBe(true);
    expect(asked.filter(([token, , path]) => token === "second" && !/\/actions\/runs$|^\/search\/code$|automated-security-fixes$/.test(path))).toEqual([]);
    expect(JSON.stringify(run)).not.toContain(second);
  });

  it("sends only GET, reads no file but dependabot.yml and what says how a website is deployed, and returns no token", async () => {
    const { run, log } = await read({ change: (world) => { world.trees["example-org/web-shop"].push("site/wrangler.jsonc", "site/.env", "src/app.js", ".github/workflows/deploy.yml"); world.files["example-org/web-shop"]["site/wrangler.jsonc"] = "{ \"name\": \"shop-front\" }"; } });
    expect(log.every(({ method, body }) => method === "GET" && body === null)).toBe(true);
    expect([...new Set(log.map(({ url }) => url).filter((url) => url.includes("/contents/")).map((url) => url.split("/contents/")[1]))]).toEqual([".github/dependabot.yml", "site/wrangler.jsonc", ".github/workflows/deploy.yml"]);
    for (const token of Object.values(tokens)) expect(JSON.stringify(run)).not.toContain(token);
  });

  it("keeps one source's failure to itself", async () => {
    const answers = /** @type {any} */ (sampleUpdatesFetch({ world: sampleUpdates({ now }) }));
    const run = await runUpdates({ ...tokens, now: () => now, sleep: async () => {}, fetcher: /** @type {any} */ (async (input, init) => (String(input).includes("api.github.com") ? new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }) : answers(input, init))) });
    expect(run.github).toMatchObject({ ok: false, message: expect.stringContaining("did not accept the token"), repositories: [] });
    expect(run.cloudflare.ok).toBe(true);
    expect((await runUpdates({ now: () => now }))).toMatchObject({ github: null, cloudflare: null });
  });
});

describe("reading the websites", () => {
  it("lists what has a hostname with its last deployment, and Pages with its repository and commit", async () => {
    const { run } = await read();
    expect(run.cloudflare.sites.map(({ name, kind, hostnames, repository }) => [name, kind, hostnames, repository])).toEqual([["shop-front", "worker", ["shop.example"], null], ["blog-api", "worker", ["blog.example"], null], ["recipes", "pages", ["recipes.example", "recipes.pages.dev"], "example-org/recipes"]]);
    expect(run.cloudflare.sites[0].deployedAt).toBe("2026-12-22T09:10:00.000Z");
    expect(run.cloudflare.sites[2]).toMatchObject({ commit: "1".repeat(40), branch: "main" });
    expect(run.cloudflare.others).toEqual([{ name: "old-experiment", part: false }]);
  });

  it("knows a Worker's repository when Cloudflare builds it, when nobody connected it, and when the token may not ask", async () => {
    const connection = { git_repository: { provider_type: "github", provider_account_name: "example-org", repo_name: "web-shop", branch: "main" } };
    const front = async (options) => (await read(options)).run.cloudflare.sites[0];
    expect(await front({ change: (world) => { world.builds["1".repeat(32)] = connection; } })).toMatchObject({ connected: true, repository: "example-org/web-shop", branch: "main" });
    expect(await front({})).toMatchObject({ connected: false, repository: null });
    expect(await front({ change: (world) => { world.denied = ["builds"]; } })).toMatchObject({ connected: null, repository: null });
  });

  it("asks each address whether it answers, without a token", async () => {
    const { run, log } = await read({ change: (world) => { world.answers["blog.example"] = 522; } });
    expect(run.cloudflare.sites.map(({ hostnames, status }) => [hostnames[0], status])).toEqual([["shop.example", 200], ["blog.example", 522], ["recipes.example", 200]]);
    expect(log.filter(({ url }) => !url.includes("://api."))).toHaveLength(3);
  });

  it("lists the domain's own name first, and no website for a route to a single file", async () => {
    const { run } = await read({ change: (world) => {
      const zone = world.cloudflare.zones[0].id;
      world.cloudflare.domains.push({ hostname: "a.shop.example", service: "shop-front" });
      world.cloudflare.routes[zone] = [...(world.cloudflare.routes[zone] ?? []), { pattern: "shop.example/sitemap.xml", script: "old-experiment" }];
    } });
    expect(run.cloudflare.sites[0].hostnames).toEqual(["shop.example", "a.shop.example"]);
    expect(run.cloudflare.others).toEqual([{ name: "old-experiment", part: true }]);
  });

  it("finds the repositories that name a Worker nothing else explains, and leaves the settled ones alone", async () => {
    const { run, log } = await read();
    // A note is no evidence, and a deploy script says more than a readme.
    expect(run.mentions).toEqual({ "shop-front": [{ repository: "example-org/web-shop", path: "scripts/deploy.sh" }], "blog-api": [] });
    expect(log.filter(({ url }) => url.includes("/search/code"))).toHaveLength(2);
    const settled = await read({ settled: ["shop-front", "blog-api"] });
    expect(settled.run.mentions).toEqual({});
    expect(settled.log.some(({ url }) => url.includes("/search/code"))).toBe(false);
  });

  it("reads the newest commit of each folder a website is built from", async () => {
    const { repo } = await read({ folders: { "example-org/web-shop": ["site"] }, change: (world) => { world.commits["example-org/web-shop"] = { site: { sha: "7".repeat(40), commit: { committer: { date: "2026-12-20T00:00:00Z" } } } }; } });
    expect(repo("web-shop").folders).toEqual({ site: { sha: "7".repeat(40), at: "2026-12-20T00:00:00Z" } });
  });

  it("names the Pages permission when the token lacks it, and still lists the Workers", async () => {
    const { run } = await read({ change: (world) => { world.denied = ["pages"]; } });
    expect(run.cloudflare.sites).toHaveLength(2);
    expect(run.cloudflare.problems).toEqual([expect.objectContaining({ permission: "Account · Cloudflare Pages · Read" })]);
  });

  it("takes the host out of a route", () => {
    expect(["blog.example/api/*", "*.shop.example/*", "https://shop.example/", "*/*", ""].map(hostOfRoute)).toEqual(["blog.example", "shop.example", "shop.example", null, null]);
  });
});

describe("the package lists in a tree", () => {
  const lists = (...paths) => Object.fromEntries(packageListsIn(paths).map(({ ecosystem, directories }) => [ecosystem, directories]));
  it("finds each kind where its files are, and a workspace only at its lock file", () => {
    expect(lists("package.json", "package-lock.json", "packages/a/package.json", "web/composer.json", "Dockerfile", "deploy/api.Dockerfile", "compose.yaml", ".github/workflows/ci.yml")).toEqual({ npm: ["/"], composer: ["/web"], docker: ["/", "/deploy"], "docker-compose": ["/"], "github-actions": ["/"] });
    expect(lists("a/package.json", "b/package.json")).toEqual({ npm: ["/a", "/b"] });
  });
  it("leaves out copies of other people's packages, and gives a folder to the tool that owns it", () => {
    expect(lists("node_modules/x/package.json", "vendor/y/composer.json", "test/fixtures/z/package.json", "README.md")).toEqual({});
    expect(lists("pyproject.toml", "uv.lock", "old/requirements.txt", "package.json", "bun.lock")).toEqual({ bun: ["/"], uv: ["/"], pip: ["/old"] });
  });
  it("reads the kinds a dependabot.yml names, and none from a comment", () => {
    expect(ecosystemsOf("version: 2\nupdates:\n  - package-ecosystem: npm\n  - package-ecosystem: \"docker\" # images\n  # - package-ecosystem: pip\n  - directory: /\n    'package-ecosystem': github-actions\n")).toEqual(["npm", "docker", "github-actions"]);
  });
});

describe("which Worker a file is for", () => {
  it("reads the name from each kind of config, and none where the file does not say plainly", () => {
    expect(workerOf("wrangler.toml", "name = \"shop-front\"\n[env.staging]\nname = \"shop-staging\"\n")).toEqual({ name: "shop-front", folder: "", tool: "wrangler" });
    expect(workerOf("site/wrangler.jsonc", "{\n  // \"name\": \"old\",\n  \"name\": \"shop-front\", /* one */\n  \"url\": \"https://shop.example\",\n}")).toEqual({ name: "shop-front", folder: "site", tool: "wrangler" });
    expect(workerOf("demo/cloudflare.config.ts", "export default defineConfig({\n  name: \"shop-demo\",\n});")).toEqual({ name: "shop-demo", folder: "demo", tool: "cf" });
    expect(workerOf("cloudflare.config.ts", "const a = { name: \"one\" };\nconst b = {\n  name: \"two\" };")).toBeNull();
    expect(workerOf("wrangler.json", "not json")).toBeNull();
    expect(workerOf("wrangler.toml", "name = \"../../accounts\"")).toBeNull();
  });
  it("takes a workflow only when it deploys to Cloudflare and runs for the default branch", () => {
    const flow = (on, step) => `name: Deploy\non:\n${on}\njobs:\n  deploy:\n    steps:\n      - run: ${step}\n`;
    const path = ".github/workflows/deploy.yml";
    expect(deployOf(path, flow("  push:\n    branches: [main]\n  workflow_dispatch:", "npx wrangler deploy"))).toEqual({ path, name: "Deploy", dispatch: true });
    expect(deployOf(path, flow("  push:\n    branches: [main]", "npx cf deploy"))).toEqual({ path, name: "Deploy", dispatch: false });
    expect(deployOf(path, flow("  push:\n    tags: [v*]", "npx wrangler deploy"))).toBeNull();
    expect(deployOf(path, flow("  pull_request:", "npx wrangler deploy"))).toBeNull();
    expect(deployOf(path, flow("  push:", "kubectl apply -f ."))).toBeNull();
    expect(deployOf(path, flow("  push:", "echo done # wrangler deploy"))).toBeNull();
  });
});
