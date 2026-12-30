import { describe, expect, it, vi } from "vitest";
import { sampleUpdates, sampleUpdatesFetch } from "../packages/audit/src/sample-updates.mjs";
import { createSourceUpdates, describeSources } from "./source-updates.mjs";
import { auditUpdates } from "./tasks/audit.mjs";

const start = new Date("2026-12-23T14:10:00.000Z");
const hours = (count) => count * 3600_000;

/** The real service over the real root task and the made-up account; the clock and the world can be changed. */
function setup({ change = (_world) => {}, saved = { github: true, cloudflare: true }, settings = { enabled: true, githubRepos: [] }, domains = [] } = {}) {
  const values = new Map();
  const state = { now: start, saved, writer: false, deployer: false, fail: /** @type {string | null} */ (null), world: sampleUpdates({ now: start }) };
  change(state.world);
  const store = { getSetting: (key, fallback) => values.get(key) ?? fallback, setSetting: vi.fn((key, value) => { values.set(key, structuredClone(value)); }) };
  const helper = { request: vi.fn(async (operation, parameters) => {
    if (operation === "audit.tokens.inspect") return { tokens: { github: { saved: state.saved.github }, cloudflare: { saved: state.saved.cloudflare } }, writer: { saved: state.writer }, deployer: { saved: state.deployer } };
    if (operation !== "audit.updates.collect") throw new Error(`unexpected ${operation}`);
    if (state.fail) throw new Error(state.fail);
    const credentials = { read: async (name) => (name.includes("github") ? state.saved.github && "demo-github-read-only-00000000" : name.includes("cloudflare") && state.saved.cloudflare && "demo-cloudflare-read-only-0000") || null };
    return auditUpdates(parameters, { credentials, fetcher: /** @type {any} */ (sampleUpdatesFetch({ world: state.world })), now: () => state.now, sleep: async () => {} });
  }) };
  const service = createSourceUpdates({ helper, store, settings: () => settings, domains: () => domains, now: () => state.now });
  const runs = () => helper.request.mock.calls.filter(([operation]) => operation === "audit.updates.collect");
  const described = async () => describeSources(await service.look(), state.now);
  return { state, service, store, runs, described, async row(name) { return (await described()).groups.flatMap((group) => group.rows).find((row) => row.name === name || row.name === `example-org/${name}`); } };
}

