/**
 * The made-up account of sample.mjs, as the updates read sees it: repositories with every answer a
 * row can have (updates waiting, nobody looking, up to date, merging by itself) and three sites.
 */
import { sampleCloudflare, sampleFetch } from "./sample.mjs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const file = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
const config = (...ecosystems) => `version: 2\nupdates:\n${ecosystems.map((name) => `  - package-ecosystem: "${name}"\n    directory: "/"\n    schedule:\n      interval: daily\n`).join("")}`;

/** @param {{ now?: Date }} [options] */
export function sampleUpdates({ now = new Date() } = {}) {
  const ago = (hours) => new Date(now.getTime() - hours * 3600_000).toISOString();
  const sha = (letter) => letter.repeat(40);
  const repository = (name, more = {}) => ({ full_name: `example-org/${name}`, private: false, archived: false, fork: false, default_branch: "main", pushed_at: ago(30), homepage: null, html_url: `https://github.com/example-org/${name}`, ...more });
  const pull = (name, number, title, head, hours) => ({ number, title, html_url: `https://github.com/example-org/${name}/pull/${number}`, created_at: ago(hours), user: { login: "dependabot[bot]" }, head: { sha: sha(head) } });
  const run = (head, conclusion, workflow = 1) => ({ workflow_id: workflow, head_sha: sha(head), status: conclusion ? "completed" : "in_progress", conclusion });
  const looked = (hours, conclusion = "success") => [{ path: "dynamic/pages/pages-build-deployment", status: "completed", conclusion: "success", created_at: ago(1) }, { path: "dynamic/dependabot/dependabot-updates", status: "completed", conclusion, created_at: ago(hours), html_url: "https://github.com/example-org/web-shop/actions/runs/1" }];
  const merging = { allow_auto_merge: true, allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: false };
  const branch = (head, hours, checks = []) => ({ name: "main", commit: { sha: sha(head), commit: { committer: { date: ago(hours) } } }, protection: { enabled: checks.length > 0, required_status_checks: { contexts: checks } } });
  const alert = (number, severity, name, fixed, summary) => ({ number, state: "open", html_url: `https://github.com/example-org/web-shop/security/dependabot/${number}`, security_advisory: { summary }, security_vulnerability: { severity, package: { ecosystem: "npm", name }, first_patched_version: fixed && { identifier: fixed } } });
  return {
    login: "example-org",
    cloudflare: sampleCloudflare({ now }),
    repos: [repository("web-shop"), repository("home-scripts", { private: true }), repository("recipes", { homepage: "https://recipes.example" }), repository("status-page"), repository("notes", { private: true }), repository("old-site", { archived: true }), repository("borrowed", { fork: true })],
    details: { "example-org/web-shop": { allow_auto_merge: false, allow_squash_merge: true, security_and_analysis: { dependabot_security_updates: { status: "disabled" } } }, "example-org/status-page": merging, "example-org/recipes": merging, "example-org/home-scripts": { allow_auto_merge: false, allow_merge_commit: true }, "example-org/notes": {} },
    pulls: {
      "example-org/web-shop": [pull("web-shop", 41, "Bump express from 4.19.2 to 4.21.0", "a", 50), pull("web-shop", 42, "Bump vite from 7.3.1 to 8.0.0", "b", 20), { ...pull("web-shop", 40, "New checkout page", "c", 90), user: { login: "example-org" } }],
      "example-org/status-page": [pull("status-page", 12, "Bump the patches group across 1 directory with 3 updates", "d", 3)],
    },
    runs: { "example-org/web-shop": [run("a", "success"), run("a", "success", 2), run("b", "failure"), run("b", "success", 2)], "example-org/status-page": [run("d", null)] },
    dynamic: { "example-org/web-shop": looked(6), "example-org/status-page": looked(5), "example-org/recipes": looked(7) },
    alerts: { "example-org/web-shop": [alert(7, "medium", "cookie", "0.7.0", "cookie accepts names with characters it should refuse"), alert(9, "high", "express", "4.20.0", "express can be sent to another site by a crafted address")] },
    trees: {
      "example-org/web-shop": ["package.json", "package-lock.json", "packages/cart/package.json", "Dockerfile", ".github/workflows/ci.yml", ".github/dependabot.yml", "test/fixtures/old/package.json"],
      "example-org/home-scripts": ["README.md", "requirements.txt", "tools/composer.json", ".github/workflows/lint.yml"],
      "example-org/recipes": ["package.json", "pnpm-lock.yaml", ".github/dependabot.yml"],
      "example-org/status-page": ["package.json", "package-lock.json", ".github/workflows/ci.yml", ".github/workflows/dependabot-auto-merge.yml", ".github/dependabot.yml"],
      "example-org/notes": ["README.md", "2026/december.md"],
    },
    files: { "example-org/web-shop": file(config("npm", "github-actions")), "example-org/recipes": file(config("npm")), "example-org/status-page": file(config("npm", "github-actions")) },
    branches: { "example-org/web-shop": branch("e", 30, ["test"]), "example-org/home-scripts": branch("f", 480), "example-org/recipes": branch("1", 26), "example-org/status-page": branch("2", 100), "example-org/notes": branch("3", 700) },
    rules: { "example-org/status-page": [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }] },
    deployments: { "shop-front": [{ created_on: ago(29) }], "blog-api": [{ created_on: ago(900) }] },
    pages: [{ name: "recipes", domains: ["recipes.pages.dev", "recipes.example"], source: { type: "github", config: { owner: "example-org", repo_name: "recipes", production_branch: "main" } }, canonical_deployment: { created_on: ago(26), deployment_trigger: { metadata: { branch: "main", commit_hash: sha("1") } } } }],
    /** Permissions the tokens lack: "contents", "pulls", "actions" or "pages". */
    denied: /** @type {string[]} */ ([]),
  };
}

