import { describe, expect, it } from "vitest";
import { writerCredential } from "../repository-writer.mjs";
import { errorLines, repositorySecurityEnable, repositoryUpdatesMerge, repositoryUpdatesSetup, repositoryUpdatesSkip, repositoryUpdatesTokenCheck } from "./repository-updates.mjs";

/*
 * The root tasks against a made-up GitHub that keeps state: a merge closes the pull request, a
 * comment and a rerun are written down, and anything it does not know answers 404.
 */

const token = "github_pat_made_up_0123456789abcdef";
const start = new Date("2026-12-30T10:00:00.000Z");
const sha = (letter) => letter.repeat(40);
const shop = "example-org/web-shop";

function github(change = (_world) => {}) {
  const pull = (number, more = {}) => ({ number, title: `Bump thing${number} from 1.0.0 to 1.0.1`, state: "open", merged: false, draft: false, mergeable: true, mergeable_state: "clean", user: { login: "dependabot[bot]", type: "Bot" }, updated_at: "2026-12-28T10:00:00.000Z", head: { ref: `dependabot/npm/thing${number}`, sha: sha("a"), repo: { full_name: shop } }, base: { ref: "main", repo: { default_branch: "main" } }, ...more });
  const byDependabot = (letter = "a") => ({ sha: sha(letter), author: { login: "dependabot[bot]" }, committer: { login: "web-flow" }, commit: { verification: { verified: true } } });
  const world = {
    pulls: { 1: pull(1) }, pull, byDependabot, commits: {}, files: {}, tree: ["package.json", "package-lock.json"], config: null, denied: [], limited: false, refuse: null, me: { login: "alex" },
    runs: [{ id: 900, workflow_id: 7, name: "CI", status: "completed", conclusion: "success", html_url: "https://github.com/example-org/web-shop/actions/runs/900" }],
    // The default branch's own runs, a failed job's log, and where GitHub says that log is kept.
    baseRuns: [], log: "2026-12-30T09:00:00.0000000Z ##[group]Run npm test\n2026-12-30T09:00:00.0000000Z ##[endgroup]\n2026-12-30T09:00:01.0000000Z \u001b[31mAssertionError: expected 2 to be 3\u001b[39m\n2026-12-30T09:00:01.0000000Z ##[error]Process completed with exit code 1.\n", logAt: "https://productionresults.blob.core.windows.net/logs/1?sig=made-up",
    fixes: null, off: true, staysPaused: false, staysOff: false,
    jobs: [{ id: 31, html_url: "https://github.com/example-org/web-shop/actions/runs/900/job/31", name: "build", status: "completed", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }],
    baseAt: "2026-12-01T10:00:00.000Z", headAt: "2026-12-28T10:00:00.000Z", settings: { default_branch: "main", allow_merge_commit: false, allow_squash_merge: true }, opened: [], headers: { "github-authentication-token-expiration": "2027-03-30 10:00:00 UTC" },
  };
  change(world);
  const log = [];
  const json = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...world.headers, ...headers } });
  const fetcher = /** @type {any} */ (async (input, init) => {
    const url = new URL(input);
    const path = url.pathname;
    log.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect, host: url.host, authorization: init.headers?.Authorization ?? null });
    if (url.host !== "api.github.com") return new Response(world.log);
    if (world.refuse) return json({ message: "Bad credentials" }, world.refuse);
    if (world.limited) return json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" });
    if (world.denied.some((entry) => `${init.method} ${path}`.includes(entry))) return json({ message: "Resource not accessible by personal access token" }, 403);
    if (path === "/user") return json(world.me);
    const at = path.replace(`/repos/${shop}`, "");
    if (at === path) return json({ message: "Not Found" }, 404);
    const [, number, what] = /^\/(?:pulls|issues)\/(\d+)(?:\/(\w+))?$/.exec(at) ?? [];
    const found = number && world.pulls[number];
    if (init.method === "GET") {
      if (at === "") return json(world.settings);
      if (found) return json(what === "files" ? world.files[number] ?? [] : what === "commits" ? world.commits[number] ?? [{ ...byDependabot(), sha: found.head.sha }] : found);
      if (at === "/actions/runs") return json({ workflow_runs: url.searchParams.get("head_sha") === sha("b") ? world.baseRuns : world.runs });
      if (at === "/actions/jobs/31/logs") return new Response(null, { status: 302, headers: { location: world.logAt } });
      if (at === "/automated-security-fixes") return world.off ? json({ message: "Not Found" }, 404) : json(world.fixes);
      if (/^\/actions\/runs\/\d+\/jobs$/.test(at)) return json({ jobs: world.jobs });
      if (at === "/branches/main") return json({ commit: { sha: sha("b"), commit: { committer: { date: world.baseAt } } } });
      if (at.startsWith("/commits/")) return json({ commit: { committer: { date: world.headAt } } });
      if (at.startsWith("/git/trees/")) return json({ tree: world.tree.map((entry) => ({ path: entry })) });
      if (at.startsWith("/contents/") && world.config) return json({ sha: sha("c"), content: Buffer.from(world.config).toString("base64") });
      if (at === "/pulls") return json(world.opened);
    }
    if (init.method === "PUT" && what === "merge" && found) {
      if (JSON.parse(init.body).sha !== found.head.sha) return json({ message: "Head branch was modified" }, 409);
      Object.assign(found, { merged: true, state: "closed" });
      return json({ merged: true });
    }
    if (init.method === "POST" && (what === "comments" || /rerun-failed-jobs$/.test(at) || at === "/git/refs")) return json({}, 201);
    if (init.method === "PUT" && at.startsWith("/contents/")) return json({}, 201);
    if (init.method === "PUT" && at === "/vulnerability-alerts") { world.off = false; world.fixes ??= { enabled: false, paused: false }; return json(null, 204); }
    if (init.method === "PUT" && at === "/automated-security-fixes") { world.fixes = { enabled: !world.staysOff, paused: world.staysPaused }; return json(null, 204); }
    if (init.method === "POST" && at === "/pulls") return json({ number: 77, html_url: `https://github.com/${shop}/pull/77` }, 201);
    return json({ message: "Not Found" }, 404);
  });
  const lines = [];
  const context = { credentials: { read: async (name) => (name === writerCredential ? token : null) }, fetcher, now: () => world.at ?? start, sleep: async () => {}, log: (line) => { lines.push(line); } };
  const changes = () => log.filter((entry) => entry.method !== "GET");
  const merge = async (more = {}) => (await repositoryUpdatesMerge({ updates: [{ repository: shop, number: 1, ...more }] }, context)).results[0];
  return { world, log, lines, context, changes, merge };
}

