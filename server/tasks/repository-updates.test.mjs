import { describe, expect, it } from "vitest";
import { writerCredential } from "../repository-writer.mjs";
import { repositoryUpdatesMerge, repositoryUpdatesSetup, repositoryUpdatesSkip, repositoryUpdatesTokenCheck } from "./repository-updates.mjs";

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
    jobs: [{ name: "build", status: "completed", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }],
    baseAt: "2026-12-01T10:00:00.000Z", headAt: "2026-12-28T10:00:00.000Z", settings: { default_branch: "main", allow_merge_commit: false, allow_squash_merge: true }, opened: [], headers: { "github-authentication-token-expiration": "2027-03-30 10:00:00 UTC" },
  };
  change(world);
  const log = [];
  const json = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...world.headers, ...headers } });
  const fetcher = /** @type {any} */ (async (input, init) => {
    const url = new URL(input);
    const path = url.pathname;
    log.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect, authorization: init.headers.Authorization });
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
      if (at === "/actions/runs") return json({ workflow_runs: world.runs });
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
    ["Dependabot's name on a commit nobody signed", (own) => [{ ...own(), commit: { verification: { verified: false } } }]],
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
    expect(await merge({ asked: first.asked })).toMatchObject({ state: "failing", reason: expect.stringContaining('build stops at "npm test"'), url: "https://github.com/example-org/web-shop/actions/runs/900" });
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
