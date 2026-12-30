/**
 * How BoxPilot's two GitHub clients that can change something send a request: to one origin, with no
 * redirect followed while the token rides along, a second apart, and with the token out of every
 * message. What may be changed is each client's own list (server/repository-writer.mjs, ADR-024;
 * server/repository-settings.mjs, ADR-025).
 */
import { readBody, readLimits } from "../packages/audit/src/http.mjs";
import { expiryOf, isRepoName } from "../packages/audit/src/github/client.mjs";

const origin = "https://api.github.com";

/** @param {{ token: string, fetcher?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => Date }} options */
export function createGithubRequests({ token, fetcher = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => new Date() }) {
  if (typeof token !== "string" || !/^\S{20,4096}$/.test(token)) throw new Error("No usable GitHub token");
  /** One line of text without the token; a longer `limit` keeps the lines of a log. */
  const scrub = (text, limit = 300) => { const clean = String(text ?? "").split(token).join("[token]"); return (limit > 300 ? clean : clean.replace(/\s+/g, " ").trim()).slice(0, limit); };
  let changedAt = 0;

  /** @returns {Promise<{ ok: boolean, status: number, message: string | null, result?: any, limited?: boolean, denied?: boolean, headers?: Headers }>} */
  async function once(method, path, { query = {}, body = null, redirect = /** @type {"error" | "manual"} */ ("error") } = {}) {
    const url = new URL(`${origin}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    let response;
    try {
      response = await fetcher(url.toString(), {
        method, redirect, signal: AbortSignal.timeout(readLimits.timeoutMs),
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "boxpilot-updates", Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      return { ok: false, status: 0, message: scrub(`GitHub could not be reached: ${error?.cause?.code ?? error?.message ?? "network error"}`) };
    }
    let data = null;
    try { const text = await readBody(response, readLimits.bodyBytes); data = text ? JSON.parse(text) : null; } catch { data = null; }
    const said = typeof data?.message === "string" ? data.message : "";
    // A spent limit answers 403 as well: that is "later", not a permission the token lacks.
    const limited = response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || Boolean(response.headers.get("retry-after")) || /rate limit/i.test(said)));
    return { ok: response.ok, status: response.status, result: data, limited, denied: !limited && (response.status === 401 || response.status === 403), message: response.ok ? null : scrub(`GitHub answered HTTP ${response.status}${said ? `: ${said}` : ""}`), headers: response.headers };
  }

  /** @param {string} path @param {Record<string, any>} [query] @param {{ redirect?: "error" | "manual" }} [options] */
  const read = (path, query, options = {}) => once("GET", path, { query, ...options });
  /** GitHub asks for a second between changes; without it a long list runs into its limit. */
  async function change(method, path, body) {
    const wait = changedAt + 1000 - now().getTime();
    if (wait > 0) await sleep(wait);
    const answer = await once(method, path, { body });
    changedAt = now().getTime();
    return answer;
  }
  /** @param {string} repository */
  const at = (repository) => { if (!isRepoName(repository)) throw new Error("Refused: not a repository's name"); return `/repos/${repository}`; };
  /** Who the token is. A classic token cannot be limited to a few permissions, so its kind is told. */
  async function whoAmI() {
    const answer = await read("/user");
    return { ...answer, login: typeof answer.result?.login === "string" ? answer.result.login.slice(0, 39) : null, classic: (answer.headers?.get("x-oauth-scopes") ?? null) !== null, expiresOn: expiryOf(answer.headers?.get("github-authentication-token-expiration")) };
  }
  return { scrub, read, change, at, whoAmI };
}