describe("the repositories' rows", () => {
  it("say what waits, how big it is and whether it merges by itself", async () => {
    const { service, row } = setup();
    await service.read();
    expect(await row("web-shop")).toMatchObject({ state: "behind", waiting: 2, alerts: 2, security: true, step: "major", reason: "The checks of 1 update fail", next: { by: "you" }, merges: false, setup: "look" });
    expect((await row("web-shop")).pulls.map((pull) => pull.step)).toEqual(["minor", "major"]);
    // Three patches in one pull request, a required check, auto-merge on and the workflow there.
    expect(await row("status-page")).toMatchObject({ state: "behind", waiting: 3, step: "patch", merges: true, next: { by: "itself", when: "once its checks pass", only: null }, setup: null });
  });

  it("say what becomes of each alert: fixed by an update that waits, waiting for one, or without a fix", async () => {
    const { service, row } = setup({ change: (world) => { world.alerts["example-org/web-shop"].push({ number: 11, state: "open", security_vulnerability: { severity: "low", package: { name: "left-pad" }, first_patched_version: null } }); } });
    await service.read();
    expect(await row("web-shop")).toMatchObject({ alerts: 3, alertsBy: { waiting: 1, fixable: 1, unfixed: 1 }, fixes: { on: false }, packages: [{ package: "express" }, { package: "cookie" }, { package: "left-pad", unfixed: 1, fixedIn: null }] });
    expect(await row("status-page")).toMatchObject({ alerts: 0, alertsBy: { waiting: 0, fixable: 0, unfixed: 0 }, fixes: { on: true } });
  });

  it("say why nothing fixes the alerts of a repository with no update waiting", async () => {
    const reason = async (fixes) => {
      const { service, row } = setup({ change: (world) => { world.pulls["example-org/web-shop"] = []; if (fixes) world.fixes["example-org/web-shop"] = fixes; else delete world.fixes["example-org/web-shop"]; delete world.details["example-org/web-shop"].security_and_analysis; } });
      await service.read();
      return (await row("web-shop")).reason;
    };
    expect(await reason({ enabled: false, paused: false })).toBe("GitHub's security updates are off here, so nothing fixes these alerts");
    expect(await reason({ enabled: true, paused: true })).toBe("Dependabot paused its updates here, because nobody merged one for a long time");
    expect(await reason({ enabled: true, paused: false })).toBe("Dependabot made no update for these alerts");
    expect(await reason(null)).toBe("No update fixes these alerts yet");
  });

  it("still show a read that an older version kept", async () => {
    const { service, store, row, described } = setup();
    await service.read();
    const old = store.getSetting("sourceUpdates", null);
    for (const repository of old.github.data.repositories.filter((entry) => !entry.skipped)) { repository.alerts = { count: 2, worst: "high", off: false, list: [{ number: 9, package: "express" }] }; repository.fixes = true; delete repository.workers; delete repository.deploys; delete repository.folders; }
    old.cloudflare.data.others = ["old-experiment"];
    for (const site of old.cloudflare.data.sites) { delete site.status; delete site.connected; }
    store.setSetting("sourceUpdates", old);
    expect(await row("web-shop")).toMatchObject({ alerts: 2, packages: [], fixes: null });
    expect(await row("shop.example")).toMatchObject({ state: "unknown", reason: "BoxPilot does not know its repository", down: false });
    expect((await described()).groups[1].unwatched).toEqual([{ id: "old-experiment", name: "old-experiment", why: "a Worker with no hostname" }]);
  });

  it("lose an update as soon as it is merged, and name the ones a run may take", async () => {
    const { service, row } = setup();
    await service.read();
    expect(service.waiting().map((pull) => [pull.repository, pull.number, pull.step, pull.checks])).toEqual([["example-org/web-shop", 41, "minor", "passing"], ["example-org/web-shop", 42, "major", "failing"], ["example-org/status-page", 12, "patch", "pending"]]);
    service.settled([{ repository: "Example-Org/web-shop", number: 41 }, { repository: "example-org/web-shop", number: 12 }]);
    expect((await row("web-shop")).pulls.map((pull) => pull.number)).toEqual([42]);
    expect((await row("status-page")).pulls).toHaveLength(1);
    expect([service.maySet("example-org/home-scripts"), service.maySet("example-org/old-site"), service.maySet("example-org/other")]).toEqual([true, false, false]);
  });

  it("say up to date only where Dependabot looks at everything and looked lately", async () => {
    const { service, row, state } = setup();
    await service.read();
    expect(await row("recipes")).toMatchObject({ state: "current", lookedAt: "2026-12-23T07:10:00.000Z" });
    expect(await row("home-scripts")).toMatchObject({ state: "unknown", reason: "Nothing looks for new versions here", setup: "look", private: true });
    const again = async (change) => { state.world = sampleUpdates({ now: start }); change(state.world); await service.read(); return row("recipes"); };
    expect(await again((world) => { world.trees["example-org/recipes"].push("Dockerfile"); })).toMatchObject({ state: "unknown", reason: "Nothing looks at its docker packages", setup: "look" });
    expect(await again((world) => { world.dynamic["example-org/recipes"] = []; })).toMatchObject({ state: "unknown", reason: "Dependabot has not looked here yet" });
    expect(await again((world) => { world.dynamic["example-org/recipes"][1].conclusion = "failure"; })).toMatchObject({ state: "unknown", reason: "Dependabot's last look failed", problemUrl: expect.stringContaining("/actions/runs/") });
    expect(await again((world) => { world.dynamic["example-org/recipes"][1].created_at = "2026-12-01T07:00:00.000Z"; })).toMatchObject({ state: "unknown", reason: "Dependabot has not looked here for more than a week" });
    expect(await again((world) => { world.denied = ["actions"]; })).toMatchObject({ state: "unknown", reason: "The token may not read when Dependabot last looked" });
  });

  it("name apart what has nothing to update, with why", async () => {
    const { service, described } = setup();
    await service.read();
    expect((await described()).groups[0].unwatched.map((entry) => [entry.name, entry.why])).toEqual([["example-org/notes", "nothing in it has versions"], ["example-org/old-site", "archived"], ["example-org/borrowed", "a fork"]]);
  });

  it("count each permission the token lacks once", async () => {
    const { service, described } = setup({ change: (world) => { world.denied = ["contents", "pulls", "pages"]; } });
    await service.read();
    const [repositories, websites] = (await described()).groups;
    expect(repositories.lacks.map((entry) => entry.permission).sort()).toEqual(["Contents · Read", "Pull requests · Read"]);
    expect(websites.lacks).toEqual([{ permission: "Account · Cloudflare Pages · Read", count: 1 }]);
  });
});

