/**
 * What waits to be updated in each repository the token can see: Dependabot's open pull requests and
 * whether their checks pass, its open alerts, whether it looks at every package list in the tree, and
 * when it last looked. The newest commit of the default branch is read too, so a site built from it
 * can be compared with what is live.
 *
 * Of a repository's files only the list of paths, `.github/dependabot.yml`, the Cloudflare config
 * that names a Worker and the workflow that deploys it are read. What a token may not read is named
 * with the permission it lacks, never taken as "nothing there".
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

/** The files that say which Worker a folder is the source of. A copy inside a dependency is not one. */
const workerConfigsIn = (paths) => paths.filter((path) => /(^|\/)(wrangler\.(toml|jsonc?)|cloudflare\.config\.(ts|js|mjs))$/.test(path) && !copied.test(`${path}/`) && path.split("/").length <= 5).slice(0, 10);
const workerName = /^[A-Za-z0-9_-]{1,64}$/;
/** JSON with comments and trailing commas, as Wrangler takes it. Null when it is not that. */
function looseJson(text) {
  const plain = text.replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith("\"") ? part : " ")).replace(/"(?:[^"\\\n]|\\.)*"|,(?=\s*[}\]])/g, (part) => (part === "," ? "" : part));
  try { return JSON.parse(plain); } catch { return null; }
}
/** The Worker a config is for, and the tool that deploys it: `{ name, folder, tool }`, or null when it does not say plainly. */
export function workerOf(path, text) {
  const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const file = path.slice(path.lastIndexOf("/") + 1);
  let name = null;
  if (file.endsWith(".toml")) name = /^\s*name\s*=\s*["']([^"'\n]+)["']/m.exec(String(text).split(/^\s*\[/m)[0])?.[1] ?? null;
  else if (file.startsWith("wrangler")) name = looseJson(String(text))?.name ?? null;
  else {
    // A program, so only one that names a single thing says which Worker it is.
    const named = [...String(text).matchAll(/^[^\n/]*\bname\s*:\s*["']([^"'\n]+)["']/gm)].map((match) => match[1]);
    name = named.length === 1 ? named[0] : null;
  }
  return typeof name === "string" && workerName.test(name) ? { name, folder, tool: file.startsWith("wrangler") ? "wrangler" : "cf" } : null;
}

/** Scripts that deploy by hand: one may add to a website what is not in the repository, so a build from it would differ. */
const deployScriptsIn = (paths) => paths.filter((path) => /(^|\/)deploy[\w.-]*\.(sh|mjs|cjs|js|ts|py|ps1)$/i.test(path) && !copied.test(`${path}/`)).slice(0, 5);
const deployWorkflowsIn = (paths) => paths.filter((path) => /^\.github\/workflows\/[A-Za-z0-9._-]*deploy[A-Za-z0-9._-]*\.ya?ml$/.test(path)).slice(0, 5);
/** How a workflow that deploys to Cloudflare starts: `{ path, name, dispatch }`, or null when it is not one that runs for the default branch. */
export function deployOf(path, text) {
  const lines = String(text).split("\n").map((line) => line.replace(/(^|\s)#.*$/, "")).join("\n");
  if (!/\bwrangler(?:@[\w.-]+)?\s+(?:pages\s+)?deploy\b|\bcf\s+deploy\b|cloudflare\/(?:wrangler|pages)-action/.test(lines)) return null;
  const starts = /^(?:on|"on"|'on')\s*:([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(lines)?.[1] ?? "";
  const dispatch = /\bworkflow_dispatch\b/.test(starts);
  const pushed = /\bpush\b/.test(starts) && !(/\btags\s*:/.test(starts) && !/\bbranches\s*:/.test(starts));
  if (!dispatch && !pushed) return null;
  return { path, name: str(/^name\s*:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(lines)?.[1], 100) ?? path.slice(path.lastIndexOf("/") + 1), dispatch };
}

/** Dependabot's titles: "Bump express from 4.19.2 to 4.21.0", or "… the npm group … with 3 updates". */
function updateOf(title) {
  const one = /\b(?:bump|update)s? (\S+?)(?: requirement)? from (\S+) to (\S+?)(?: in \S+)?$/i.exec(title);
  if (one) return { package: one[1].slice(0, 200), from: one[2].slice(0, 60), to: one[3].slice(0, 60), group: null, count: 1 };
  const group = /\bbump the (\S+) group\b.*?\bwith (\d{1,4}) updates?\b/i.exec(title);
  return { package: null, from: null, to: null, group: group ? group[1].slice(0, 100) : null, count: group ? Number(group[2]) : 1 };
}

const good = new Set(["success", "skipped", "neutral"]);
/** The newest run of each workflow for a commit; null when they were not read. */
function newestRuns(answer) {
  if (!answer?.ok || !Array.isArray(answer.result?.workflow_runs)) return null;
  const newest = new Map();
  for (const run of answer.result.workflow_runs) if (isObject(run) && !newest.has(run.workflow_id)) newest.set(run.workflow_id, run);
  return [...newest.values()];
}
const failed = (run) => run.status === "completed" && !good.has(run.conclusion);
/** What those runs say about an update: passing, failing, pending or none, and which workflows fail. */
function checksOf(answer) {
  const runs = newestRuns(answer);
  if (!runs) return { checks: null, failing: [] };
  const failing = runs.filter(failed).map((run) => run.workflow_id);
  return { checks: !runs.length ? "none" : failing.length ? "failing" : runs.some((run) => run.status !== "completed") ? "pending" : "passing", failing };
}

const hostOf = (value) => {
  try { return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase() || null; } catch { return null; }
};
const ranks = { low: 1, medium: 2, high: 3, critical: 4 };

const parts = (version) => String(version ?? "").replace(/^v/i, "").split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
/** The higher of two versions, by their numbers. */
function higher(left, right) {
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0) ? left : right;
  return left ?? right;
}
/** One alert: which package in which file, how bad, and the first version without the problem, when there is one. */
const alertOf = (alert) => ({
  package: str(alert?.security_vulnerability?.package?.name ?? alert?.dependency?.package?.name, 200), manifest: str(alert?.dependency?.manifest_path, 300),
  severity: String(alert?.security_vulnerability?.severity ?? alert?.security_advisory?.severity ?? "").toLowerCase().slice(0, 20),
  fixedIn: str(alert?.security_vulnerability?.first_patched_version?.identifier, 60), development: alert?.dependency?.scope === "development",
});
/**
 * The alerts by package: one package often has many, and one newer version ends them together.
 * `fixedIn` is the lowest version that ends every alert with a fix; `unfixed` counts those without.
 */
function byPackage(alerts) {
  const groups = new Map();
  for (const alert of alerts) {
    const key = `${alert.package}\n${alert.manifest}`;
    const group = groups.get(key) ?? { package: alert.package, manifest: alert.manifest, severity: alert.severity, count: 0, unfixed: 0, fixedIn: null, development: true };
    group.count += 1;
    if (alert.fixedIn) group.fixedIn = group.fixedIn ? higher(group.fixedIn, alert.fixedIn) : alert.fixedIn; else group.unfixed += 1;
    group.development &&= alert.development;
    groups.set(key, group);
  }
  return [...groups.values()].sort((left, right) => (ranks[right.severity] ?? 0) - (ranks[left.severity] ?? 0) || right.count - left.count);
}
/** The most packages of one repository kept by name. */
const packageLimit = 200;

const textOf = (file) => Buffer.from(String(file?.content ?? ""), "base64").toString("utf8");

/** Whether GitHub makes a pull request for each alert with a fix, and whether it stopped because nobody merged them. Null when it did not say. */
function fixesOf(answer, setting, alertsOff) {
  if (answer.ok && typeof answer.result?.enabled === "boolean") return { on: answer.result.enabled, paused: answer.result.paused === true };
  if (alertsOff) return { on: false, paused: false };
  const status = { enabled: true, disabled: false }[setting.security_and_analysis?.dependabot_security_updates?.status];
  return status === undefined ? null : { on: status, paused: false };
}

async function readUpdates(reader, entry, folders) {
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
  const [details, pulls, alerts, tree, dynamic, head, rules, security] = await Promise.all([
    reader.get(`/repos/${name}`),
    reader.list(`/repos/${name}/pulls`, { state: "open" }),
    reader.list(`/repos/${name}/dependabot/alerts`, { state: "open" }),
    reader.get(`/repos/${name}/git/trees/HEAD`, { recursive: "1" }),
    reader.get(`/repos/${name}/actions/runs`, { event: "dynamic", per_page: "50" }),
    named ? reader.get(`/repos/${name}/branches/${branch}`) : { ok: false, message: "its default branch has a name this reader does not ask for" },
    named ? reader.get(`/repos/${name}/rules/branches/${branch}`) : { ok: false },
    reader.get(`/repos/${name}/automated-security-fixes`),
  ]);

  // An empty repository answers 409 to anything about its files: nothing in it, and it was read.
  const empty = tree.status === 409;
  const paths = empty ? [] : take(tree, "its list of files", "Contents · Read", (result) => (Array.isArray(result?.tree) ? result.tree : []).map((item) => str(item?.path, 400)).filter(Boolean));
  const configPath = paths?.find((path) => configFile.test(path)) ?? null;
  let config = null;
  if (configPath) {
    const file = await reader.get(`/repos/${name}/contents/${configPath}`);
    config = take(file, configPath, "Contents · Read", (result) => ({ path: configPath, ecosystems: ecosystemsOf(textOf(result)) }));
  }
  // A config that cannot be read leaves its website without a repository, which its row says.
  const read = (found, of) => mapLimited(found, 2, async (path) => { const file = await reader.get(`/repos/${name}/contents/${path}`); return file.ok ? of(path, textOf(file.result)) : null; });
  const workers = (await read(workerConfigsIn(paths ?? []), workerOf)).filter(Boolean);
  const deploys = (await read(deployWorkflowsIn(paths ?? []), deployOf)).filter(Boolean);

  // One repository can hold several websites: a site is behind only when its own folder changed.
  const newestIn = async (folder) => {
    const answer = await reader.get(`/repos/${name}/commits`, { path: folder, per_page: "1" });
    const commit = answer.ok ? answer.result?.[0] : null;
    return commit?.sha ? [folder, { sha: str(commit.sha, 40), at: str(commit.commit?.committer?.date, 40) }] : null;
  };

  const waiting = take(pulls, "its pull requests", "Pull requests · Read", (result) => result.filter((pull) => pull?.user?.login === "dependabot[bot]" && Number.isInteger(pull.number)));
  // One request each: a busy repository's list of runs does not reach back to an update from last month.
  const checks = await mapLimited((waiting ?? []).slice(0, checkedLimit), 4, async (pull) => (/^[0-9a-f]{40}$/.test(pull.head?.sha ?? "") ? checksOf(await reader.get(`/repos/${name}/actions/runs`, { head_sha: pull.head.sha, event: "pull_request", per_page: "50" })) : null));
  // A check that fails on the default branch as well says nothing about the update.
  const headSha = head.ok && /^[0-9a-f]{40}$/.test(head.result?.commit?.sha ?? "") ? head.result.commit.sha : null;
  const onDefault = headSha && checks.some((entry) => entry?.failing.length) ? newestRuns(await reader.get(`/repos/${name}/actions/runs`, { head_sha: headSha, per_page: "50" })) ?? [] : [];
  const failsAnyway = (entry) => Boolean(entry?.failing.length) && entry.failing.every((workflow) => onDefault.some((run) => run.workflow_id === workflow && failed(run)));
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
    pulls: waiting?.map((pull, index) => ({ number: pull.number, title: str(pull.title, 200), url: str(pull.html_url, 300), createdAt: str(pull.created_at, 40), ...updateOf(String(pull.title ?? "").slice(0, 300)), checks: checks[index]?.checks ?? null, failsAnyway: failsAnyway(checks[index]) })) ?? null,
    alerts: open && { count: open.length, worst: open[0]?.severity ?? null, off: alerts.off === true, packages: byPackage(open).slice(0, packageLimit) },
    fixes: fixesOf(security, setting, alerts.off === true),
    lists: paths && packageListsIn(paths),
    config,
    workers,
    deploys,
    scripts: deployScriptsIn(paths ?? []),
    looked,
    // What GitHub needs before it merges an update by itself: the setting, a check that must pass, and a workflow that asks.
    merge: {
      allowed: typeof setting.allow_auto_merge === "boolean" ? setting.allow_auto_merge : null,
      methods: ["merge", "squash", "rebase"].filter((method) => setting[method === "merge" ? "allow_merge_commit" : `allow_${method}_merge`] === true),
      checks: head.ok ? [...new Set([...(Array.isArray(byProtection) ? byProtection : []), ...byRules].map((check) => str(check, 200)).filter(Boolean))].slice(0, 50) : null,
      workflow: paths?.find((path) => mergeWorkflow.test(path)) ?? null,
    },
    folders: Object.fromEntries((await Promise.all([...new Set([...workers.map((worker) => worker.folder), ...folders].filter(Boolean))].slice(0, 20).map(newestIn))).filter(Boolean)),
    head: empty ? null : take(head, "its newest commit", "Contents · Read", (result) => ({ sha: str(result?.commit?.sha, 40), at: str(result?.commit?.commit?.committer?.date, 40) })),
  };
}

/** Reads with the first token, and with the second only what the first may not. Both readers have GET and the same paths. */
function withSpare(reader, spare) {
  if (!spare) return reader;
  const either = (ask) => async (...query) => {
    const answer = await ask(reader)(...query);
    if (answer.ok || answer.off || !(answer.denied || answer.missing)) return answer;
    const again = await ask(spare)(...query);
    return again.ok || again.off ? again : answer;
  };
  return { get: either((one) => one.get), list: either((one) => one.list) };
}

/**
 * @param {ReturnType<typeof import("./client.mjs").createGithubReader>} reader
 * @param {{ repoLimit?: number, only?: string[] | null, spare?: ReturnType<typeof import("./client.mjs").createGithubReader> | null, folders?: Record<string, string[]> }} [options] spare: a second reader for what the first token may not read; folders: by repository, the folders its websites are built from
 */
export async function collectRepositoryUpdates(reader, { repoLimit = 200, only = null, spare = null, folders = {} } = {}) {
  const me = await reader.whoAmI();
  if (!me.ok) return { ok: false, message: me.denied ? "GitHub did not accept the token: it may have expired or been revoked" : me.message, repositories: [], truncated: false };
  const listed = await reader.list("/user/repos", { affiliation: "owner", sort: "pushed" });
  if (!listed.ok) return { ok: false, message: listed.message, repositories: [], truncated: false };
  const both = withSpare(reader, spare);
  const wanted = Array.isArray(only) && only.length ? new Set(only.map((name) => name.toLowerCase())) : null;
  const entries = listed.result.filter((entry) => isObject(entry) && isRepoName(entry.full_name) && (!wanted || wanted.has(entry.full_name.toLowerCase())));
  return { ok: true, message: null, repositories: await mapLimited(entries.slice(0, repoLimit), 4, (entry) => readUpdates(both, entry, folders[entry.full_name] ?? [])), truncated: Boolean(listed.truncated) || entries.length > repoLimit };
}

/** What a file that names a Worker is worth as evidence: its config or deploy script, then a readme. A note about it is none. */
const evidence = (path) => (/(^|\/)(package\.json|wrangler\.[a-z]+|cloudflare\.config\.[a-z]+)$|deploy|\.github\/workflows\//i.test(path) ? 2 : /(^|\/)readme(\.[a-z]+)?$/i.test(path) ? 1 : 0);
/** GitHub allows ten searches of code a minute. */
const searchPauseMs = 6_500;
/**
 * Which of the owner's repositories name a Worker, for the owner to choose from: a Worker deployed
 * from somebody's computer says nowhere what it was built from. Only file names are kept.
 * @param {ReturnType<typeof import("./client.mjs").createGithubReader>} reader
 * @param {{ workers: string[], repositories: string[], sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<Record<string, Array<{ repository: string, path: string }>>>}
 */
export async function findMentions(reader, { workers, repositories, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const own = new Set(repositories);
  const owner = repositories[0]?.split("/")[0];
  const found = {};
  if (!owner) return found;
  for (const [index, worker] of workers.filter((name) => workerName.test(name)).entries()) {
    if (index) await sleep(searchPauseMs);
    const answer = await reader.get("/search/code", { q: `"${worker}" user:${owner}`, per_page: "50" });
    if (!answer.ok) break;
    const best = new Map();
    for (const item of Array.isArray(answer.result?.items) ? answer.result.items : []) {
      const [repository, path] = [item?.repository?.full_name, str(item?.path, 300)];
      if (!own.has(repository) || !path || !evidence(path)) continue;
      if (!best.has(repository) || evidence(path) > evidence(best.get(repository))) best.set(repository, path);
    }
    found[worker] = [...best].map(([repository, path]) => ({ repository, path })).sort((left, right) => evidence(right.path) - evidence(left.path)).slice(0, 5);
  }
  return found;
}
