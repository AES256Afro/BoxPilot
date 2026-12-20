/**
 * GitHub's REST API, read only, on the paths below. Secret scanning alerts are always asked for with
 * hide_secret=true, so a leaked value never comes back to this server.
 */
import { createReadOnlyClient } from "../http.mjs";

export const githubOrigin = "https://api.github.com";
export const githubTokenPage = "https://github.com/settings/personal-access-tokens/new";

/** A fine-grained token's repository permissions, all Read; "All repositories" or the ones to watch. */
export const githubReadPermissions = Object.freeze([
  "Repository · Metadata · Read (always on)",
  "Repository · Administration · Read",
  "Repository · Dependabot alerts · Read",
  "Repository · Secret scanning alerts · Read",
  "Repository · Code scanning alerts · Read",
]);

/** Classic scopes that let a token change something. A classic token with none of these can only read public data. */
export const githubWriteScopes = Object.freeze(["repo", "public_repo", "workflow", "delete_repo", "admin:org", "admin:repo_hook", "admin:org_hook", "admin:public_key", "admin:gpg_key", "admin:ssh_signing_key", "admin:enterprise", "write:org", "write:packages", "write:discussion", "write:repo_hook", "write:public_key", "write:gpg_key", "delete:packages", "user", "gist", "codespace", "project"]);

const owner = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const repo = "[A-Za-z0-9._-]{1,100}";
export const githubReadPaths = Object.freeze([
  /^\/user$/,
  /^\/user\/repos$/,
  new RegExp(`^/repos/${owner}/${repo}$`),
  new RegExp(`^/repos/${owner}/${repo}/vulnerability-alerts$`),
  new RegExp(`^/repos/${owner}/${repo}/dependabot/alerts$`),
  new RegExp(`^/repos/${owner}/${repo}/secret-scanning/alerts$`),
  new RegExp(`^/repos/${owner}/${repo}/code-scanning/alerts$`),
]);

export const isRepoName = (value) => typeof value === "string" && new RegExp(`^${owner}/${repo}$`).test(value) && !value.includes("..");

/** GitHub writes the expiry as "2027-01-15 00:00:00 UTC" (sometimes with an offset instead of UTC). */
export function expiryOf(header) {
  if (typeof header !== "string" || !header.trim()) return null;
  const at = Date.parse(header.trim().replace(" UTC", "Z").replace(/^(\d{4}-\d\d-\d\d) /, "$1T").replace(/ ([+-]\d{4})$/, "$1"));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function interpret(response, data) {
  // 204 is GitHub's "yes" for vulnerability-alerts: enabled, no body.
  if (response.status === 204) return { ok: true, result: true };
  if (response.ok) return { ok: true, result: data };
  const said = typeof data?.message === "string" ? data.message.slice(0, 300) : "";
  return { ok: false, message: `GitHub answered HTTP ${response.status}${said ? `: ${said}` : ""}` };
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

  async function list(path, query = {}, perPage = 100) {
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const answer = await get(path, { ...query, page, per_page: perPage });
      if (!answer.ok) return answer;
      if (!Array.isArray(answer.result)) return { ok: false, status: answer.status, message: "GitHub's answer was not a list" };
      all.push(...answer.result);
      if (answer.result.length < perPage) return { ok: true, result: all };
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
