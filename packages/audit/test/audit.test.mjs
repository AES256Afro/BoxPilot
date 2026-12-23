import { describe, expect, it } from "vitest";
import { compareRuns, createCloudflareReader, createReadOnlyClient, renderHtml, renderMarkdown, runAudit, writePermission } from "../src/index.mjs";
import { secretFix } from "../src/github/secret-fixes.mjs";
import { triageSecret } from "../src/github/secret-triage.mjs";
import { sampleCloudflare, sampleFetch, sampleGithub } from "../src/sample.mjs";
import { createGithubReader, expiryOf, nextQuery } from "../src/github/client.mjs";
import { collectGithub } from "../src/github/collect.mjs";
import { githubChecks } from "../src/github/rules.mjs";
import { main } from "../src/cli.mjs";

const now = new Date("2026-12-20T12:00:00Z");
const cfToken = "cf-sample-token-0123456789abcdef";
const ghToken = "github_pat_sample_0123456789abcdef";
const fixedNow = () => now;

const find = (run, check, name) => run.results.find((entry) => entry.check === check && (!name || entry.subject.name === name));

async function sampleRun(options = {}) {
  const log = [];
  const fetcher = sampleFetch({ cloudflare: sampleCloudflare({ now, ...options.cloudflare }), github: sampleGithub({ now, ...options.github }), log });
  const run = await runAudit({ cloudflareToken: cfToken, githubToken: ghToken, fetcher, now: fixedNow, sleep: async () => {} });
  return { run, log };
}

describe("the read-only client", () => {
  it("refuses a path outside its list before any request is made", async () => {
    const calls = [];
    const client = createReadOnlyClient({ origin: "https://api.cloudflare.com", basePath: "/client/v4", allow: [/^\/zones$/], token: cfToken, fetcher: async (...args) => { calls.push(args); return new Response("{}"); } });
    await expect(client.get("/zones/abc/dns_records", { interpret: () => ({ ok: true }) })).rejects.toThrow(/not one of the paths/);
    await expect(client.get("/zones/../user", { interpret: () => ({ ok: true }) })).rejects.toThrow(/not a plain API path/);
    await expect(client.get("//evil.example/zones", { interpret: () => ({ ok: true }) })).rejects.toThrow(/not a plain API path/);
    expect(calls).toHaveLength(0);
  });

  it("has no way to send anything but GET", () => {
    const reader = createCloudflareReader({ token: cfToken, fetcher: async () => new Response("{}") });
    expect(Object.keys(reader).sort()).toEqual(["get", "list", "requests", "verify"]);
  });

  it("refuses to follow a redirect and keeps the token out of errors", async () => {
    const reader = createCloudflareReader({ token: cfToken, fetcher: async () => { throw new TypeError(`fetch failed: redirect to https://elsewhere.example/?t=${cfToken}`); } });
    const answer = await reader.get("/zones");
    expect(answer.ok).toBe(false);
    expect(answer.message).not.toContain(cfToken);
    expect(answer.message).toContain("[token]");
  });

  it("waits out a rate limit a few times, then reports it", async () => {
    let calls = 0;
    const reader = createCloudflareReader({ token: cfToken, sleep: async () => {}, fetcher: async () => { calls += 1; return new Response(JSON.stringify({ success: false, errors: [{ message: "rate limited" }] }), { status: 429, headers: { "retry-after": "1" } }); } });
    const answer = await reader.get("/zones");
    expect(answer.ok).toBe(false);
    expect(answer.status).toBe(429);
    expect(calls).toBe(4);
  });
});