describe("the websites' rows", () => {
  it("compare what is live with the repository, and pass on what waits there", async () => {
    const { service, row } = setup();
    await service.read();
    expect(await row("recipes.example")).toMatchObject({ state: "current", repository: "example-org/recipes", repositoryBy: "cloudflare", served: "Pages project recipes" });
    expect(await row("shop.example")).toMatchObject({ state: "unknown", repository: null, reason: "It was deployed from a computer, so Cloudflare does not know its repository", suggested: [{ repository: "example-org/web-shop", path: "scripts/deploy.sh" }] });
    expect(service.link([{ site: "worker:a1b2c3d4e5f60718293a4b5c6d7e8f90:shop-front", repository: "example-org/web-shop" }], "o1")).toBe(true);
    expect(await row("shop.example")).toMatchObject({ state: "behind", repositoryBy: "you", reason: "2 updates wait in its repository", security: true });
  });

  it("are behind when a commit from more than an hour ago is not live", async () => {
    const late = setup({ change: (world) => { world.branches["example-org/recipes"].commit = { sha: "9".repeat(40), commit: { committer: { date: "2026-12-23T12:00:00.000Z" } } }; } });
    await late.service.read();
    expect(await late.row("recipes.example")).toMatchObject({ state: "behind", reason: "The newest commit on main is not live" });
    const justNow = setup({ change: (world) => { world.branches["example-org/recipes"].commit = { sha: "9".repeat(40), commit: { committer: { date: "2026-12-23T14:00:00.000Z" } } }; } });
    await justNow.service.read();
    expect(await justNow.row("recipes.example")).toMatchObject({ state: "current" });
    // A Worker has no commit to compare, only when it was deployed.
    const worker = setup({ change: (world) => { world.repos.push({ ...world.repos[4], full_name: "example-org/blog-api" }); world.branches["example-org/blog-api"] = world.branches["example-org/notes"]; world.trees["example-org/blog-api"] = ["index.js"]; } });
    await worker.service.read();
    expect(await worker.row("blog.example")).toMatchObject({ state: "behind", repositoryBy: "name", reason: "The newest commit on main is not live" });
  });

  it("say when nothing answers at the address, with the error, before anything else", async () => {
    const { service, row } = setup({ change: (world) => { world.answers["recipes.example"] = 522; world.answers["blog.example"] = 404; } });
    await service.read();
    expect(await row("recipes.example")).toMatchObject({ state: "unknown", down: true, reason: "Nothing answers at this address (error 522)" });
    // An address that asks for a sign-in or has no front page is in use.
    expect(await row("blog.example")).toMatchObject({ down: false });
  });

  it("take a repository from the config that names the Worker, compare its own folder, and leave two of them to the owner", async () => {
    const named = (world, name) => { world.trees[`example-org/${name}`].push("site/wrangler.jsonc"); (world.files[`example-org/${name}`] ??= {})["site/wrangler.jsonc"] = "{ \"name\": \"blog-api\" }"; };
    const newest = (date) => (world) => { named(world, "notes"); world.commits["example-org/notes"] = { site: { sha: "8".repeat(40), commit: { committer: { date } } } }; world.branches["example-org/notes"].commit = { sha: "9".repeat(40), commit: { committer: { date: "2026-12-23T01:00:00.000Z" } } }; };
    const old = setup({ change: newest("2026-10-01T00:00:00.000Z") });
    await old.service.read();
    // The repository has a newer commit, and none in the website's folder.
    expect(await old.row("blog.example")).toMatchObject({ state: "current", repository: "example-org/notes", folder: "site", repositoryBy: "config", connectable: true });
    const late = setup({ change: newest("2026-12-22T00:00:00.000Z") });
    await late.service.read();
    expect(await late.row("blog.example")).toMatchObject({ state: "behind", unlive: true });
    const two = setup({ change: (world) => { named(world, "notes"); named(world, "home-scripts"); } });
    await two.service.read();
    expect(await two.row("blog.example")).toMatchObject({ state: "unknown", repository: null, suggested: [{ repository: "example-org/home-scripts", folder: "site" }, { repository: "example-org/notes", folder: "site" }] });
  });

  it("name the way its newest commit gets live, and only one that is plain", async () => {
    const id = "worker:a1b2c3d4e5f60718293a4b5c6d7e8f90:blog-api";
    const deploy = "name: Deploy\non:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    steps:\n      - run: npx wrangler deploy\n";
    const way = async (change) => {
      const { service, row } = setup({ change: (world) => { world.trees["example-org/notes"].push("wrangler.toml"); world.files["example-org/notes"] = { "wrangler.toml": "name = \"blog-api\"\n" }; change(world); } });
      await service.read();
      const found = service.site(id);
      expect((await row("blog.example")).deploys).toBe(found.way);
      return found;
    };
    const flow = (path) => (world) => { world.trees["example-org/notes"].push(path); world.files["example-org/notes"][path] = deploy; };
    expect(await way(() => {})).toMatchObject({ way: null, connectable: true, folder: "", tool: "wrangler", repository: "example-org/notes" });
    expect(await way((world) => { world.builds["2".repeat(32)] = { git_repository: { provider_type: "github", provider_account_name: "example-org", repo_name: "notes", branch: "main" } }; })).toMatchObject({ way: "build", connectable: false });
    expect(await way(flow(".github/workflows/deploy.yml"))).toMatchObject({ way: "workflow", workflow: ".github/workflows/deploy.yml" });
    // Two workflows, or two Workers in the repository: it is not known which one this website needs.
    expect(await way((world) => { flow(".github/workflows/deploy.yml")(world); flow(".github/workflows/deploy-api.yml")(world); })).toMatchObject({ way: null });
    expect(await way((world) => { flow(".github/workflows/deploy.yml")(world); world.trees["example-org/notes"].push("two/wrangler.toml"); world.files["example-org/notes"]["two/wrangler.toml"] = "name = \"other\"\n"; })).toMatchObject({ way: null });
  });

  it("name the domains with no website, except where a name under one has one", async () => {
    const { service, described } = setup({ domains: ["parked.example", "shop.example", "pages.example"], change: (world) => { world.cloudflare.domains.push({ hostname: "a.pages.example", service: "blog-api" }); } });
    await service.read();
    expect((await described()).groups[1].unused).toEqual([{ name: "parked.example", page: "https://dash.cloudflare.com/a1b2c3d4e5f60718293a4b5c6d7e8f90/parked.example" }]);
  });

  it("leave out a site the owner says has no repository, and take only what is on the list", async () => {
    const { service, row, described } = setup();
    await service.read();
    const site = "worker:a1b2c3d4e5f60718293a4b5c6d7e8f90:blog-api";
    expect(service.link([{ site, repository: "none" }], "o1")).toBe(true);
    expect(await row("blog.example")).toBeUndefined();
    expect((await described()).groups[1].unwatched.map((entry) => entry.name)).toEqual(["blog.example", "old-experiment"]);
    expect(service.link([{ site, repository: null }], "o1")).toBe(true);
    expect(await row("blog.example")).toMatchObject({ state: "unknown" });
    expect(service.link([{ site, repository: "example-org/web-shop" }, { site: "worker:other", repository: "example-org/web-shop" }], "o1")).toBe(false);
    expect(service.link([{ site, repository: "../../etc" }], "o1")).toBe(false);
    expect(service.link([{ site, repository: "example-org/web-shop", folder: "../x" }], "o1")).toBe(false);
    // One that may not be saved leaves the others unsaved too.
    expect(await row("blog.example")).toMatchObject({ repository: null });
    expect(service.link([{ site, repository: "example-org/web-shop", folder: "site" }], "o1")).toBe(true);
    expect(await row("blog.example")).toMatchObject({ repository: "example-org/web-shop", folder: "site", repositoryBy: "you" });
  });
});