describe("an update somebody added to", () => {
  it.each([
    ["a commit of a person's", (own) => [own("b"), { ...own(), author: { login: "jamie" }, committer: { login: "jamie" } }]],
    ["a commit under the new one", (own) => [{ ...own("b"), author: { login: "github-actions[bot]" } }, own()]],
    ["Dependabot's name on a commit somebody signed", (own) => [{ ...own(), committer: { login: "jamie" } }]],
    ["a commit GitHub knows nobody for", (own) => [{ ...own(), author: null }]],
  ])("is left to the owner: %s", async (_name, commits) => {
    const { merge, changes } = github((world) => { world.commits[1] = commits(world.byDependabot); });
    expect(await merge({ unchecked: true })).toMatchObject({ state: "blocked", reason: expect.stringContaining("added a commit") });
    expect(changes()).toEqual([]);
  });

  it.each([
    ["the list stops before its newest commit", (own) => [own("b")]],
    ["the list is empty", () => []],
    ["the list may go on", (own) => Array.from({ length: 100 }, () => own())],
  ])("waits when %s", async (_name, commits) => {
    const { merge, changes } = github((world) => { world.commits[1] = commits(world.byDependabot); });
    expect(await merge()).toMatchObject({ state: "waiting", reason: "Its commits could not be read" });
    expect(changes()).toEqual([]);
  });
});