/** A fetch that answers the updates read for that world; everything else is sampleFetch's. */
export function sampleUpdatesFetch({ world = sampleUpdates(), log = [] } = {}) {
  const rest = sampleFetch({ cloudflare: world.cloudflare });
  const refused = (what) => (world.denied.includes(what) ? json(403, { message: "Resource not accessible by personal access token" }) : null);
  return async (input, init = {}) => {
    const url = new URL(String(input));
    log.push({ method: init.method ?? "GET", url: url.toString(), body: init.body ?? null });
    if ((init.method ?? "GET") !== "GET") return json(405, { message: "the sample world only answers GET" });
    if (url.origin === "https://api.cloudflare.com") {
      const found = /\/workers\/scripts\/([\w-]+)\/deployments$/.exec(url.pathname);
      if (found) return json(200, { success: true, errors: [], result: { deployments: world.deployments[found[1]] ?? [] } });
      if (url.pathname.endsWith("/pages/projects")) return world.denied.includes("pages") ? json(403, { success: false, errors: [{ message: "Authentication error" }] }) : json(200, { success: true, errors: [], result: world.pages, result_info: { total_pages: 1 } });
      return rest(input, init);
    }
    if (url.pathname === "/user") return json(200, { login: world.login });
    if (url.pathname === "/user/repos") return json(200, world.repos);
    const [, name, path = ""] = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname) ?? [];
    if (!name) return json(404, { message: "Not Found" });
    if (path === "") return json(200, { full_name: name, ...world.details[name] });
    if (path === "/pulls") return refused("pulls") ?? json(200, world.pulls[name] ?? []);
    if (path === "/dependabot/alerts") return json(200, world.alerts[name] ?? []);
    if (path === "/git/trees/HEAD") return refused("contents") ?? (world.trees[name] ? json(200, { tree: world.trees[name].map((item) => ({ path: item })) }) : json(409, { message: "Git Repository is empty." }));
    if (path.startsWith("/contents/")) return refused("contents") ?? (world.files[name] ? json(200, world.files[name]) : json(404, { message: "Not Found" }));
    if (path === "/actions/runs") {
      const commit = url.searchParams.get("head_sha");
      const runs = ((commit ? world.runs : world.dynamic)[name] ?? []).filter((run) => !commit || run.head_sha === commit);
      return refused("actions") ?? json(200, { total_count: runs.length, workflow_runs: runs });
    }
    if (path.startsWith("/branches/")) return refused("contents") ?? (world.branches[name] ? json(200, world.branches[name]) : json(404, { message: "Branch not found" }));
    if (path.startsWith("/rules/branches/")) return json(200, world.rules[name] ?? []);
    return json(404, { message: "Not Found" });
  };
}
