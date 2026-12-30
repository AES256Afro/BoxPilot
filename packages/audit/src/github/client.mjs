/**
 * GitHub's REST API, read only, on the paths below. Secret scanning alerts are always asked for with
 * hide_secret=true, so a leaked value never comes back to this server.
 */
import { createReadOnlyClient } from "../http.mjs";

const githubOrigin = "https://api.github.com";
export const githubTokenPage = "https://github.com/settings/personal-access-tokens/new";

/** A fine-grained token's repository permissions, all Read; "All repositories" or the ones to watch. */
export const githubReadPermissions = Object.freeze([
  "Repository · Metadata · Read (always on)",
  "Repository · Administration · Read",
  "Repository · Dependabot alerts · Read",
  "Repository · Secret scanning alerts · Read",
  "Repository · Code scanning alerts · Read",
  "Repository · Contents · Read",
  "Repository · Pull requests · Read",
  "Repository · Actions · Read",
]);

/** Classic scopes that let a token change something. A classic token with none of these can only read public data. */
export const githubWriteScopes = Object.freeze(["repo", "public_repo", "workflow", "delete_repo", "admin:org", "admin:repo_hook", "admin:org_hook", "admin:public_key", "admin:gpg_key", "admin:ssh_signing_key", "admin:enterprise", "write:org", "write:packages", "write:discussion", "write:repo_hook", "write:public_key", "write:gpg_key", "delete:packages", "user", "gist", "codespace", "project"]);

const owner = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const repo = "[A-Za-z0-9._-]{1,100}";
const branch = "[A-Za-z0-9._-]{1,100}";
export const githubReadPaths = Object.freeze([
  /^\/user$/,
  /^\/user\/repos$/,
  new RegExp(`^/repos/${owner}/${repo}$`),
  new RegExp(`^/repos/${owner}/${repo}/vulnerability-alerts$`),
  new RegExp(`^/repos/${owner}/${repo}/dependabot/alerts$`),
  new RegExp(`^/repos/${owner}/${repo}/secret-scanning/alerts$`),
  // One alert, read with its value only to ask the key's issuer whose it is (ADR-021, addendum).
  new RegExp(`^/repos/${owner}/${repo}/secret-scanning/alerts/\\d{1,9}$`),
  // Where a secret alert was found (path, line, commit; never the value), and who made that commit.
  new RegExp(`^/repos/${owner}/${repo}/secret-scanning/alerts/\\d{1,9}/locations$`),
  new RegExp(`^/repos/${owner}/${repo}/commits/[0-9a-f]{7,40}$`),
  new RegExp(`^/repos/${owner}/${repo}/code-scanning/alerts$`),
  // What waits to be updated (ADR-021, second addendum). Contents access could read every file: only
  // the list of paths and Dependabot's own settings file are on this list.
  new RegExp(`^/repos/${owner}/${repo}/pulls$`),
  new RegExp(`^/repos/${owner}/${repo}/actions/runs$`),
  new RegExp(`^/repos/${owner}/${repo}/git/trees/HEAD$`),
  new RegExp(`^/repos/${owner}/${repo}/contents/\\.github/dependabot\\.ya?ml$`),
  // Which Worker a repository is the source of, and the workflow that deploys it (ADR-025): only the
  // Worker's name and how the workflow starts are kept of them.
  new RegExp(`^/repos/${owner}/${repo}/contents/(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}/){0,4}(?:wrangler\\.(?:toml|jsonc?)|cloudflare\\.config\\.(?:ts|js|mjs))$`),
  new RegExp(`^/repos/${owner}/${repo}/contents/\\.github/workflows/[A-Za-z0-9._-]{0,80}deploy[A-Za-z0-9._-]{0,80}\\.ya?ml$`),
  // The newest commit of one folder, whether GitHub makes security updates, and which files name a Worker.
  new RegExp(`^/repos/${owner}/${repo}/commits$`),
  new RegExp(`^/repos/${owner}/${repo}/automated-security-fixes$`),
  /^\/search\/code$/,
  new RegExp(`^/repos/${owner}/${repo}/branches/${branch}$`),
  new RegExp(`^/repos/${owner}/${repo}/rules/branches/${branch}$`),
]);

export const isRepoName = (value) => typeof value === "string" && new RegExp(`^${owner}/${repo}$`).test(value) && !value.includes("..");

export const isBranchName = (value) => typeof value === "string" && new RegExp(`^${branch}$`).test(value) && !value.includes("..");