describe("an update GitHub did not sign", () => {
  const unsigned = (world) => { world.commits[1] = [{ ...world.byDependabot(), commit: { verification: { verified: false } } }]; };
  it("is made again by Dependabot, and merged once the new commit is signed", async () => {
    const { merge, changes, world } = github(unsigned);
    const first = await merge({ unchecked: true });
    expect(first).toMatchObject({ state: "waiting", asked: { what: "recreate", sha: sha("a") } });
    expect(changes()).toEqual([expect.objectContaining({ path: `/repos/${shop}/issues/1/comments`, body: { body: "@dependabot recreate" } })]);
    expect(await merge({ asked: first.asked })).toMatchObject({ state: "waiting" });
    expect(changes()).toHaveLength(1);
    world.pulls[1].head.sha = sha("d");
    world.commits[1] = [world.byDependabot("d")];
    expect(await merge({ asked: first.asked })).toMatchObject({ state: "merged" });
  });

  it("is never merged unsigned: not when the new one is unsigned too, nor when none comes, nor anyway", async () => {
    const { merge, changes, world } = github(unsigned);
    const { asked } = await merge();
    world.at = new Date(start.getTime() + 50 * 60_000);
    expect(await merge({ asked, unchecked: true, anyway: true })).toMatchObject({ state: "blocked", reason: expect.stringContaining("did not sign") });
    world.at = start;
    world.pulls[1].head.sha = sha("d");
    world.commits[1] = [{ ...world.byDependabot("d"), commit: { verification: { verified: false } } }];
    expect(await merge({ asked, unchecked: true, anyway: true })).toMatchObject({ state: "blocked", reason: expect.stringContaining("did not sign") });
    expect(changes()).toHaveLength(1);
  });
});

describe("an update whose checks fail", () => {
  const asked = { what: "checks", sha: sha("a"), at: "2026-12-30T09:50:00.000Z" };
  const failing = (more = (_world) => {}) => github((world) => { world.runs[0].conclusion = "failure"; more(world); });

  it("says what the log says, and links to the job", async () => {
    const { merge } = failing();
    expect(await merge({ asked })).toMatchObject({ state: "failing", anyway: false, url: "https://github.com/example-org/web-shop/actions/runs/900/job/31", log: "AssertionError: expected 2 to be 3", reason: expect.stringContaining("The project may have to change") });
  });

  it("asks for the log without the token, and from GitHub's own storage only", async () => {
    const { merge, log } = failing();
    await merge({ asked });
    expect(log.filter((entry) => entry.host !== "api.github.com")).toEqual([expect.objectContaining({ host: "productionresults.blob.core.windows.net", method: "GET", authorization: null, redirect: "error" })]);
    for (const logAt of ["https://logs.example/1", "http://a.blob.core.windows.net/1", "https://a.blob.core.windows.net:8443/1", "https://blob.core.windows.net.example/1", "file:///etc/shadow", "http://127.0.0.1/", "nonsense"]) {
      const other = failing((world) => { world.logAt = logAt; });
      expect(await other.merge({ asked }), logAt).toMatchObject({ state: "failing", log: null });
      expect(other.log.every((entry) => entry.host === "api.github.com"), logAt).toBe(true);
    }
  });

  it("names a package with a known hole as what the check refuses", async () => {
    const { merge } = failing((world) => { world.jobs[0].steps[0].name = "npm audit --omit=dev"; });
    expect(await merge({ asked })).toMatchObject({ reason: expect.stringContaining("known security hole"), anyway: false });
  });

  it("is merged anyway only where the default branch fails the same check, and only when asked", async () => {
    const fails = (world) => { world.baseRuns = [{ id: 800, workflow_id: 7, status: "completed", conclusion: "failure" }]; world.pulls[1].mergeable_state = "unstable"; };
    const same = failing(fails);
    expect(await same.merge({ asked })).toMatchObject({ state: "failing", anyway: true, reason: expect.stringContaining("It fails on main too") });
    expect(same.changes()).toEqual([]);
    expect(await same.merge({ asked, anyway: true })).toMatchObject({ state: "merged" });
    for (const change of [() => {}, (world) => { world.baseRuns = [{ id: 800, workflow_id: 8, status: "completed", conclusion: "failure" }]; }, (world) => { world.baseRuns = [{ id: 800, workflow_id: 7, status: "completed", conclusion: "success" }]; }, (world) => { fails(world); world.denied = [`GET /repos/${shop}/branches/`]; }]) {
      const other = failing(change);
      expect(await other.merge({ asked, anyway: true })).toMatchObject({ state: "failing", anyway: false });
      expect(other.changes()).toEqual([]);
    }
    // A required check, or a review, still holds it.
    const held = failing((world) => { fails(world); world.pulls[1].mergeable_state = "blocked"; });
    expect(await held.merge({ asked, anyway: true })).toMatchObject({ state: "blocked" });
    expect(held.changes()).toEqual([]);
  });

  it("may be merged anyway when it is BoxPilot's own change to dependabot.yml, and not when it holds anything else", async () => {
    const own = (files) => failing((world) => { world.pulls[1].user = { login: "alex", type: "User" }; world.pulls[1].head.ref = "boxpilot/add-dependabot"; world.pulls[1].mergeable_state = "unstable"; world.files[1] = files; });
    const mine = own([{ filename: ".github/dependabot.yml", status: "added" }]);
    expect(await mine.merge({ asked })).toMatchObject({ state: "failing", anyway: true });
    expect(await mine.merge({ asked, anyway: true })).toMatchObject({ state: "merged" });
    const more = own([{ filename: ".github/dependabot.yml", status: "added" }, { filename: "index.js", status: "modified" }]);
    expect(await more.merge({ asked, anyway: true })).toMatchObject({ state: "blocked" });
  });

  it("keeps the lines that matter of a long step, without colors, times or the token", () => {
    const line = (text) => `2026-12-30T09:00:01.0000000Z ${text}`;
    const long = ["##[group]Run npm test", "##[endgroup]", ...Array.from({ length: 60 }, (_, index) => ` ok ${index}`), "\u001b[31m FAIL  src/a.test.js\u001b[0m", "AssertionError: expected 2 to be 3", " done", "##[error]Process completed with exit code 1.", "##[group]Post job", "after"].map(line).join("\r\n");
    const told = errorLines(long).split("\n");
    expect(told).toContain("AssertionError: expected 2 to be 3");
    expect(told).toContain(" FAIL  src/a.test.js");
    expect(told.length).toBeLessThan(26);
    expect(told.join("\n")).not.toMatch(/2026|\u001b|after/);
    expect([errorLines(""), errorLines(null), errorLines("no error here")]).toEqual([null, null, null]);
  });
});