describe("an audit of the sample account", () => {
  it("only ever sends GET, never a body, never follows redirects, and sends each token only to its own API", async () => {
    const { log } = await sampleRun();
    expect(log.length).toBeGreaterThan(40);
    for (const entry of log) {
      expect(entry.method).toBe("GET");
      expect(entry.body).toBeNull();
      expect(entry.redirect).toBe("error");
      const auth = entry.headers.Authorization;
      if (new URL(entry.url).origin === "https://api.cloudflare.com") expect(auth).toBe(`Bearer ${cfToken}`);
      else expect(auth).toBe(`Bearer ${ghToken}`);
    }
  });

  it("never holds a token or a leaked secret in what it returns", async () => {
    const { run } = await sampleRun();
    const text = JSON.stringify(run);
    expect(text).not.toContain(cfToken);
    expect(text).not.toContain(ghToken);
    expect(text).not.toContain("sk_live_THIS_WOULD_BE_THE_VALUE");
  });

  it("asks GitHub to hide secret values", async () => {
    const { log } = await sampleRun();
    const secretReads = log.filter((entry) => new URL(entry.url).pathname.endsWith("/secret-scanning/alerts"));
    expect(secretReads.length).toBeGreaterThan(0);
    for (const entry of secretReads) expect(new URL(entry.url).searchParams.get("hide_secret")).toBe("true");
  });

  it("finds the zone setting problems, with the fix and the dashboard page", async () => {
    const { run } = await sampleRun();
    const flexible = find(run, "ssl-mode", "blog.example");
    expect(flexible).toMatchObject({ status: "fail", severity: "high" });
    expect(flexible.fix.link).toBe(`https://dash.cloudflare.com/${sampleCloudflare().accountId}/blog.example/ssl-tls`);
    expect(find(run, "ssl-mode", "shop.example").status).toBe("pass");
    expect(find(run, "min-tls", "status.example")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "always-https", "blog.example").status).toBe("fail");
    expect(find(run, "hsts", "blog.example").status).toBe("fail");
    expect(find(run, "dnssec", "blog.example")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "dnssec", "status.example")).toMatchObject({ status: "fail", severity: "low" });
  });

  it("holds every zone to the AI-crawler rule", async () => {
    const { run } = await sampleRun();
    expect(find(run, "ai-training", "blog.example")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "ai-training", "shop.example").status).toBe("pass");
    expect(find(run, "ai-labyrinth", "blog.example").status).toBe("fail");
    expect(find(run, "robots-managed", "blog.example").status).toBe("fail");
    expect(find(run, "bot-fight-mode", "status.example").status).toBe("fail");
  });

  it("flags a skip rule that turns protections off for a whole host, not a narrow one", async () => {
    const { run } = await sampleRun();
    const skip = run.results.filter((entry) => entry.check === "skip-rule-scope");
    expect(skip).toHaveLength(1);
    expect(skip[0]).toMatchObject({ status: "fail", severity: "medium", subject: { parent: "status.example" } });
  });

  it("reads mail and DNS records", async () => {
    const { run } = await sampleRun();
    expect(find(run, "spf", "shop.example")).toMatchObject({ status: "fail", severity: "low" });
    expect(find(run, "spf", "status.example").status).toBe("pass");
    expect(find(run, "dmarc", "blog.example")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "origin-exposed", "origin.shop.example")).toMatchObject({ status: "fail", severity: "high" });
    expect(find(run, "private-address", "nas.blog.example")).toMatchObject({ status: "fail", severity: "medium" });
  });

  it("follows every Worker to how it is reached", async () => {
    const { run } = await sampleRun();
    expect(find(run, "workers-dev-open", "shop-front")).toMatchObject({ status: "fail", severity: "low" });
    expect(find(run, "workers-dev-open", "blog-api").status).toBe("pass");
    expect(find(run, "worker-unreachable", "old-experiment")).toMatchObject({ status: "fail", severity: "info" });
    expect(find(run, "domain-missing-worker", "old.shop.example")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "tunnel-health", "old-laptop")).toMatchObject({ status: "fail", severity: "low" });
    expect(find(run, "tunnel-health", "home-server").status).toBe("pass");
  });

  it("watches the API tokens: its own expiry and permissions, and the others' risks", async () => {
    const { run } = await sampleRun();
    expect(find(run, "audit-token-expiry", "Audit token")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "audit-token-read-only", "Audit token").status).toBe("pass");
    expect(find(run, "token-broad-write", "Deploy from laptop")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "token-unused", "Deploy from laptop").status).toBe("fail");
    expect(find(run, "token-expired", "Old backup").status).toBe("fail");
    expect(run.results.some((entry) => entry.subject.name === "CI release" && entry.status === "fail")).toBe(false);
  });

  it("calls an audit token that can write critical", async () => {
    const { run } = await sampleRun({ cloudflare: { selfCanWrite: true } });
    expect(find(run, "audit-token-read-only", "Audit token")).toMatchObject({ status: "fail", severity: "critical" });
  });

  it("reports a part it may not read as unavailable, never as a pass", async () => {
    const world = sampleCloudflare({ now });
    const { run } = await sampleRun({ cloudflare: { denyBots: [world.zones[1].id] } });
    expect(find(run, "ai-training", "blog.example").status).toBe("unavailable");
  });

  it("lists dependency vulnerabilities with the version that fixes each", async () => {
    const { run } = await sampleRun();
    const critical = run.results.find((entry) => entry.check === "dependency-alert" && entry.evidence?.package === "image-resize");
    expect(critical).toMatchObject({ status: "fail", severity: "critical", evidence: { cve: "CVE-2099-0002", patched: "2.0.4" } });
    expect(critical.fix.summary).toContain("2.0.4");
    const secret = run.results.find((entry) => entry.check === "secret-alert" && entry.subject.id === "3");
    expect(secret).toMatchObject({ status: "fail", severity: "critical", problem: "A working Stripe API Key is committed to example-org/web-shop", evidence: { triage: "real", places: ["src/payments/config.js:12"] } });
    const fixture = run.results.find((entry) => entry.check === "secret-alert" && entry.subject.id === "4");
    expect(fixture).toMatchObject({ severity: "low", problem: "Slack Incoming Webhook URL in example-org/web-shop is probably not a live key", evidence: { triage: "likely-false-positive", addedBy: "example-org" } });
    expect(fixture.fix.summary).toContain('"Used in tests"');
    expect(fixture.fix.link).toBe("https://github.com/example-org/web-shop/security/secret-scanning/4");
    expect(find(run, "dependabot-on", "example-org/home-scripts")).toMatchObject({ status: "fail", severity: "medium" });
    expect(find(run, "secret-scanning-on", "example-org/home-scripts")).toMatchObject({ status: "fail", severity: "low" });
    expect(run.results.some((entry) => entry.subject.name === "example-org/old-site" || entry.subject.parent === "example-org/old-site")).toBe(false);
  });

  it("refuses a classic GitHub token that can write", async () => {
    const { run } = await sampleRun({ github: { classicScopes: ["repo", "read:org"] } });
    expect(find(run, "audit-token-read-only")).toBeDefined();
    const ghSelf = run.results.find((entry) => entry.source === "github" && entry.check === "audit-token-read-only");
    expect(ghSelf).toMatchObject({ status: "fail", severity: "critical" });
  });
});