/** GitHub writes the expiry as "2027-01-15 00:00:00 UTC" (sometimes with an offset instead of UTC). */
export function expiryOf(header) {
  if (typeof header !== "string" || !header.trim()) return null;
  const at = Date.parse(header.trim().replace(" UTC", "Z").replace(/^(\d{4}-\d\d-\d\d) /, "$1T").replace(/ ([+-]\d{4})$/, "$1"));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

const pagingKeys = new Set(["page", "per_page", "after", "before", "state", "hide_secret", "sort", "direction", "visibility", "affiliation"]);

/**
 * The query of a `Link` header's rel="next" URL, when it is GitHub's own and for the same path.
 * GitHub writes a repository's lists there by its number (/repositories/123/pulls), whatever was asked.
 */
export function nextQuery(link, path) {
  if (typeof link !== "string") return null;
  const match = /<([^>]+)>;\s*rel="next"/.exec(link);
  if (!match) return null;
  let url;
  try { url = new URL(match[1]); } catch { return null; }
  const numbered = path.startsWith("/repos/") ? path.split("/").slice(4).join("/") : null;
  if (url.origin !== githubOrigin || (url.pathname !== path && !(numbered && new RegExp("^/repositories/\\d{1,15}/").test(url.pathname) && url.pathname.split("/").slice(3).join("/") === numbered))) return null;
  const query = {};
  for (const [key, value] of url.searchParams) if (pagingKeys.has(key)) query[key] = value.slice(0, 200);
  return query;
}

function interpret(response, data) {
  // 204 is GitHub's "yes" for vulnerability-alerts: enabled, no body.
  if (response.status === 204) return { ok: true, result: true };
  if (response.ok) return { ok: true, result: data };
  const said = typeof data?.message === "string" ? data.message.slice(0, 300) : "";
  // "Dependabot alerts are disabled for this repository", "Secret scanning is disabled on this
  // repository", "Code scanning is not enabled": GitHub answers 403 or 404 for a feature that is off,
  // which is not the token lacking a permission.
  const off = (response.status === 403 || response.status === 404) && /\b(is disabled|are disabled|not enabled|must be enabled)\b/i.test(said);
  return { ok: false, off, message: `GitHub answered HTTP ${response.status}${said ? `: ${said}` : ""}` };
}

/**
 * @param {{ token: string, fetcher?: typeof fetch, sleep?: (ms: number) => Promise<void>, maxPages?: number }} options
 */
export function createGithubReader({ token, fetcher, sleep, maxPages = 10 }) {
  const client = createReadOnlyClient({
    origin: githubOrigin, allow: githubReadPaths, token, fetcher, sleep, name: "GitHub",
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "boxpilot-audit" },
  });
  const get = (path, query = {}) => client.get(path, { query, interpret });

  /**
   * Every page of a list, following GitHub's `Link: rel="next"`: some lists page by number and some
   * (Dependabot alerts) only by cursor, and refuse `page`. The next page's query is taken from the
   * link only for the same path, and only its known keys, so a link cannot send the reader elsewhere.
   */
  async function list(path, query = {}, perPage = 100) {
    const all = [];
    /** @type {Record<string, any>} */
    let ask = { ...query, per_page: perPage };
    for (let page = 1; page <= maxPages; page += 1) {
      const answer = await get(path, ask);
      if (!answer.ok) return answer;
      if (!Array.isArray(answer.result)) return { ok: false, status: answer.status, message: "GitHub's answer was not a list" };
      all.push(...answer.result);
      const next = nextQuery(answer.headers?.get?.("link"), path);
      if (!next || !answer.result.length) return { ok: true, result: all };
      ask = next;
    }
    return { ok: true, result: all, truncated: true };
  }

  /** Who the token is, and what GitHub says about it in the headers: classic scopes and expiry. */
  async function whoAmI() {
    const answer = await get("/user");
    if (!answer.ok) return answer;
    const scopes = answer.headers?.get?.("x-oauth-scopes");
    const expires = answer.headers?.get?.("github-authentication-token-expiration");
    return {
      ok: true,
      login: typeof answer.result?.login === "string" ? answer.result.login.slice(0, 39) : null,
      kind: scopes === null || scopes === undefined ? "fine-grained" : "classic",
      scopes: typeof scopes === "string" ? scopes.split(",").map((scope) => scope.trim()).filter(Boolean) : null,
      expiresOn: expiryOf(expires),
    };
  }

  return { get, list, whoAmI, requests: client.requests };
}