describe("turning on security updates", () => {
  const once = "github_pat_for_one_run_0123456789abcdef";
  it("turns on alerts and security updates where they are off, with the token it was given and no other request that changes anything", async () => {
    const { context, changes, log } = github();
    const answer = await repositorySecurityEnable({ token: once, repositories: [shop] }, { ...context, credentials: { read: async () => { throw new Error("the store is not read"); } } });
    expect(answer).toMatchObject({ on: [shop], results: [{ repository: shop, on: true, already: false, reason: null }] });
    expect(changes().map(({ method, path, body }) => [method, path, body])).toEqual([["PUT", `/repos/${shop}/vulnerability-alerts`, null], ["PUT", `/repos/${shop}/automated-security-fixes`, null]]);
    expect(log.every((entry) => entry.authorization === `Bearer ${once}`)).toBe(true);
  });

  it("leaves one that is on alone, turns a paused one on again, and goes on after one it may not change", async () => {
    const on = github((world) => { world.off = false; world.fixes = { enabled: true, paused: false }; });
    expect(await repositorySecurityEnable({ token: once, repositories: [shop] }, on.context)).toMatchObject({ results: [{ on: true, already: true }] });
    expect(on.changes()).toEqual([]);
    const paused = github((world) => { world.off = false; world.fixes = { enabled: true, paused: true }; });
    await repositorySecurityEnable({ token: once, repositories: [shop] }, paused.context);
    expect(paused.changes()).toHaveLength(2);
    // GitHub may accept it and stay paused: then it is said, not called done.
    const still = github((world) => { world.off = false; world.staysPaused = true; world.fixes = { enabled: true, paused: true }; });
    expect((await repositorySecurityEnable({ token: once, repositories: [shop] }, still.context)).results).toEqual([expect.objectContaining({ on: true, paused: true, reason: expect.stringContaining("Merge or close one") })]);
    const silent = github((world) => { world.staysOff = true; });
    expect((await repositorySecurityEnable({ token: once, repositories: [shop] }, silent.context)).results).toEqual([expect.objectContaining({ on: false, reason: expect.stringContaining("does not show security updates as on") })]);
    const both = github();
    const { results } = await repositorySecurityEnable({ token: once, repositories: ["example-org/unseen", shop] }, both.context);
    expect(results.map((entry) => [entry.on, entry.reason])).toEqual([[false, expect.stringContaining("Administration · Read and write")], [true, null]]);
  });

  it("refuses a classic token or one GitHub does not know, and writes the token nowhere", async () => {
    const classic = github((world) => { world.headers["x-oauth-scopes"] = "repo"; });
    await expect(repositorySecurityEnable({ token: once, repositories: [shop] }, classic.context)).rejects.toThrow("classic token");
    const unknown = github((world) => { world.refuse = 401; });
    await expect(repositorySecurityEnable({ token: once, repositories: [shop] }, unknown.context)).rejects.toThrow("did not accept");
    expect([...classic.changes(), ...unknown.changes()]).toEqual([]);
    const { context, lines } = github();
    const answer = await repositorySecurityEnable({ token: once, repositories: [shop] }, context);
    expect(JSON.stringify([answer, lines])).not.toContain(once);
  });
});