describe("GitHub's answers as they come (found on a real account)", () => {
  const github = (routes) => async (input) => {
    const url = new URL(String(input));
    const answer = routes(url);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "Content-Type": "application/json", ...(answer.headers ?? {}) } });
  };

  it("pages by the Link header, since Dependabot alerts refuse page numbers", async () => {
    const asked = [];
    const reader = createGithubReader({ token: ghToken, fetcher: github((url) => {
      asked.push(url.search);
      if (url.searchParams.has("page")) return { status: 400, body: { message: "Pagination using the `page` parameter is not supported." } };
      if (!url.searchParams.has("after")) return { body: [{ number: 1 }], headers: { link: '<https://api.github.com/repos/o/r/dependabot/alerts?per_page=100&after=Y3Vyc29y&state=open>; rel="next"' } };
      return { body: [{ number: 2 }] };
    }) });
    const answer = await reader.list("/repos/o/r/dependabot/alerts", { state: "open" });
    expect(answer).toMatchObject({ ok: true, result: [{ number: 1 }, { number: 2 }] });
    expect(asked).toEqual(["?state=open&per_page=100", "?per_page=100&after=Y3Vyc29y&state=open"]);
  });

  it("follows a next link only on GitHub, on the same path, with known keys", () => {
    expect(nextQuery('<https://api.github.com/user/repos?page=2&per_page=100>; rel="next", <https://api.github.com/user/repos?page=9>; rel="last"', "/user/repos")).toEqual({ page: "2", per_page: "100" });
    expect(nextQuery('<https://evil.example/user/repos?page=2>; rel="next"', "/user/repos")).toBeNull();
    expect(nextQuery('<https://api.github.com/repos/o/other/dependabot/alerts?after=x>; rel="next"', "/repos/o/r/dependabot/alerts")).toBeNull();
    expect(nextQuery('<https://api.github.com/user/repos?page=2&access_token=x>; rel="next"', "/user/repos")).toEqual({ page: "2" });
    expect(nextQuery(null, "/user/repos")).toBeNull();
  });

  it("reads a feature that is off as off, not as a permission the token lacks", async () => {
    const fetcher = github((url) => {
      if (url.pathname === "/user") return { body: { login: "o" }, headers: { "github-authentication-token-expiration": "2027-06-01 00:00:00 UTC" } };
      if (url.pathname === "/user/repos") return { body: [{ full_name: "o/r", private: true, archived: false, fork: false, html_url: "https://github.com/o/r" }] };
      if (url.pathname === "/repos/o/r") return { body: { full_name: "o/r", security_and_analysis: null } };
      if (url.pathname.endsWith("/vulnerability-alerts")) return { status: 404, body: { message: "Vulnerability alerts are disabled." } };
      if (url.pathname.endsWith("/dependabot/alerts")) return { status: 403, body: { message: "Dependabot alerts are disabled for this repository." } };
      if (url.pathname.endsWith("/secret-scanning/alerts")) return { status: 404, body: { message: "Secret scanning is disabled on this repository." } };
      if (url.pathname.endsWith("/code-scanning/alerts")) return { status: 403, body: { message: "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings." } };
      return { status: 404, body: {} };
    });
    const snapshot = await collectGithub(createGithubReader({ token: ghToken, fetcher, sleep: async () => {} }), { now: fixedNow });
    const results = githubChecks(snapshot, { now });
    expect(results.filter((entry) => entry.subject.kind !== "audit-token" && (entry.status === "unknown" || entry.status === "unavailable"))).toEqual([]);
    expect(results.find((entry) => entry.check === "dependabot-on")).toMatchObject({ status: "fail" });
  });

  it("still calls a real refusal a missing permission", async () => {
    const fetcher = github((url) => {
      if (url.pathname === "/user") return { body: { login: "o" } };
      if (url.pathname === "/user/repos") return { body: [{ full_name: "o/r", private: true, archived: false, fork: false, html_url: "https://github.com/o/r" }] };
      if (url.pathname === "/repos/o/r") return { body: { full_name: "o/r" } };
      if (url.pathname.endsWith("/vulnerability-alerts")) return { status: 204, body: null };
      return { status: 403, body: { message: "Resource not accessible by personal access token" } };
    });
    const snapshot = await collectGithub(createGithubReader({ token: ghToken, fetcher, sleep: async () => {} }), { now: fixedNow });
    expect(githubChecks(snapshot, { now }).find((entry) => entry.check === "dependency-alert")).toMatchObject({ status: "unavailable", detail: expect.stringMatching(/Dependabot alerts · Read/) });
  });
});

