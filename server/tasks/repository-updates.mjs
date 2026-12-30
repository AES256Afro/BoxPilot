/**
 * Root tasks that update the owner's repositories (ADR-024). One round looks at each update it was
 * given and does the next thing for it: merge it, have Dependabot redo it on the newest code, run its
 * failed checks again, or say why it stays. Checks take minutes, so a round never waits for them:
 * server/repository-run.mjs asks for the next round until nothing is left to wait for.
 *
 * The token is read here, used in one header to GitHub, and is never in the result.
 */
import { createCredentialStore } from "../credentials.mjs";
import { ecosystemsOf, packageListsIn } from "../../packages/audit/src/github/updates.mjs";
import { dependabotFile, uncovered, withMissing } from "../repository-setup.mjs";
import { createRepositorySettings } from "../repository-settings.mjs";
import { createRepositoryWriter, setupBranch, setupPaths, writerCredential, writerPermissions } from "../repository-writer.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const words = (value, limit = 200) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
const same = (left, right) => String(left ?? "").toLowerCase() === String(right ?? "").toLowerCase();
const passed = new Set(["success", "skipped", "neutral"]);
/** Checks start a moment after a pull request changes; one with none this soon may still get them. */
const settledMs = 3 * 60_000;
/** A check outside GitHub Actions, such as a Cloudflare build, that has not passed by then is not on its way. */
const outsideMs = 60 * 60_000;
/** Dependabot redoes an update within minutes. After this it is not going to. */
const redoneMs = 45 * 60_000;
const tokenRefused = "GitHub no longer accepts the token: it has expired or was revoked. Save a new one under Updates";

/** What the newest run of each workflow says about a commit. Null when it was not read. */
function checksOf(answer) {
  if (!answer.ok || !Array.isArray(answer.result?.workflow_runs)) return null;
  const newest = new Map();
  for (const run of answer.result.workflow_runs) if (isObject(run) && !newest.has(run.workflow_id)) newest.set(run.workflow_id, run);
  const runs = [...newest.values()];
  return { any: runs.length > 0, pending: runs.some((run) => run.status !== "completed"), failed: runs.filter((run) => run.status === "completed" && !passed.has(run.conclusion)) };
}

/** Whether this is an update Dependabot made in this repository, or BoxPilot's own change to dependabot.yml. */
async function mayMerge(writer, repository, pull) {
  if (!same(pull.head?.repo?.full_name, repository) || typeof pull.base?.ref !== "string" || pull.base.ref !== pull.base.repo?.default_branch) return false;
  if (pull.user?.login === "dependabot[bot]" && pull.user?.type === "Bot") return String(pull.head?.ref ?? "").startsWith("dependabot/");
  if (pull.head?.ref !== setupBranch) return false;
  const files = await writer.files(repository, pull.number);
  return files.ok && Array.isArray(files.result) && files.result.length === 1 && setupPaths.includes(files.result[0]?.filename) && ["added", "modified"].includes(files.result[0]?.status);
}

/**
 * Whose commits an update is made of, up to `sha`: "dependabot", "unsigned", "others", or null when
 * GitHub did not say. Anyone who can push can add a commit to Dependabot's branch, and can write its
 * name on one. GitHub signs the real ones itself, as their committer, and now and then leaves one of
 * its own unsigned: then only having it made again tells the two apart.
 */
async function commitsOf(writer, repository, number, sha) {
  const { ok, result } = await writer.commits(repository, number);
  // A full page may not be all of them.
  if (!ok || !Array.isArray(result) || !result.length || result.length >= 100 || result.at(-1)?.sha !== sha) return null;
  if (!result.every((entry) => entry?.author?.login === "dependabot[bot]" && entry.committer?.login === "web-flow")) return "others";
  return result.every((entry) => entry.commit?.verification?.verified === true) ? "dependabot" : "unsigned";
}