describe("merging an update", () => {
  it("merges one whose checks pass, by the commit they passed on and a way the repository allows", async () => {
    const { merge, changes } = github();
    expect(await merge()).toMatchObject({ state: "merged", reason: null });
    expect(changes()).toEqual([expect.objectContaining({ method: "PUT", path: `/repos/${shop}/pulls/1/merge`, body: { sha: sha("a"), merge_method: "squash" } })]);
  });

  it("says merged or closed for one that is over already, and changes nothing", async () => {
    const merged = github((world) => { world.pulls[1].merged = true; world.pulls[1].state = "closed"; });
    expect(await merged.merge()).toMatchObject({ state: "merged" });
    const closed = github((world) => { world.pulls[1].state = "closed"; });
    expect(await closed.merge()).toMatchObject({ state: "closed" });
    expect([...merged.changes(), ...closed.changes()]).toEqual([]);
  });

  it.each([
    ["somebody else's", (pull) => { pull.user = { login: "mallory", type: "User" }; }],
    ["one from a person who calls their branch dependabot", (pull) => { pull.user = { login: "dependabot", type: "User" }; }],
    ["one from a fork", (pull) => { pull.head.repo.full_name = "mallory/web-shop"; }],
    ["one whose fork is gone", (pull) => { pull.head.repo = null; }],
    ["one for another branch", (pull) => { pull.base.ref = "release"; }],
    ["one that names no branch", (pull) => { pull.base = {}; }],
    ["one from a branch Dependabot does not name", (pull) => { pull.head.ref = "main-2"; }],
    ["a draft", (pull) => { pull.draft = true; }],
  ])("leaves %s to the owner", async (_what, change) => {
    const { merge, changes } = github((world) => change(world.pulls[1]));
    expect(await merge()).toMatchObject({ state: "blocked" });
    expect(changes()).toEqual([]);
  });

  it("waits while checks run, and never merges over ones that fail or were not read", async () => {
    const pending = github((world) => { world.runs[0].status = "in_progress"; });
    expect(await pending.merge()).toMatchObject({ state: "waiting", reason: "Its checks run" });
    const unread = github((world) => { world.denied = ["GET /repos/example-org/web-shop/actions/runs"]; });
    expect(await unread.merge()).toMatchObject({ state: "waiting", reason: "Its checks could not be read" });
    const oneOfTwo = github((world) => { world.runs.push({ id: 901, workflow_id: 8, name: "Lint", status: "completed", conclusion: "failure" }); });
    expect((await oneOfTwo.merge()).state).toBe("waiting");
    for (const { changes } of [pending, unread, oneOfTwo]) expect(changes().filter((entry) => entry.path.endsWith("/merge"))).toEqual([]);
  });

  it("runs failed checks again once, then says which check fails and at which step", async () => {
    const { merge, changes, world } = github((made) => { made.runs[0].conclusion = "failure"; });
    const first = await merge();
    expect(first).toMatchObject({ state: "waiting", reason: "Its failed checks run again", asked: { what: "checks", sha: sha("a") } });
    expect(changes()).toEqual([expect.objectContaining({ method: "POST", path: `/repos/${shop}/actions/runs/900/rerun-failed-jobs`, body: null })]);
    expect(await merge({ asked: first.asked })).toMatchObject({ state: "failing", reason: expect.stringContaining('build stops at "npm test"') });
    expect(changes()).toHaveLength(1);
    world.runs[0].conclusion = "success";
    expect(await merge({ asked: first.asked })).toMatchObject({ state: "merged" });
  });

  it("has Dependabot make it again when the code moved on or it conflicts, and asks once for a commit", async () => {
    for (const change of [(world) => { world.runs[0].conclusion = "failure"; world.baseAt = "2026-12-29T10:00:00.000Z"; }, (world) => { world.pulls[1].mergeable = false; world.pulls[1].mergeable_state = "dirty"; }, (world) => { world.pulls[1].mergeable_state = "behind"; }]) {
      const { merge, changes, world } = github(change);
      const first = await merge();
      expect(first).toMatchObject({ state: "waiting", asked: { what: "rebase", sha: sha("a") } });
      expect(changes()).toEqual([expect.objectContaining({ path: `/repos/${shop}/issues/1/comments`, body: { body: "@dependabot rebase" } })]);
      expect(await merge({ asked: first.asked })).toMatchObject({ state: "waiting" });
      world.at = new Date(start.getTime() + 50 * 60_000);
      expect(["failing", "blocked"]).toContain((await merge({ asked: first.asked })).state);
      expect(changes()).toHaveLength(1);
    }
  });

  it("asks before it merges what nothing tests", async () => {
    const { merge, changes } = github((world) => { world.runs = []; });
    expect(await merge()).toMatchObject({ state: "unchecked" });
    expect(changes()).toEqual([]);
    expect(await merge({ unchecked: true })).toMatchObject({ state: "merged" });
    const fresh = github((world) => { world.runs = []; world.pulls[1].updated_at = "2026-12-30T09:59:00.000Z"; });
    expect(await fresh.merge()).toMatchObject({ state: "waiting", reason: "Its checks have not started yet" });
  });

  it("gives an outside check an hour, then says what holds it", async () => {
    const old = github((world) => { world.pulls[1].mergeable_state = "unstable"; });
    expect(await old.merge()).toMatchObject({ state: "blocked", reason: expect.stringContaining("Cloudflare") });
    const fresh = github((world) => { world.pulls[1].mergeable_state = "blocked"; world.pulls[1].updated_at = "2026-12-30T09:30:00.000Z"; });
    expect(await fresh.merge()).toMatchObject({ state: "waiting" });
    expect([...old.changes(), ...fresh.changes()]).toEqual([]);
  });

  it("names the permission it lacks, and waits when GitHub asks it to slow down", async () => {
    const denied = github((world) => { world.denied = ["PUT "]; });
    expect(await denied.merge()).toMatchObject({ state: "blocked", reason: expect.stringContaining("Contents · Read and write"), lacks: "Contents · Read and write" });
    expect(await github((world) => { world.limited = true; }).merge()).toMatchObject({ state: "waiting", reason: "GitHub asks BoxPilot to slow down" });
    expect(await github((world) => { world.refuse = 401; }).merge()).toMatchObject({ state: "blocked", reason: expect.stringContaining("no longer accepts the token") });
  });

  it("merges its own pull request only while dependabot.yml is all it changes", async () => {
    const own = (files) => github((world) => { world.runs = []; world.pulls[1].user = { login: "alex", type: "User" }; world.pulls[1].head.ref = "boxpilot/add-dependabot"; world.files[1] = files; });
    expect(await own([{ filename: ".github/dependabot.yml", status: "added" }]).merge({ unchecked: true })).toMatchObject({ state: "merged" });
    for (const files of [[], [{ filename: "index.js", status: "modified" }], [{ filename: ".github/dependabot.yml", status: "added" }, { filename: "index.js", status: "modified" }]]) {
      const { merge, changes } = own(files);
      expect(await merge({ unchecked: true })).toMatchObject({ state: "blocked" });
      expect(changes()).toEqual([]);
    }
  });
});