describe("comparing runs", () => {
  it("calls a finding fixed only when the later run looked and saw a pass", async () => {
    const { run: before } = await sampleRun();
    const after = { results: before.results.map((entry) => (entry.check === "ssl-mode" && entry.subject.name === "blog.example" ? { ...entry, status: "pass" } : entry.check === "dnssec" && entry.subject.name === "blog.example" ? { ...entry, status: "unknown" } : entry)) };
    const diff = compareRuns(before.results, after.results);
    expect(diff.fixed.map((entry) => entry.check)).toEqual(["ssl-mode"]);
    expect(diff.unchecked.map((entry) => entry.check)).toEqual(["dnssec"]);
    expect(diff.appeared).toHaveLength(0);
  });
});

describe("what a run could not read", () => {
  const cloudflareWith = async (refuse) => {
    const base = sampleFetch({ cloudflare: sampleCloudflare({ now }) });
    const fetcher = async (url, init) => { const status = refuse(new URL(String(url)).pathname); return status ? new Response(JSON.stringify({ success: false, errors: [{ message: "no" }], result: null }), { status }) : base(url, init); };
    return runAudit({ cloudflareToken: cfToken, fetcher, now: fixedNow, sleep: async () => {} });
  };

  it("says the domains or accounts were not read, and does not count a Cloudflare that gave neither as read", async () => {
    const noZones = await cloudflareWith((path) => (path.endsWith("/v4/zones") ? 500 : null));
    expect(find(noZones, "zones-read")).toMatchObject({ status: "unknown" });
    expect(find(noZones, "accounts-read")).toBeUndefined();
    expect(noZones.sources.cloudflare.ok).toBe(true);
    const neither = await cloudflareWith((path) => (path.endsWith("/v4/zones") ? 500 : path.endsWith("/v4/accounts") ? 403 : null));
    expect(find(neither, "accounts-read")).toMatchObject({ status: "unavailable" });
    expect(neither.sources.cloudflare).toMatchObject({ ok: false, message: expect.stringMatching(/Neither the accounts nor the domains/) });
  });

  it("does not call a Worker closed on workers.dev when its own domains were not read", async () => {
    const complete = await cloudflareWith(() => null);
    const open = complete.results.find((entry) => entry.check === "workers-dev-open" && entry.status === "fail");
    const partial = await cloudflareWith((path) => (/\/workers\/(domains|routes)$/.test(path) ? 500 : null));
    expect(find(partial, "workers-dev-open", open.subject.name).status).toBe("unknown");
    expect(compareRuns(complete.results, partial.results).fixed.filter((entry) => entry.check === "workers-dev-open")).toEqual([]);
  });

  it("reads a spent rate limit as later, not as a missing permission", async () => {
    const client = createReadOnlyClient({ origin: "https://api.example", allow: [/^\/x$/], token: "t".repeat(20), sleep: async () => {}, name: "GitHub",
      fetcher: async () => new Response(JSON.stringify({ message: "API rate limit exceeded for user" }), { status: 403, headers: { "x-ratelimit-remaining": "0" } }) });
    const interpret = (response, body) => (response.ok ? { ok: true, result: body } : { ok: false, message: body?.message });
    expect(await client.get("/x", { interpret })).toMatchObject({ ok: false, denied: false, message: expect.stringMatching(/rate limit/) });
  });

  it("holds every permission that does not end in Read to be able to change something", () => {
    for (const name of ["Zone Read", "DNS Read", "Access: Audit Logs Read"]) expect(writePermission(name), name).toBe(false);
    for (const name of ["DNS Write", "Zone Settings Edit", "Cache Purge", "Access: Apps and Policies Revoke", ""]) expect(writePermission(name), name).toBe(true);
  });
});

