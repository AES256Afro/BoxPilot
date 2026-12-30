/**
 * The only code here that can change something on GitHub (ADR-024): merge an update Dependabot made,
 * ask Dependabot to redo or skip one, run failed checks or a website's deploy again, and add
 * `.github/dependabot.yml` on a branch of its own. Each is one function with a fixed method, path and
 * body, so nothing else can be asked with the token from here. The audit's reader (packages/audit)
 * stays GET only and has a token of its own.
 */
import { readBody, readLimits } from "../packages/audit/src/http.mjs";
import { isBranchName } from "../packages/audit/src/github/client.mjs";
import { createGithubRequests } from "./github-requests.mjs";

export const writerCredential = "github-updates-token";
/** The branch BoxPilot changes dependabot.yml on, and that file's two names: the only file it may write. */
export const setupBranch = "boxpilot/add-dependabot";
export const setupPaths = Object.freeze([".github/dependabot.yml", ".github/dependabot.yaml"]);
/** What BoxPilot may say to Dependabot in a comment, word for word. */
const comments = Object.freeze({
  rebase: "@dependabot rebase",
  recreate: "@dependabot recreate",
  major: "@dependabot ignore this major version",
  minor: "@dependabot ignore this minor version",
  patch: "@dependabot ignore this patch version",
});
const commitPattern = /^[0-9a-f]{40}$/;
const mergeMethods = ["merge", "squash", "rebase"];
/** The workflows BoxPilot may start: the ones named deploy, never a release's. */
const deployFile = /^\.github\/workflows\/([A-Za-z0-9._-]{0,80}deploy[A-Za-z0-9._-]{0,80}\.ya?ml)$/;
/** Where GitHub keeps the logs it redirects to. */
const logHost = /(^|\.)(blob\.core\.windows\.net|actions\.githubusercontent\.com)$/;

/** GitHub's name for the permission each change needs, for a token that lacks it. */
export const writerPermissions = Object.freeze({ merge: "Contents · Read and write", comment: "Pull requests · Read and write", rerun: "Actions · Read and write", add: "Contents · Read and write", open: "Pull requests · Read and write", workflow: "Workflows · Read and write" });

const id = (value, what) => { if (!Number.isInteger(value) || value < 1 || value > 1e15) throw new Error(`Refused: ${what} is not a number GitHub gives`); return value; };

/**
 * @param {{ token: string, fetcher?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => Date }} options
 */
export function createRepositoryWriter({ token, fetcher = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => new Date() }) {
  const { scrub, read, change, at, whoAmI } = createGithubRequests({ token, fetcher, sleep, now });
  const deploys = (repository, path) => { const file = deployFile.exec(path)?.[1]; if (!file || /release/i.test(file)) throw new Error("Refused: not a workflow that deploys a website"); return `${at(repository)}/actions/workflows/${file}`; };

  /** A read this client does not make, answered as one that failed. @returns {ReturnType<typeof read>} */
  const notAsked = async (message) => ({ ok: false, status: 0, message });

  return {
    scrub,
    whoAmI,
    repository: (repository) => read(at(repository)),
    pull: (repository, number) => read(`${at(repository)}/pulls/${id(number, "the pull request")}`),
    files: (repository, number) => read(`${at(repository)}/pulls/${id(number, "the pull request")}/files`, { per_page: 10 }),
    commits: (repository, number) => read(`${at(repository)}/pulls/${id(number, "the pull request")}/commits`, { per_page: 100 }),
    branch: (repository, branch) => (isBranchName(branch) ? read(`${at(repository)}/branches/${branch}`) : notAsked("its default branch has a name BoxPilot does not ask for")),
    commit: (repository, sha) => (commitPattern.test(sha) ? read(`${at(repository)}/commits/${sha}`) : notAsked("not a commit")),
    runs: (repository, sha) => (commitPattern.test(sha) ? read(`${at(repository)}/actions/runs`, { head_sha: sha, event: "pull_request", per_page: 50 }) : notAsked("not a commit")),
    /** Every run for a commit of the default branch, whatever started it. */
    branchRuns: (repository, sha) => (commitPattern.test(sha) ? read(`${at(repository)}/actions/runs`, { head_sha: sha, per_page: 50 }) : notAsked("not a commit")),
    /** The text of one job's log, or null. GitHub answers with an address of its log storage, which is asked without the token. */
    async log(repository, job) {
      const answer = await read(`${at(repository)}/actions/jobs/${id(job, "the job")}/logs`, {}, { redirect: "manual" });
      let place;
      try { place = new URL(answer.headers?.get("location") ?? ""); } catch { return null; }
      if (place.protocol !== "https:" || place.port || !logHost.test(place.hostname)) return null;
      try {
        const response = await fetcher(place.toString(), { method: "GET", redirect: "error", signal: AbortSignal.timeout(readLimits.timeoutMs) });
        return response.ok ? await readBody(response, readLimits.bodyBytes) : null;
      } catch { return null; }
    },
    /** A deploy workflow's text at a commit, and its runs for that commit. */
    workflow: (repository, path, sha) => { deploys(repository, path); return commitPattern.test(sha) ? read(`${at(repository)}/contents/${path}`, { ref: sha }) : notAsked("not a commit"); },
    workflowRuns: (repository, path, sha) => (commitPattern.test(sha) ? read(`${deploys(repository, path)}/runs`, { head_sha: sha, per_page: 10 }) : notAsked("not a commit")),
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
    /** Starts a deploy workflow on the default branch's newest code, or runs again the run it already had for it. */
    dispatch(repository, path, branch) {
      if (!isBranchName(branch)) throw new Error("Refused: not a branch's name");
      return change("POST", `${deploys(repository, path)}/dispatches`, { ref: branch });
    },
    runAgain: (repository, run) => change("POST", `${at(repository)}/actions/runs/${id(run, "the run")}/rerun`, null),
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