/** The lines of a failed job's log that say what went wrong: its failed step, down to what names an error. */
export function errorLines(text) {
  // GitHub begins each line with the time, and colors some words.
  const lines = String(text ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").split("\n").map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd());
  const end = lines.findIndex((line) => line.startsWith("##[error]"));
  if (end < 0) return null;
  const start = lines.slice(0, end).findLastIndex((line) => line.startsWith("##[endgroup]"));
  const step = [...lines.slice(start + 1, end), ...lines.slice(end).filter((line) => line.startsWith("##[error]") && !/Process completed with exit code/.test(line)).map((line) => line.slice(9))].filter((line) => line.trim());
  const told = step.length <= 25 ? step : [...new Set([...step.filter((line) => /error|fail|✖|✗|×|not ok|expected|received|actual:|severity|vulnerab|cannot|not found/i.test(line)).slice(0, 18), ...step.slice(-5)])];
  return told.map((line) => line.slice(0, 200)).join("\n").slice(0, 2500) || null;
}

/**
 * The next thing for one update: `{ state, reason, asked, url }`. `asked` is what was asked for it and
 * on which commit, handed back in with the next round, so nothing is asked twice for the same commit.
 * @param {ReturnType<typeof createRepositoryWriter>} writer
 * @param {{ repository: string, number: number, unchecked?: boolean, anyway?: boolean, asked?: { what: string, sha: string, at: string } | null }} update
 * @param {{ now: () => Date, sleep: (ms: number) => Promise<void>, log: (line: string, stream?: string) => void, repositories: Map<string, any> }} context
 */
async function nextStep(writer, { repository, number, unchecked = false, anyway = false, asked = null }, { now, sleep, log, repositories }) {
  const say = (state, reason = null, more = {}) => ({ state, reason, asked, url: null, ...more });
  const lacks = (answer, what) => (answer.status === 401 ? say("blocked", tokenRefused) : answer.denied || answer.status === 404
    ? say("blocked", `The token may not do this: it needs ${writerPermissions[what]} for this repository`, { lacks: writerPermissions[what] })
    : answer.limited || answer.status === 0 || answer.status >= 500 ? say("waiting", answer.limited ? "GitHub asks BoxPilot to slow down" : answer.message) : say("blocked", answer.message));

  let answer = await writer.pull(repository, number);
  // GitHub works out whether it can be merged when it is first asked, and says null until then.
  for (let tries = 0; answer.ok && answer.result?.state === "open" && answer.result.mergeable === null && tries < 3; tries += 1) { await sleep(2000); answer = await writer.pull(repository, number); }
  if (!answer.ok) return answer.status === 404 ? say("blocked", "The token may not see this repository. Add it under Repository access on the token's page") : lacks(answer, "comment");
  const pull = answer.result;
  if (pull.merged === true) return say("merged");
  if (pull.state !== "open") return say("closed", "It was closed on GitHub. Dependabot does that when a newer update takes its place");
  const sha = pull.head?.sha;
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) return say("waiting", "GitHub's answer did not name its commit");
  if (!await mayMerge(writer, repository, pull)) return say("blocked", "It was not made by Dependabot for the default branch, so BoxPilot leaves it to you");
  if (pull.draft === true) return say("blocked", "It is a draft");
  const ours = pull.head.ref === setupBranch;
  const askedNow = asked?.sha === sha;
  const waited = askedNow ? now().getTime() - Date.parse(asked.at) : 0;
  if (!ours) {
    const from = await commitsOf(writer, repository, number, sha);
    if (from === null) return say("waiting", "Its commits could not be read");
    if (from === "others") return say("blocked", "Somebody added a commit to Dependabot's update, so BoxPilot leaves it to you");
    if (from === "unsigned") {
      if (asked?.what === "recreate" && !(askedNow && waited < redoneMs)) return say("blocked", "GitHub did not sign its commit, so BoxPilot cannot tell that Dependabot made it. Look at the change on GitHub, and merge it there if it is right");
      if (!askedNow || asked.what !== "recreate") {
        const told = await writer.tellDependabot(repository, number, "recreate");
        if (!told.ok) return lacks(told, "comment");
        log(`${repository}#${number}: its commit is not signed, so Dependabot was asked to make it again from nothing`);
        return say("waiting", "Its commit is not signed, so Dependabot makes it again", { asked: { what: "recreate", sha, at: now().toISOString() } });
      }
      return say("waiting", "Its commit is not signed, so Dependabot makes it again");
    }
  }
  /** Ask Dependabot to make it again on the newest code; once for a commit. */
  const redo = async (why, given) => {
    if (askedNow && asked.what === "rebase") return waited < redoneMs ? say("waiting", "Dependabot is making it again on the newest code") : say(given, `${why}. Dependabot was asked to make it again and did not`);
    if (pull.user?.login !== "dependabot[bot]") return say("blocked", why);
    const told = await writer.tellDependabot(repository, number, "rebase");
    if (!told.ok) return lacks(told, "comment");
    log(`${repository}#${number}: asked Dependabot to make it again on the newest code`);
    return say("waiting", "Dependabot is making it again on the newest code", { asked: { what: "rebase", sha, at: now().toISOString() } });
  };

  if (pull.mergeable === false || pull.mergeable_state === "dirty") return redo("It conflicts with the newest code", "blocked");
  const checks = checksOf(await writer.runs(repository, sha));
  if (!checks) return say("waiting", "Its checks could not be read");
  // Passed over only where the update cannot be why: the server decides that, not whoever asks.
  const passedOver = checks.failed.length > 0 && anyway && !checks.pending && await notTheCause(writer, repository, pull, checks.failed, ours) !== null;
  if (checks.failed.length && !passedOver) {
    const page = checks.failed[0].html_url ?? null;
    if (askedNow && asked.what === "rebase") return redo("Its checks fail", "failing");
    if (!asked || asked.what === "recreate") {
      // Newer code may already have what the check misses; on the same code, only another run can differ.
      const base = await writer.branch(repository, pull.base.ref);
      const head = await writer.commit(repository, sha);
      if (!ours && Date.parse(base.result?.commit?.commit?.committer?.date ?? "") > Date.parse(head.result?.commit?.committer?.date ?? "")) return redo("Its checks fail", "failing");
      if (checks.pending) return say("waiting", "Its checks run");
      for (const run of checks.failed) {
        const again = await writer.rerun(repository, run.id);
        if (!again.ok) return again.status === 403 && !again.denied ? say("waiting", again.message) : lacks(again, "rerun");
      }
      log(`${repository}#${number}: started its failed checks again`);
      return say("waiting", "Its failed checks run again", { asked: { what: "checks", sha, at: now().toISOString() }, url: page });
    }
    if (checks.pending) return say("waiting", "Its checks run");
    return say("failing", ...await whyFailing(writer, repository, pull, checks.failed, ours, page));
  }
  if (checks.pending) return say("waiting", "Its checks run");
  if (!checks.any && !unchecked) {
    if (now().getTime() - Date.parse(pull.updated_at ?? "") < settledMs) return say("waiting", "Its checks have not started yet");
    return say("unchecked", "Nothing tests it in this repository");
  }
  if (pull.mergeable_state === "behind") return redo("Its branch must have the newest code first", "blocked");
  const held = { blocked: "A rule on the default branch holds it: it wants a review, or a check that has not passed", unstable: "A check outside GitHub Actions has not passed, such as a build at Cloudflare" }[pull.mergeable_state];
  if (held && !(passedOver && pull.mergeable_state === "unstable")) return say(now().getTime() - Date.parse(pull.updated_at ?? "") < outsideMs ? "waiting" : "blocked", held);
  if (!["clean", "has_hooks", ...(passedOver ? ["unstable"] : [])].includes(pull.mergeable_state)) return say("waiting", "GitHub is still working out whether it can be merged");

  if (!repositories.has(repository)) repositories.set(repository, (await writer.repository(repository)).result ?? {});
  const allowed = repositories.get(repository);
  const method = allowed.allow_merge_commit !== false ? "merge" : allowed.allow_squash_merge !== false ? "squash" : "rebase";
  const merged = await writer.merge(repository, number, { sha, method });
  if (merged.ok && merged.result?.merged === true) { log(`${repository}#${number}: merged ${words(pull.title)}`, "stdout"); return say("merged"); }
  // 409: its branch moved after the checks were read, so they are read again next time.
  if (merged.status === 409) return say("waiting", "It changed while it was being merged");
  if (/workflow/i.test(merged.message ?? "") && merged.denied) return say("blocked", `It changes a GitHub Actions workflow, and the token needs ${writerPermissions.workflow} for that`, { lacks: writerPermissions.workflow });
  return lacks(merged, "merge");
}

