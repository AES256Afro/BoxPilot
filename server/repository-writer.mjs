/**
 * The only code here that can change something on GitHub (ADR-024): merge an update Dependabot made,
 * ask Dependabot to redo or skip one, run failed checks again, and add `.github/dependabot.yml` on a
 * branch of its own. Each is one function with a fixed method, path and body, so nothing else can be
 * asked with the token from here. The audit's reader (packages/audit) stays GET only and has a token
 * of its own.
 */
import { readBody, readLimits } from "../packages/audit/src/http.mjs";
import { expiryOf, isBranchName, isRepoName } from "../packages/audit/src/github/client.mjs";

const origin = "https://api.github.com";
export const writerCredential = "github-updates-token";
/** The branch BoxPilot changes dependabot.yml on, and that file's two names: the only file it may write. */
export const setupBranch = "boxpilot/add-dependabot";
export const setupPaths = Object.freeze([".github/dependabot.yml", ".github/dependabot.yaml"]);
/** What BoxPilot may say to Dependabot in a comment, word for word. */
const comments = Object.freeze({
  rebase: "@dependabot rebase",
  major: "@dependabot ignore this major version",
  minor: "@dependabot ignore this minor version",
  patch: "@dependabot ignore this patch version",
});
const commitPattern = /^[0-9a-f]{40}$/;
const mergeMethods = ["merge", "squash", "rebase"];

/** GitHub's name for the permission each change needs, for a token that lacks it. */
export const writerPermissions = Object.freeze({ merge: "Contents · Read and write", comment: "Pull requests · Read and write", rerun: "Actions · Read and write", add: "Contents · Read and write", open: "Pull requests · Read and write", workflow: "Workflows · Read and write" });

const id = (value, what) => { if (!Number.isInteger(value) || value < 1 || value > 1e15) throw new Error(`Refused: ${what} is not a number GitHub gives`); return value; };

/**
 * @param {{ token: string, fetcher?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => Date }} options
 */
export function createRepositoryWriter({ token, fetcher = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => new Date() }) {
  if (typeof token !== "string" || !/^\S{20,4096}$/.test(token)) throw new Error("No usable GitHub token");
  const scrub = (text) => String(text ?? "").split(token).join("[token]").replace(/\s+/g, " ").trim().slice(0, 300);
  let changedAt = 0;

  /** @returns {Promise<{ ok: boolean, status: number, message: string | null, result?: any, limited?: boolean, denied?: boolean, headers?: Headers }>} */
  async function once(method, path, { query = {}, body = null } = {}) {
    const url = new URL(`${origin}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    let response;
    try {
      response = await fetcher(url.toString(), {
        method, redirect: "error", signal: AbortSignal.timeout(readLimits.timeoutMs),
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

  const read = (path, query) => once("GET", path, { query });
  /** GitHub asks for a second between changes; without it a long list runs into its limit. */
  async function change(method, path, body) {
    const wait = changedAt + 1000 - now().getTime();
    if (wait > 0) await sleep(wait);
    const answer = await once(method, path, { body });
    changedAt = now().getTime();
    return answer;
  }
  const at = (repository) => { if (!isRepoName(repository)) throw new Error("Refused: not a repository's name"); return `/repos/${repository}`; };

  /** A read this client does not make, answered as one that failed. @returns {ReturnType<typeof once>} */
  const notAsked = async (message) => ({ ok: false, status: 0, message });

  return {
    scrub,
    /** Who the token is. A classic token cannot be limited to these changes, so its kind is told. */
    async whoAmI() {
      const answer = await read("/user");
      return { ...answer, login: typeof answer.result?.login === "string" ? answer.result.login.slice(0, 39) : null, classic: (answer.headers?.get("x-oauth-scopes") ?? null) !== null, expiresOn: expiryOf(answer.headers?.get("github-authentication-token-expiration")) };
    },
    repository: (repository) => read(at(repository)),
    pull: (repository, number) => read(`${at(repository)}/pulls/${id(number, "the pull request")}`),
    files: (repository, number) => read(`${at(repository)}/pulls/${id(number, "the pull request")}/files`, { per_page: 10 }),
    commits: (repository, number) => read(`${at(repository)}/pulls/${id(number, "the pull request")}/commits`, { per_page: 100 }),
    branch: (repository, branch) => (isBranchName(branch) ? read(`${at(repository)}/branches/${branch}`) : notAsked("its default branch has a name BoxPilot does not ask for")),
    commit: (repository, sha) => (commitPattern.test(sha) ? read(`${at(repository)}/commits/${sha}`) : notAsked("not a commit")),
    runs: (repository, sha) => (commitPattern.test(sha) ? read(`${at(repository)}/actions/runs`, { head_sha: sha, event: "pull_request", per_page: 50 }) : notAsked("not a commit")),
    tree: (repository, sha) => (commitPattern.test(sha) ? read(`${at(repository)}/git/trees/${sha}`, { recursive: 1 }) : notAsked("not a commit")),
    config: (repository, path, sha) => (setupPaths.includes(path) && commitPattern.test(sha) ? read(`${at(repository)}/contents/${path}`, { ref: sha }) : notAsked("not dependabot.yml")),
    jobs: (repository, run) => read(`${at(repository)}/actions/runs/${id(run, "the run")}/jobs`, { filter: "latest", per_page: 50 }),

    /** Merges only the commit whose checks were read: GitHub refuses when the branch has moved since. */
    merge(repository, number, { sha, method }) {
      if (!commitPattern.test(sha) || !mergeMethods.includes(method)) throw new Error("Refused: a merge names its commit and one of GitHub's ways to merge");
      return change("PUT", `${at(repository)}/pulls/${id(number, "the pull request")}/merge`, { sha, merge_method: method });
    },
    /** @param {string} repository @param {number} number @param {keyof typeof comments} what */
    tellDependabot(repository, number, what) {
      if (!Object.hasOwn(comments, what)) throw new Error("Refused: not one of the things BoxPilot asks Dependabot");
      return change("POST", `${at(repository)}/issues/${id(number, "the pull request")}/comments`, { body: comments[what] });
    },
    rerun: (repository, run) => change("POST", `${at(repository)}/actions/runs/${id(run, "the run")}/rerun-failed-jobs`, null),
    /** One new branch from `sha`, dependabot.yml on it, one pull request: never the default branch. */
    addBranch(repository, sha) {
      if (!commitPattern.test(sha)) throw new Error("Refused: not a commit");
      return change("POST", `${at(repository)}/git/refs`, { ref: `refs/heads/${setupBranch}`, sha });
    },
    /** `before` is the file's own SHA when it is there already, so a change made meanwhile is not lost. */
    writeConfig(repository, path, text, before = null) {
      if (!setupPaths.includes(path)) throw new Error("Refused: BoxPilot writes dependabot.yml and no other file");
      return change("PUT", `${at(repository)}/contents/${path}`, { message: "Look for new versions with Dependabot", branch: setupBranch, content: Buffer.from(String(text), "utf8").toString("base64"), ...(before ? { sha: before } : {}) });
    },
    openPull(repository, base) {
      if (!isBranchName(base)) throw new Error("Refused: not a branch's name");
      return change("POST", `${at(repository)}/pulls`, { title: "Look for new versions with Dependabot", head: setupBranch, base, body: "Has Dependabot look every weekday at the packages in this repository, and open a pull request for each new version. Opened by BoxPilot, Updates." });
    },
    findPull: (repository, owner) => read(`${at(repository)}/pulls`, { state: "open", head: `${owner}:${setupBranch}`, per_page: 5 }),
  };
}
