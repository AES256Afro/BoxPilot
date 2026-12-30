/**
 * What waits to be updated in each repository the token can see: Dependabot's open pull requests and
 * whether their checks pass, its open alerts, whether it looks at every package list in the tree, and
 * when it last looked. The newest commit of the default branch is read too, so a site built from it
 * can be compared with what is live.
 *
 * Of a repository's files only the list of paths and `.github/dependabot.yml` are read. What a token
 * may not read is named with the permission it lacks, never taken as "nothing there".
 */
import { mapLimited } from "../cloudflare/collect.mjs";
import { isBranchName, isRepoName } from "./client.mjs";

const str = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : null);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Dependabot's name for each kind of package list, and the files that say a folder has one. */
const lists = [
  { ecosystem: "npm", manifest: /^package\.json$/, lock: /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/ },
  { ecosystem: "bun", manifest: /^bun\.lockb?$/ },
  { ecosystem: "composer", manifest: /^composer\.json$/ },
  { ecosystem: "uv", manifest: /^uv\.lock$/ },
  { ecosystem: "pip", manifest: /^(requirements[\w.-]*\.(txt|in)|pyproject\.toml|Pipfile)$/ },
  { ecosystem: "docker", manifest: /^([\w.-]+\.)?Dockerfile([.-][\w.-]+)?$/i },
  { ecosystem: "docker-compose", manifest: /^(docker-)?compose([.-][\w-]+)?\.ya?ml$/ },
  { ecosystem: "gomod", manifest: /^go\.mod$/ },
  { ecosystem: "cargo", manifest: /^Cargo\.toml$/, lock: /^Cargo\.lock$/ },
  { ecosystem: "bundler", manifest: /^Gemfile$/ },
];
/** A folder's list that a more specific tool owns is not also that of the general one. */
const ownedBy = { npm: "bun", pip: "uv" };
const copied = /(^|\/)(node_modules|vendor|third[_-]party|fixtures?|testdata|__fixtures__)\//;
const folderLimit = 20;
const checkedLimit = 20;
const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const configFile = /^\.github\/dependabot\.ya?ml$/;
const mergeWorkflow = /^\.github\/workflows\/[^/]*auto-?merge[^/]*\.ya?ml$/i;

/** The package lists in a tree's paths, as Dependabot names them: `[{ ecosystem, directories }]`. */
export function packageListsIn(paths) {
  const own = paths.filter((path) => !copied.test(`${path}/`));
  const found = new Map();
  for (const { ecosystem, manifest, lock } of lists) {
    const foldersWith = (pattern) => [...new Set(own.filter((path) => pattern.test(path.slice(path.lastIndexOf("/") + 1))).map((path) => `/${path.slice(0, Math.max(0, path.lastIndexOf("/")))}`))];
    // The packages of a workspace are covered by the folder that has the lock file.
    const locked = lock ? foldersWith(lock) : [];
    const folders = locked.length ? locked : foldersWith(manifest);
    if (folders.length) found.set(ecosystem, folders);
  }
  for (const [general, specific] of Object.entries(ownedBy)) {
    const left = (found.get(general) ?? []).filter((folder) => !(found.get(specific) ?? []).includes(folder));
    if (left.length) found.set(general, left);
    else found.delete(general);
  }
  if (own.some((path) => workflowFile.test(path))) found.set("github-actions", ["/"]);
  return [...found].map(([ecosystem, folders]) => ({ ecosystem, directories: folders.sort((left, right) => left.length - right.length || left.localeCompare(right)).slice(0, folderLimit) }));
}