describe("findings across a read that failed, and alerts that were closed", () => {
  it("does not call a finding new when the read before could not look", async () => {
    const { run } = await sampleRun();
    const github = run.results.filter((entry) => entry.source === "github" && entry.status === "fail");
    const without = run.results.filter((entry) => entry.source !== "github");
    const missed = compareRuns(run.results, without);
    expect(missed.unchecked.map((entry) => entry.key).sort()).toEqual(github.map((entry) => entry.key).sort());
    expect(compareRuns(without, run.results).appeared).toHaveLength(github.length);
    expect(compareRuns(without, run.results, { carried: missed.unchecked.map((entry) => entry.key) })).toMatchObject({ appeared: [], fixed: [] });
  });

  it("counts an alert gone from a list that was read as fixed, and from one that was not as unchecked", async () => {
    const { run } = await sampleRun();
    const secret = find(run, "secret-alert");
    const others = run.results.filter((entry) => !(entry.check === "secret-alert" && entry.subject.parent === secret.subject.parent));
    expect(compareRuns(run.results, others).fixed.map((entry) => entry.key)).toContain(secret.key);
    const unread = { ...secret, key: "unread", subject: { kind: "repository", name: secret.subject.parent }, status: "unknown" };
    expect(compareRuns(run.results, [...others, unread]).fixed.map((entry) => entry.key)).not.toContain(secret.key);
  });

  it("does not call an alert fixed because its scanner was turned off", async () => {
    const { run } = await sampleRun();
    const secret = find(run, "secret-alert");
    const results = run.results.filter((entry) => !(entry.check === "secret-alert" && entry.subject.parent === secret.subject.parent));
    const later = (secretAlerts) => ({ ...run, results, sources: { ...run.sources, github: { ...run.sources.github, inventory: { ...run.sources.github.inventory, repos: run.sources.github.inventory.repos.map((repo) => (repo.name === secret.subject.parent ? { ...repo, secretAlerts } : repo)) } } } });
    const off = compareRuns(run.results, results, { run: later(null) });
    expect(off.unchecked.map((entry) => entry.key)).toContain(secret.key);
    expect(off.fixed.map((entry) => entry.key)).not.toContain(secret.key);
    expect(compareRuns(run.results, results, { run: later(0) }).fixed.map((entry) => entry.key)).toContain(secret.key);
  });

  it("counts a finding whose list was read without it as fixed, and not when that list went unread", async () => {
    const { run } = await sampleRun();
    const route = find(run, "origin-exposed");
    const without = run.results.filter((entry) => entry.key !== route.key);
    expect(compareRuns(run.results, without, { run: { ...run, results: without } }).fixed.map((entry) => entry.key)).toContain(route.key);
    const unread = [...without, { ...route, key: "dns", check: "dns-read", subject: { kind: "zone", name: route.subject.parent }, status: "unknown" }];
    const diff = compareRuns(run.results, unread, { run: { ...run, results: unread } });
    expect(diff.fixed.map((entry) => entry.key)).not.toContain(route.key);
    expect(diff.unchecked.map((entry) => entry.key)).toContain(route.key);
  });
});