describe("skipping and setting up", () => {
  it("asks Dependabot to skip one of its own updates", async () => {
    const { context, changes } = github();
    expect(await repositoryUpdatesSkip({ repository: shop, number: 1, step: "major" }, context)).toMatchObject({ skipped: true });
    expect(changes()).toEqual([expect.objectContaining({ body: { body: "@dependabot ignore this major version" } })]);
    const other = github((world) => { world.pulls[1].user = { login: "mallory", type: "User" }; });
    await expect(repositoryUpdatesSkip({ repository: shop, number: 1, step: "major" }, other.context)).rejects.toThrow("not made by Dependabot");
    await expect(repositoryUpdatesSkip({ repository: shop, number: 1, step: /** @type {any} */ ("anything else") }, context)).rejects.toThrow("Refused");
  });

  it("opens a pull request with a file made from what the repository holds, on a branch of its own", async () => {
    const { context, changes } = github();
    expect((await repositoryUpdatesSetup({ repositories: [shop] }, context)).results).toEqual([expect.objectContaining({ repository: shop, number: 77, reason: null })]);
    const [branch, file, pull] = changes();
    expect(branch.body).toEqual({ ref: "refs/heads/boxpilot/add-dependabot", sha: sha("b") });
    expect(file).toMatchObject({ path: `/repos/${shop}/contents/.github/dependabot.yml`, body: { branch: "boxpilot/add-dependabot" } });
    expect(Buffer.from(file.body.content, "base64").toString()).toContain("package-ecosystem: npm");
    expect(pull.body).toMatchObject({ head: "boxpilot/add-dependabot", base: "main" });
  });

  it("adds what an existing file leaves out, and leaves one it cannot place it in", async () => {
    const adds = github((world) => { world.tree.push("Dockerfile", ".github/dependabot.yml"); world.config = "version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n    schedule:\n      interval: weekly\n"; });
    await repositoryUpdatesSetup({ repositories: [shop] }, adds.context);
    const file = adds.changes().find((entry) => entry.path.includes("/contents/"));
    expect(file.body.sha).toBe(sha("c"));
    expect(Buffer.from(file.body.content, "base64").toString()).toMatch(/^version: 2\nupdates:\n {2}- package-ecosystem: npm\n[\s\S]+\n {2}- package-ecosystem: docker\n/);
    const odd = github((world) => { world.tree.push("Dockerfile", ".github/dependabot.yml"); world.config = "updates:\n  - package-ecosystem: npm\nregistries:\n  mine: {}\n"; });
    expect((await repositoryUpdatesSetup({ repositories: [shop] }, odd.context)).results[0]).toMatchObject({ number: null, reason: expect.stringContaining("Add docker to it by hand") });
    expect(odd.changes()).toEqual([]);
  });

  it("finds the pull request it opened before, and goes on to the next repository after one that fails", async () => {
    const before = github((world) => { world.opened = [{ number: 12, html_url: `https://github.com/${shop}/pull/12` }]; });
    const { results } = await repositoryUpdatesSetup({ repositories: ["example-org/unseen", shop] }, before.context);
    expect(results.map((entry) => [entry.number, Boolean(entry.reason)])).toEqual([[null, true], [12, false]]);
    expect(before.changes()).toEqual([]);
  });
});