/** The kinds of package list a dependabot.yml names. Read line by line: only this one key matters. */
export function ecosystemsOf(text) {
  return [...new Set(String(text ?? "").split("\n").flatMap((line) => line.match(/^\s*-?\s*["']?package-ecosystem["']?\s*:\s*["']?([a-z][a-z-]{1,30})["']?\s*(?:#.*)?$/)?.[1] ?? []))];
}

/** Dependabot's titles: "Bump express from 4.19.2 to 4.21.0", or "… the npm group … with 3 updates". */
function updateOf(title) {
  const one = /\b(?:bump|update)s? (\S+?)(?: requirement)? from (\S+) to (\S+?)(?: in \S+)?$/i.exec(title);
  if (one) return { package: one[1].slice(0, 200), from: one[2].slice(0, 60), to: one[3].slice(0, 60), group: null, count: 1 };
  const group = /\bbump the (\S+) group\b.*?\bwith (\d{1,4}) updates?\b/i.exec(title);
  return { package: null, from: null, to: null, group: group ? group[1].slice(0, 100) : null, count: group ? Number(group[2]) : 1 };
}

const good = new Set(["success", "skipped", "neutral"]);
/** What the newest run of each workflow says about an update's commit: passing, failing, pending or none; null when it was not read. */
function checksOf(answer) {
  if (!answer?.ok || !Array.isArray(answer.result?.workflow_runs)) return null;
  const newest = new Map();
  for (const run of answer.result.workflow_runs) if (isObject(run) && !newest.has(run.workflow_id)) newest.set(run.workflow_id, run);
  if (!newest.size) return "none";
  const states = [...newest.values()];
  if (states.some((run) => run.status === "completed" && !good.has(run.conclusion))) return "failing";
  return states.some((run) => run.status !== "completed") ? "pending" : "passing";
}

const hostOf = (value) => {
  try { return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase() || null; } catch { return null; }
};
const ranks = { low: 1, medium: 2, high: 3, critical: 4 };

/** The most alerts of one repository kept by name; the count is of all of them. */
const alertLimit = 60;
/** One alert: which package, how bad, and the first version without the problem, when there is one. */
const alertOf = (alert) => ({
  number: Number.isInteger(alert?.number) ? alert.number : null, url: str(alert?.html_url, 300), summary: str(alert?.security_advisory?.summary, 200),
  package: str(alert?.security_vulnerability?.package?.name ?? alert?.dependency?.package?.name, 200), severity: String(alert?.security_vulnerability?.severity ?? alert?.security_advisory?.severity ?? "").toLowerCase().slice(0, 20),
  fixedIn: str(alert?.security_vulnerability?.first_patched_version?.identifier, 60),
});

async function readUpdates(reader, entry) {
  const name = entry.full_name;
  const branch = str(entry.default_branch, 200);
  const base = { name, private: entry.private === true, url: str(entry.html_url, 300), defaultBranch: branch, pushedAt: str(entry.pushed_at, 40), homepage: entry.homepage ? hostOf(String(entry.homepage).slice(0, 300)) : null };
  if (entry.archived === true) return { ...base, skipped: "archived" };
  // Whoever it was forked from keeps it up to date, and Dependabot is off in a fork until asked for.
  if (entry.fork === true) return { ...base, skipped: "fork" };
  const problems = [];
  /** @template T @param {any} answer @param {string} what @param {string} permission @param {(result: any) => T} map @returns {T | null} */
  const take = (answer, what, permission, map) => {
    if (answer.ok) return map(answer.result);
    problems.push({ what, permission: answer.denied || answer.missing ? permission : null, message: answer.message ?? "it could not be read" });
    return null;
  };
  const named = isBranchName(branch);
  const [details, pulls, alerts, tree, dynamic, head, rules] = await Promise.all([
    reader.get(`/repos/${name}`),
    reader.list(`/repos/${name}/pulls`, { state: "open" }),
    reader.list(`/repos/${name}/dependabot/alerts`, { state: "open" }),
    reader.get(`/repos/${name}/git/trees/HEAD`, { recursive: "1" }),
    reader.get(`/repos/${name}/actions/runs`, { event: "dynamic", per_page: "50" }),
    named ? reader.get(`/repos/${name}/branches/${branch}`) : { ok: false, message: "its default branch has a name this reader does not ask for" },
    named ? reader.get(`/repos/${name}/rules/branches/${branch}`) : { ok: false },
  ]);

  // An empty repository answers 409 to anything about its files: nothing in it, and it was read.
  const empty = tree.status === 409;
  const paths = empty ? [] : take(tree, "its list of files", "Contents · Read", (result) => (Array.isArray(result?.tree) ? result.tree : []).map((item) => str(item?.path, 400)).filter(Boolean));
  const configPath = paths?.find((path) => configFile.test(path)) ?? null;
  let config = null;
  if (configPath) {
    const file = await reader.get(`/repos/${name}/contents/${configPath}`);
    config = take(file, configPath, "Contents · Read", (result) => ({ path: configPath, ecosystems: ecosystemsOf(Buffer.from(String(result?.content ?? ""), "base64").toString("utf8")) }));
  }

  const waiting = take(pulls, "its pull requests", "Pull requests · Read", (result) => result.filter((pull) => pull?.user?.login === "dependabot[bot]" && Number.isInteger(pull.number)));
  // One request each: a busy repository's list of runs does not reach back to an update from last month.
  const checks = await mapLimited((waiting ?? []).slice(0, checkedLimit), 4, async (pull) => (/^[0-9a-f]{40}$/.test(pull.head?.sha ?? "") ? checksOf(await reader.get(`/repos/${name}/actions/runs`, { head_sha: pull.head.sha, event: "pull_request", per_page: "50" })) : null));
  const looked = take(dynamic, "when Dependabot last looked", "Actions · Read", (result) => {
    const run = (Array.isArray(result?.workflow_runs) ? result.workflow_runs : []).find((item) => String(item?.path ?? "").startsWith("dynamic/dependabot/") && item.status === "completed");
    return { at: str(run?.created_at, 40), ok: run ? good.has(run.conclusion) : null, url: str(run?.html_url, 300) };
  });
  const open = alerts.off ? [] : take(alerts, "its Dependabot alerts", "Dependabot alerts · Read", (result) => result.map(alertOf).sort((left, right) => (ranks[right.severity] ?? 0) - (ranks[left.severity] ?? 0)));
  const setting = details.ok ? details.result ?? {} : {};
  const byProtection = head.ok ? head.result?.protection?.required_status_checks?.contexts : null;
  const byRules = rules.ok && Array.isArray(rules.result) ? rules.result.filter((rule) => rule?.type === "required_status_checks").flatMap((rule) => (Array.isArray(rule.parameters?.required_status_checks) ? rule.parameters.required_status_checks : []).map((check) => check?.context)) : [];
  return {
    ...base,
    problems,
    pulls: waiting?.map((pull, index) => ({ number: pull.number, title: str(pull.title, 200), url: str(pull.html_url, 300), createdAt: str(pull.created_at, 40), ...updateOf(String(pull.title ?? "").slice(0, 300)), checks: checks[index] ?? null })) ?? null,
    alerts: open && { count: open.length, worst: open[0]?.severity ?? null, off: alerts.off === true, list: open.slice(0, alertLimit) },
    // Whether Dependabot opens a pull request for each alert that has a fix. GitHub says so only to who may change it.
    fixes: { enabled: true, disabled: false }[setting.security_and_analysis?.dependabot_security_updates?.status] ?? null,
    lists: paths && packageListsIn(paths),
    config,
    looked,
    // What GitHub needs before it merges an update by itself: the setting, a check that must pass, and a workflow that asks.
    merge: {
      allowed: typeof setting.allow_auto_merge === "boolean" ? setting.allow_auto_merge : null,
      methods: ["merge", "squash", "rebase"].filter((method) => setting[method === "merge" ? "allow_merge_commit" : `allow_${method}_merge`] === true),
      checks: head.ok ? [...new Set([...(Array.isArray(byProtection) ? byProtection : []), ...byRules].map((check) => str(check, 200)).filter(Boolean))].slice(0, 50) : null,
      workflow: paths?.find((path) => mergeWorkflow.test(path)) ?? null,
    },
    head: empty ? null : take(head, "its newest commit", "Contents · Read", (result) => ({ sha: str(result?.commit?.sha, 40), at: str(result?.commit?.commit?.committer?.date, 40) })),
  };
}

/**
 * @param {ReturnType<typeof import("./client.mjs").createGithubReader>} reader
 * @param {{ repoLimit?: number, only?: string[] | null }} [options]
 */
export async function collectRepositoryUpdates(reader, { repoLimit = 200, only = null } = {}) {
  const me = await reader.whoAmI();
  if (!me.ok) return { ok: false, message: me.denied ? "GitHub did not accept the token: it may have expired or been revoked" : me.message, repositories: [], truncated: false };
  const listed = await reader.list("/user/repos", { affiliation: "owner", sort: "pushed" });
  if (!listed.ok) return { ok: false, message: listed.message, repositories: [], truncated: false };
  const wanted = Array.isArray(only) && only.length ? new Set(only.map((name) => name.toLowerCase())) : null;
  const entries = listed.result.filter((entry) => isObject(entry) && isRepoName(entry.full_name) && (!wanted || wanted.has(entry.full_name.toLowerCase())));
  return { ok: true, message: null, repositories: await mapLimited(entries.slice(0, repoLimit), 4, (entry) => readUpdates(reader, entry)), truncated: Boolean(listed.truncated) || entries.length > repoLimit };
}
