import { describe, expect, it } from "vitest";
import { hostOfRoute } from "../src/cloudflare/updates.mjs";
import { ecosystemsOf, packageListsIn } from "../src/github/updates.mjs";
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
    expect(repo("web-shop")).toMatchObject({ alerts: { count: 2, worst: "high", off: false, list: [{ number: 9, package: "express", severity: "high", fixedIn: "4.20.0", url: "https://github.com/example-org/web-shop/security/dependabot/9" }, { number: 7, package: "cookie", severity: "medium", fixedIn: "0.7.0" }] }, fixes: false, looked: { ok: true, at: "2026-12-23T08:10:00.000Z" }, config: { ecosystems: ["npm", "github-actions"] }, head: { at: "2026-12-22T08:10:00.000Z" } });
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
    const run = await runUpdates({ ...tokens, fetcher, now: () => now });
    expect(run.github.repositories[0].pulls.map((pull) => pull.checks)).toEqual([null, null]);
  });

  it("sends only GET, reads no file but dependabot.yml, and returns no token", async () => {
    const { run, log } = await read();
    expect(log.every(({ method, body }) => method === "GET" && body === null)).toBe(true);
    expect([...new Set(log.map(({ url }) => url).filter((url) => url.includes("/contents/")).map((url) => url.split("/contents/")[1]))]).toEqual([".github/dependabot.yml"]);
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
    expect(run.cloudflare.others).toEqual(["old-experiment"]);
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