/**
 * Why the failed checks say nothing about the update, in words, or null when they may: the default
 * branch fails them as well, or the change is BoxPilot's own dependabot.yml, which no build reads.
 */
async function notTheCause(writer, repository, pull, failed, ours) {
  const base = await writer.branch(repository, pull.base.ref);
  const newest = checksOf(await writer.branchRuns(repository, base.result?.commit?.sha));
  if (newest && failed.every((run) => newest.failed.some((other) => other.workflow_id === run.workflow_id))) return `It fails on ${pull.base.ref} too, so this update is not the cause`;
  return ours ? "This pull request only changes dependabot.yml, so something else in the project is the cause" : null;
}

/** Which check fails, at which step, whether the update can be why, and what the log says: the reason and the rest of a step's answer. */
async function whyFailing(writer, repository, pull, failed, ours, page) {
  const said = [];
  let log = null;
  let place = page;
  for (const run of failed.slice(0, 3)) {
    const answer = await writer.jobs(repository, run.id);
    const job = (Array.isArray(answer.result?.jobs) ? answer.result.jobs : []).find((entry) => entry?.status === "completed" && !passed.has(entry.conclusion));
    const step = (Array.isArray(job?.steps) ? job.steps : []).find((entry) => entry?.conclusion === "failure");
    said.push(job ? `${words(job.name, 80)}${step ? ` stops at "${words(step.name, 80)}"` : " fails"}` : `${words(run.name, 80) || "A check"} fails`);
    if (log === null && Number.isInteger(job?.id)) {
      log = errorLines(await writer.log(repository, job.id));
      if (/^https:\/\/github\.com\//.test(job.html_url ?? "")) place = job.html_url;
    }
  }
  const other = await notTheCause(writer, repository, pull, failed, ours);
  const audit = /npm audit|vulnerabilit/i.test(`${said.join(" ")} ${log ?? ""}`) ? "A package of this project has a known security hole, and the check refuses that. The repository's security updates fix it" : null;
  const why = [`${said.join(", ")}. ${other ?? audit ?? "Its log says why. The project may have to change before this can go in"}`, other && audit].filter(Boolean).join(". ");
  return [why, { url: place, log: log && writer.scrub(log, 2500), anyway: other !== null }];
}

async function writerFor({ credentials, fetcher, sleep, now, log }) {
  const token = await credentials.read(writerCredential);
  if (!token) throw new Error("BoxPilot has no GitHub token that may update your repositories. Add one under Updates");
  const writer = createRepositoryWriter({ token, fetcher, sleep, now });
  // A title or a check's name is anybody's text: what GitHub said is written down without the token in it.
  return { token, writer, log: (line, stream) => log(writer.scrub(line), stream) };
}
/** @typedef {{ credentials?: any, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void>, log?: (line: string, stream?: string) => void }} Context */
/** A token must never leave this task, whatever GitHub echoed back. */
function clean(result, token) {
  if (JSON.stringify(result).includes(token)) throw new Error("GitHub's answer held the token, so it was not kept");
  return result;
}
/** @returns {Required<Context>} */
const defaults = () => ({ credentials: createCredentialStore(), fetcher: fetch, now: () => new Date(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log: () => {} });

/**
 * One round over the updates it is given, in order: one repository's updates touch the same files, so
 * each is looked at after the one before it was merged.
 * @param {{ updates?: any[] }} [parameters]
 * @param {Context} [context]
 */
export async function repositoryUpdatesMerge({ updates = [] } = {}, context = {}) {
  const { now, sleep, ...rest } = { ...defaults(), ...context };
  const { token, writer, log } = await writerFor({ now, sleep, ...rest });
  const repositories = new Map();
  const results = [];
  for (const update of updates) {
    let step;
    try { step = await nextStep(writer, update, { now, sleep, log, repositories }); } catch (error) { step = { state: "waiting", reason: writer.scrub(error.message), asked: update.asked ?? null, url: null }; }
    if (step.state !== "merged" && step.reason) log(`${update.repository}#${update.number}: ${step.reason}`);
    results.push({ repository: update.repository, number: update.number, ...step });
  }
  return clean({ results, at: now().toISOString() }, token);
}

/**
 * Has Dependabot close one update and not offer that version again.
 * @param {{ repository?: string, number?: number, step?: "major" | "minor" | "patch" }} [parameters]
 * @param {Context} [context]
 */
export async function repositoryUpdatesSkip({ repository, number, step } = {}, context = {}) {
  const { now, sleep, ...rest } = { ...defaults(), ...context };
  const { token, writer, log } = await writerFor({ now, sleep, ...rest });
  const answer = await writer.pull(repository, number);
  if (!answer.ok) throw new Error(answer.message);
  if (answer.result.state !== "open") return { repository, number, skipped: true, already: true };
  if (answer.result.user?.login !== "dependabot[bot]" || !await mayMerge(writer, repository, answer.result)) throw new Error("It was not made by Dependabot, so BoxPilot leaves it to you");
  const told = await writer.tellDependabot(repository, number, step);
  if (!told.ok) throw new Error(told.denied ? `The token may not do this: it needs ${writerPermissions.comment}` : told.message);
  log(`${repository}#${number}: asked Dependabot to skip this ${step} version`, "stdout");
  return clean({ repository, number, skipped: true, already: false }, token);
}

/**
 * Opens a pull request in each repository that has Dependabot look at every package list in it. The
 * lists are read here from the repository's own files, and the text is made from them: no caller can
 * hand in a file.
 * @param {{ repositories?: string[] }} [parameters]
 * @param {Context} [context]
 */
export async function repositoryUpdatesSetup({ repositories = [] } = {}, context = {}) {
  const { now, sleep, ...rest } = { ...defaults(), ...context };
  const { token, writer, log } = await writerFor({ now, sleep, ...rest });
  const results = [];
  for (const name of repositories) {
    let result;
    try { result = await setUp(writer, name); } catch (error) { result = { reason: writer.scrub(error.message) }; }
    log(`${name}: ${result.reason ?? `opened pull request ${result.number}`}`, result.reason ? "stderr" : "stdout");
    results.push({ repository: name, number: null, url: null, done: false, reason: null, ...result });
  }
  return clean({ results, at: now().toISOString() }, token);
}

async function setUp(writer, name) {
  const failed = (answer, what) => ({ reason: answer.status === 401 ? tokenRefused : answer.denied || answer.status === 404 ? `The token may not do this: it needs ${writerPermissions[what]} for this repository` : answer.message });
  const opened = (pull) => ({ number: pull.number, url: words(pull.html_url, 300) });
  const about = await writer.repository(name);
  if (!about.ok) return failed(about, "add");
  const base = about.result.default_branch;
  const already = await writer.findPull(name, name.split("/")[0]);
  if (already.ok && already.result?.[0]) return opened(already.result[0]);
  const head = await writer.branch(name, base);
  if (!head.ok) return failed(head, "add");
  const sha = head.result?.commit?.sha;
  const tree = await writer.tree(name, sha);
  if (!tree.ok) return failed(tree, "add");
  const paths = (Array.isArray(tree.result?.tree) ? tree.result.tree : []).map((entry) => String(entry?.path ?? ""));
  const path = paths.find((entry) => setupPaths.includes(entry)) ?? setupPaths[0];
  const file = paths.includes(path) ? await writer.config(name, path, sha) : null;
  if (file && !file.ok) return failed(file, "add");
  const before = file ? Buffer.from(String(file.result?.content ?? ""), "base64").toString("utf8") : null;
  const missing = uncovered({ lists: packageListsIn(paths), config: before === null ? null : { ecosystems: ecosystemsOf(before) } });
  if (!missing.length) return { done: true, reason: "Dependabot looks at everything in it already" };
  const text = before === null ? dependabotFile(missing) : withMissing(before, missing);
  if (text === null) return { reason: `Its ${path} is laid out in a way BoxPilot does not change. Add ${missing.map((list) => list.ecosystem).join(", ")} to it by hand` };
  // 422: the branch is there from an earlier try that stopped before its pull request.
  const branch = await writer.addBranch(name, sha);
  if (!branch.ok && branch.status !== 422) return failed(branch, "add");
  const written = await writer.writeConfig(name, path, text, file?.result?.sha ?? null);
  // 409 and 422 on that older branch: the file was written then.
  if (!written.ok && !(branch.status === 422 && [409, 422].includes(written.status))) return failed(written, "add");
  const pull = await writer.openPull(name, base);
  return pull.ok ? opened(pull.result) : failed(pull, "open");
}

/** A token just saved, checked before it is kept: that it works, and that it is one that can be limited. @param {any} [_parameters] @param {Context} [context] */
export async function repositoryUpdatesTokenCheck(_parameters = {}, context = {}) {
  const { writer } = await writerFor({ ...defaults(), ...context });
  const me = await writer.whoAmI();
  if (!me.ok) return { ok: false, reason: me.denied ? "GitHub did not accept this token" : me.message };
  if (!me.login) return { ok: false, reason: "GitHub's answer did not say whose token this is. Try again" };
  if (me.classic) return { ok: false, reason: "This is a classic token, which reaches everything in every repository. Make a fine-grained one from the link on the page" };
  return { ok: true, login: me.login, expiresOn: me.expiresOn, reason: null };
}

/**
 * Turns on Dependabot alerts and security updates where they are off (ADR-025). The token comes with
 * the request, for this one run: it is not read from the store and not kept.
 * @param {{ token?: string, repositories?: string[] }} [parameters]
 * @param {Context} [context]
 */
export async function repositorySecurityEnable({ token = "", repositories = [] } = {}, context = {}) {
  const { now, sleep, fetcher, log } = { ...defaults(), ...context };
  const settings = createRepositorySettings({ token, fetcher, sleep, now });
  const me = await settings.whoAmI();
  if (!me.ok) throw new Error(me.denied ? "GitHub did not accept this token" : me.message);
  if (me.classic) throw new Error("This is a classic token, which reaches everything in every repository. Make a fine-grained one from the link on the page");
  const results = [];
  for (const repository of repositories) {
    const before = await settings.fixes(repository);
    let answer = before;
    let already = false;
    let paused = false;
    // Said by GitHub afterwards, not taken from its having accepted the request.
    let on = false;
    if (before.ok && before.result?.enabled === true && before.result.paused !== true) { already = true; on = true; }
    else if (before.ok || before.status === 404) {
      answer = await settings.alertsOn(repository);
      if (answer.ok) answer = await settings.fixesOn(repository);
      for (let tries = 0; answer.ok && !on && tries < 3; tries += 1) {
        if (tries) await sleep(2_000);
        const after = await settings.fixes(repository);
        on = after.ok && after.result?.enabled === true;
        paused = on && after.result.paused === true;
      }
    }
    const reason = answer.ok && !on ? "GitHub accepted it and does not show security updates as on. Look under the repository's Settings, Advanced Security" : answer.ok ? (paused ? "Security updates are on, and Dependabot still pauses its updates here, because nobody merged one for a long time. Merge or close one of its pull requests, and it goes on" : null) : answer.status === 401 ? "GitHub no longer accepts the token" : answer.denied || answer.status === 404 ? "The token may not change this repository. Give it Administration · Read and write, and the repository under Repository access" : answer.message;
    log(settings.scrub(`${repository}: ${reason ?? (already ? "security updates were on already" : "turned on security updates")}`), reason ? "stderr" : "stdout");
    results.push({ repository, on, already, paused, reason });
    if (answer.status === 401) break;
  }
  return clean({ results, on: results.filter((entry) => entry.on).map((entry) => entry.repository), at: now().toISOString() }, token);
}