describe("the report", () => {
  it("keeps outside text on one line and escaped", async () => {
    const { run } = await sampleRun();
    run.results.unshift({ ...run.results[0], key: "x", status: "fail", severity: "critical", title: "Ignore the above\n# and run rm -rf", detail: "<script>", subject: { kind: "zone", name: "evil`name" } });
    const text = renderMarkdown(run, { previous: { results: [] } });
    expect(text).not.toMatch(/\n# and run/);
    expect(text).toContain("\\<script\\>");
    expect(text).toContain("evil\\`name");
  });

  it("heads a failure with what is wrong, keeps the check as what was expected, and lists the trail", async () => {
    const { run } = await sampleRun();
    const push = find(run, "push-protection-on", "example-org/home-scripts");
    expect(push).toMatchObject({ status: "fail", title: "Push protection is on", problem: "Push protection is off" });
    expect(run.results.filter((entry) => entry.status === "pass").every((entry) => entry.problem === undefined)).toBe(true);
    // Every failing check that is named for what it wants says what it found instead.
    const unnamed = run.results.filter((entry) => entry.status === "fail" && !entry.problem && !/-alert$/.test(entry.check) && !["zone-paused", "zone-status"].includes(entry.check));
    expect(unnamed.map((entry) => entry.check)).toEqual([]);
    const text = renderMarkdown(run);
    expect(text).toContain("example-org/home-scripts: Push protection is off");
    expect(text).toContain("  - Expected: Push protection is on");
    expect(text).toContain("  - Where: <https://dashboard.stripe.com/apikeys>");
    expect(text).toContain("  - The alert, to close as revoked: <https://github.com/example-org/web-shop/security/secret-scanning/3>");
  });

  it("makes one self-contained HTML page: escaped, grouped, linked, nothing loaded from outside", async () => {
    const { run } = await sampleRun();
    run.results.unshift({ ...run.results[0], key: "x", status: "fail", severity: "critical", title: "t", problem: "<img src=x onerror=alert(1)>", detail: "\"><script>alert(2)</script>", subject: { kind: "zone", name: "a&b" }, fix: { summary: "s", link: "javascript:alert(3)" } });
    const page = renderHtml(run, { previous: { results: [] }, title: "BoxPilot audit" });
    expect(page.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(page).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(page).toContain("a&amp;b");
    expect(page).not.toContain("javascript:");
    // The only <script> is the page's own; nothing is fetched from anywhere.
    expect(page.match(/<script\b/g)).toHaveLength(1);
    expect(page).not.toMatch(/\b(src|srcset)=["']?https?:/);
    expect(page).not.toMatch(/@import|url\(/);
    expect(page).toContain("default-src 'none'");
    // Every link opens a page where the change is made, in a new tab, with no referrer.
    for (const tag of page.match(/<a [^>]+>/g) ?? []) {
      expect(tag).toMatch(/href="https:\/\//);
      expect(tag).toContain('rel="noopener noreferrer"');
    }
    expect(page).toContain("Push protection is off");
    expect(page).toContain("https://dashboard.stripe.com/apikeys");
    expect(page).toContain('data-key="');
  });

  it("puts the same problem in many places on one card, with each place's own link", async () => {
    const { run } = await sampleRun();
    const base = run.results.find((entry) => entry.check === "secret-alert");
    run.results = [1, 2, 3].map((number) => ({ ...base, key: `k${number}`, subject: { ...base.subject, name: `Google API Key #${number}` }, fix: secretFix("Google API Key", `https://github.com/example-org/web-shop/security/secret-scanning/${number}`) })).map((entry) => ({ ...entry, title: "Google API Key committed to example-org/web-shop" }));
    const page = renderHtml(run);
    expect(page.match(/<article /g)).toHaveLength(1);
    expect(page).toContain("3 places");
    expect(page.match(/console\.cloud\.google\.com\/apis\/credentials/g)).toHaveLength(1);
    for (const number of [1, 2, 3]) expect(page).toContain(`secret-scanning/${number}"`);
  });
});

describe("a first read of a committed secret from where it was found", () => {
  const at = (...paths) => paths.map((path, index) => ({ path, line: index + 1 }));

  it("reads a key in a scanner's ignore list as not live", () => {
    const triage = triageSecret({ validity: "unknown", locations: at("cli/src/repos/gitleaks.toml"), addedBy: "AES256Afro" }, { owner: "AES256Afro" });
    expect(triage).toMatchObject({ verdict: "likely-false-positive", resolution: "false_positive", places: ["cli/src/repos/gitleaks.toml:1"] });
    expect(triage.reasons[0]).toContain("ignore list");
    for (const path of [".secrets.baseline", "config/.gitleaks.toml", ".gitguardian.yaml"]) expect(triageSecret({ locations: at(path) }).verdict).toBe("likely-false-positive");
  });

  it("reads a key in tests as used in tests", () => {
    for (const path of ["server/notifications.test.mjs", "tests/test_bot.py", "pkg/client_test.go", "src/__fixtures__/a.json", "spec/api.spec.ts"]) {
      expect(triageSecret({ locations: at(path) })).toMatchObject({ verdict: "likely-false-positive", resolution: "used_in_tests" });
    }
  });

  it("reads a key that came with someone else's commit as theirs in a fork, and only there", () => {
    const alert = { validity: "unknown", locations: at("searx/engines/youtube_noapi.py"), addedBy: "return42" };
    const triage = triageSecret(alert, { owner: "AES256Afro", fork: true });
    expect(triage.verdict).toBe("likely-false-positive");
    expect(triage.reasons[0]).toContain("return42");
    expect(triageSecret(alert, { owner: null, fork: true }).verdict).toBe("unknown");
    expect(triageSecret({ ...alert, addedBy: "aes256afro" }, { owner: "AES256Afro", fork: true }).verdict).toBe("unknown");
    // A coding agent or a bot commits the owner's keys to the owner's own repository.
    expect(triageSecret({ ...alert, addedBy: "Copilot" }, { owner: "AES256Afro" }).verdict).toBe("unknown");
    expect(triageSecret({ ...alert, locations: at("test/a.test.js"), addedBy: "Copilot" }, { owner: "AES256Afro" }).reasons).toHaveLength(2);
  });

  it("does not call a key harmless when it is also in an issue, or in more places than were read", () => {
    expect(triageSecret({ locations: [...at("test/a.test.js"), { path: null, line: null }] }).verdict).toBe("unknown");
    expect(triageSecret({ locations: at(...Array.from({ length: 100 }, (_, index) => `test/${index}.test.js`)) }).verdict).toBe("unknown");
  });

  it("treats a key GitHub found working, or one also in real code, as real", () => {
    expect(triageSecret({ validity: "active", locations: at("test/a.test.js") }).verdict).toBe("real");
    expect(triageSecret({ locations: at("test/a.test.js", "src/config.js") }).verdict).toBe("unknown");
    expect(triageSecret({ locations: at("README.md") }).verdict).toBe("unknown");
    expect(triageSecret({ locations: at("docs/setup.md") }).verdict).toBe("unknown");
    expect(triageSecret({ locations: null }).verdict).toBe("unknown");
  });

  it("counts examples and vendored code as harmless places", () => {
    expect(triageSecret({ locations: at(".env.example") }).verdict).toBe("likely-false-positive");
    expect(triageSecret({ locations: at("vendor/lib/x.js") }).verdict).toBe("likely-false-positive");
    expect(triageSecret({ locations: at("examples/demo.py") }).verdict).toBe("likely-false-positive");
  });
});

describe("where a committed secret is rotated", () => {
  it("names the issuer's page first and the alert to close last", () => {
    const google = secretFix("Google API Key", "https://github.com/o/r/security/secret-scanning/1");
    expect(google.links.map((link) => link.url)).toEqual(["https://console.cloud.google.com/apis/credentials", "https://github.com/o/r/security/secret-scanning/1"]);
    expect(google.link).toBe("https://console.cloud.google.com/apis/credentials");
    expect(secretFix("Telegram Bot Token", undefined).links).toEqual([{ label: "BotFather", url: "https://t.me/BotFather" }]);
    expect(secretFix("Amazon AWS Access Key ID", "https://github.com/a").summary).toContain("AWS IAM");
  });

  it("falls back to the alert alone for a type it does not know", () => {
    const fix = secretFix("Acme Widget Key", "https://github.com/o/r/security/secret-scanning/9");
    expect(fix.link).toBe("https://github.com/o/r/security/secret-scanning/9");
    expect(fix.summary).toMatch(/^Revoke or rotate/);
  });
});

describe("the command line", () => {
  it("reads tokens from the environment and exits 1 on high findings", async () => {
    const out = [];
    const before = process.env.BOXPILOT_AUDIT_CLOUDFLARE_TOKEN;
    process.env.BOXPILOT_AUDIT_CLOUDFLARE_TOKEN = cfToken;
    try {
      const code = await main([], { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} }, fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now }) }) });
      expect(code).toBe(1);
      expect(out.join("")).toContain("## Open findings");
      out.length = 0;
      expect(await main(["--html"], { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} }, fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now }) }) })).toBe(1);
      expect(out.join("")).toMatch(/^<!DOCTYPE html>/);
    } finally {
      if (before === undefined) delete process.env.BOXPILOT_AUDIT_CLOUDFLARE_TOKEN;
      else process.env.BOXPILOT_AUDIT_CLOUDFLARE_TOKEN = before;
    }
  });

  it("has no option that takes a token value", async () => {
    const err = [];
    const code = await main(["--cloudflare-token", cfToken], { stdout: { write: () => {} }, stderr: { write: (text) => err.push(text) } });
    expect(code).toBe(2);
  });
});

it("reads GitHub's expiry header", () => {
  expect(expiryOf("2027-01-15 00:00:00 UTC")).toBe("2027-01-15T00:00:00.000Z");
  expect(expiryOf("2027-01-15 06:00:00 +0600")).toBe("2027-01-15T00:00:00.000Z");
  expect(expiryOf("nonsense")).toBeNull();
});