describe("the token", () => {
  it("is refused when GitHub does not accept it or it is a classic one", async () => {
    expect(await repositoryUpdatesTokenCheck({}, github().context)).toMatchObject({ ok: true, login: "alex", expiresOn: expect.stringContaining("2027-03-30") });
    expect(await repositoryUpdatesTokenCheck({}, github((world) => { world.refuse = 401; }).context)).toMatchObject({ ok: false, reason: "GitHub did not accept this token" });
    expect(await repositoryUpdatesTokenCheck({}, github((world) => { world.headers["x-oauth-scopes"] = "repo"; }).context)).toMatchObject({ ok: false, reason: expect.stringContaining("classic token") });
    expect(await repositoryUpdatesTokenCheck({}, github((world) => { world.me = /** @type {any} */ ({}); }).context)).toMatchObject({ ok: false, reason: expect.stringContaining("whose token") });
  });

  it("goes to GitHub's API only, never along a redirect, and is in no answer or log line", async () => {
    const { merge, log, lines } = github((world) => { world.pulls[1].title = `Bump ${token}`; });
    const result = await merge();
    expect(log.every((entry) => entry.redirect === "error" && entry.authorization === `Bearer ${token}`)).toBe(true);
    expect(JSON.stringify([result, lines])).not.toContain(token);
  });

  it("is asked for by name when none is saved", async () => {
    await expect(repositoryUpdatesMerge({ updates: [] }, { ...github().context, credentials: { read: async () => null } })).rejects.toThrow("no GitHub token");
  });
});