describe("reading them", () => {
  it("keeps what was behind when a source fails, and stops saying up to date", async () => {
    const { service, row, state } = setup();
    await service.read();
    state.fail = "GitHub is\n away";
    state.now = new Date(start.getTime() + hours(6));
    await service.read();
    expect(await row("web-shop")).toMatchObject({ state: "behind", waiting: 2 });
    expect(await row("recipes")).toMatchObject({ state: "unknown", reason: "GitHub could not be read: GitHub is away" });
    expect(await row("recipes.example")).toMatchObject({ state: "unknown", reason: "Cloudflare could not be read: GitHub is away" });
  });

  it("reads every six hours, a failed source after one, and nothing while the audit is off or has no token", async () => {
    const { service, runs, state } = setup();
    await service.tick();
    state.now = new Date(start.getTime() + hours(5));
    await service.tick();
    expect(runs()).toHaveLength(1);
    state.now = new Date(start.getTime() + hours(6));
    state.fail = "timed out";
    await service.tick();
    await service.tick();
    expect(runs()).toHaveLength(2);
    state.now = new Date(start.getTime() + hours(7));
    await service.tick();
    expect(runs()).toHaveLength(3);
    const off = setup({ settings: { enabled: false, githubRepos: [] } });
    await off.service.tick();
    const none = setup({ saved: { github: false, cloudflare: false } });
    await none.service.tick();
    expect([...off.runs(), ...none.runs()]).toEqual([]);
    expect(await none.described()).toMatchObject({ groups: [], connect: ["github", "cloudflare"] });
  });

  it("starts one read for a press, says it is running, and not another within the minute", async () => {
    const { service, runs, state } = setup();
    expect((await service.look({ refresh: true })).running).toBe(true);
    await service.look({ refresh: true });
    await service.read();
    expect((await service.look({ refresh: true })).running).toBe(false);
    expect(runs()).toHaveLength(1);
    state.now = new Date(start.getTime() + 61_000);
    await service.look({ refresh: true });
    expect(runs()).toHaveLength(2);
  });

  it("asks only for the repositories the audit is limited to, and forgets a source whose token is gone", async () => {
    const { service, runs, state, described } = setup({ settings: { enabled: true, githubRepos: ["example-org/recipes"] } });
    await service.read();
    expect(runs()[0][1]).toEqual({ githubRepos: ["example-org/recipes"], folders: [], settled: [] });
    expect((await described()).groups[0].rows.map((row) => row.name)).toEqual(["example-org/recipes"]);
    state.saved = { github: false, cloudflare: true };
    expect((await described()).groups.map((group) => group.id)).toEqual(["websites"]);
  });

  it("does not look a Worker up in the repositories again within the week, and passes on the folder the owner chose", async () => {
    const { service, runs, state, row } = setup();
    await service.read();
    service.link([{ site: "worker:a1b2c3d4e5f60718293a4b5c6d7e8f90:shop-front", repository: "example-org/web-shop", folder: "site" }], "o1");
    await service.read();
    expect(runs()[1][1]).toEqual({ githubRepos: [], folders: [{ repository: "example-org/web-shop", folder: "site" }], settled: ["shop-front", "blog-api"] });
    expect((await row("blog.example")).suggested).toEqual([]);
    state.now = new Date(start.getTime() + hours(8 * 24));
    await service.read();
    expect(runs()[2][1].settled).toEqual(["shop-front"]);
  });

  it("knows whether the two tokens that may change something are saved", async () => {
    const { service, state, described } = setup();
    expect([await service.writer(), await service.deployer()]).toEqual([false, false]);
    Object.assign(state, { writer: true, deployer: true });
    expect([await service.writer(), await service.deployer()]).toEqual([true, true]);
    expect(await described()).toMatchObject({ writer: true, deployer: true });
  });

  it("shows what a finished job changed before the next read, and reads again soon after security updates were turned on", async () => {
    const { service, row, runs, state } = setup({ change: (world) => { world.pulls["example-org/web-shop"] = []; world.branches["example-org/recipes"].commit = { sha: "9".repeat(40), commit: { committer: { date: "2026-12-23T12:00:00.000Z" } } }; } });
    await service.tick();
    expect(await row("recipes.example")).toMatchObject({ unlive: true });
    service.sitesDeployed(["pages:a1b2c3d4e5f60718293a4b5c6d7e8f90:recipes"]);
    const [blog, front] = ["blog-api", "shop-front"].map((name) => `worker:a1b2c3d4e5f60718293a4b5c6d7e8f90:${name}`);
    service.sitesConnected([{ site: blog, connected: true, reason: null, page: null }, { site: front, connected: false, reason: "Cloudflare may not read it yet", page: "https://github.com/apps/x" }], [{ site: blog, repository: "example-org/notes" }, { site: front, repository: "example-org/web-shop" }]);
    expect(await row("shop.example")).toMatchObject({ connected: false, problem: { reason: "Cloudflare may not read it yet", page: "https://github.com/apps/x" } });
    expect(await row("blog.example")).toMatchObject({ problem: null });
    service.sitesConnected([{ site: front, connected: true, reason: null, page: null }], [{ site: front, repository: "example-org/web-shop" }]);
    expect(await row("shop.example")).toMatchObject({ connected: true, problem: null });
    expect(await row("recipes.example")).toMatchObject({ unlive: false });
    expect(await row("blog.example")).toMatchObject({ connected: true, repository: "example-org/notes", repositoryBy: "cloudflare", deploys: "build" });
    service.securityOn([{ repository: "example-org/web-shop", on: true, paused: false, reason: null }, { repository: "example-org/home-scripts", on: false, paused: false, reason: "The token may not change this repository" }]);
    expect(await row("home-scripts")).toMatchObject({ problem: { reason: "The token may not change this repository" }, fixes: { on: false } });
    expect(await row("web-shop")).toMatchObject({ fixes: { on: true }, reason: "Dependabot is making the updates: its security updates were just turned on" });
    await service.tick();
    expect(runs()).toHaveLength(1);
    state.now = new Date(start.getTime() + 21 * 60_000);
    await service.tick();
    await service.tick();
    expect(runs()).toHaveLength(2);
  });

  it("says in one row that nothing was read yet", async () => {
    const { described } = setup();
    expect((await described()).groups.map((group) => group.rows.map((row) => [row.state, row.reason]))).toEqual([[["unknown", "GitHub has not been read yet"]], [["unknown", "Cloudflare has not been read yet"]]]);
  });
});
