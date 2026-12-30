/**
 * The owner's repositories and websites under Updates: what waits in each, whether anybody looks, and
 * whether what is live is the newest commit. A root task makes the read with the audit's read-only
 * tokens (ADR-021); this service, in the web process, keeps the answer and judges it. The rows map
 * the owner's accounts, so only the owner is given them.
 */
import { patchGroup, repositorySetup, setupScript, uncovered } from "./repository-setup.mjs";
import { stepBetween } from "./tool-versions.mjs";
import { staleReason } from "./update-state.mjs";
import { logged } from "./logged-loop.mjs";

const readSetting = "sourceUpdates";
const linkSetting = "siteRepositories";
const mentionSetting = "siteMentions";
const turnedOnSetting = "repositorySecurityOn";
const problemSetting = "sourceProblems";
const everyMs = 6 * 3600_000;
/** A source that failed is tried again after an hour: a revoked token must not mean a root task every few minutes. */
const againMs = 3600_000;
/** A press this soon after the last read shows that one. */
const pressedMs = 60_000;
/** A commit this new may still be on its way to the site. */
const deployingMs = 3600_000;
/** Which repositories name a Worker changes rarely, and GitHub allows few searches. */
const mentionedMs = 7 * 86_400_000;
/** Dependabot makes its first updates minutes after it is turned on, and GitHub's list of them lags. */
const madeMs = 20 * 60_000;
const newlyOnMs = 86_400_000;
/** Dependabot looks every weekday or once a week; longer than this and it has stopped. */
const lookedMs = 8 * 86_400_000;
const repositoryName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** A site the owner said is built from no repository: a redirect, or one made by hand. */
const noRepository = "none";
const folderName = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}){0,4}$/;

const sizes = ["patch", "minor", "major"];
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (left, right) => String(left ?? "").toLowerCase() === String(right ?? "").toLowerCase();

/** How big a step an update makes; a group of patches is a patch. */
const stepOf = (pull) => (pull.group === patchGroup ? "patch" : stepBetween(pull.from, pull.to));

/**
 * What becomes of a repository's alerts: fixed by an update that waits, waiting for Dependabot to
 * make one, or with no version yet that fixes it. An update of a group does not name its packages,
 * so an alert is never called fixed by one.
 */
function alertsBy(packages, pulls) {
  const by = { waiting: 0, fixable: 0, unfixed: 0 };
  for (const entry of packages) {
    by.unfixed += entry.unfixed;
    by[pulls.some((pull) => pull.package && pull.package === entry.package) ? "waiting" : "fixable"] += entry.count - entry.unfixed;
  }
  return by;
}

/** What one repository's row says. `null` when nothing in it has versions to update. */
function repositoryRow(repository, source, now, turnedOnAt = null) {
  const pulls = (repository.pulls ?? []).map((pull) => ({ ...pull, step: stepOf(pull) }));
  const alerts = repository.alerts?.count ?? 0;
  const packages = repository.alerts?.packages ?? [];
  const by = alertsBy(packages, pulls);
  const missing = uncovered(repository);
  const { allowed, checks, workflow } = repository.merge ?? {};
  const merges = Boolean(allowed && checks?.length && workflow);
  const newlyOn = now.getTime() - Date.parse(turnedOnAt ?? "") < newlyOnMs;
  const base = {
    id: `repository:${repository.name}`, kind: "repository", name: repository.name, url: repository.url, private: repository.private, pulls, alerts, packages, alertsBy: by, fixes: isObject(repository.fixes) ? repository.fixes : null, making: newlyOn && by.fixable > 0, waiting: pulls.reduce((sum, pull) => sum + pull.count, 0),
    security: alerts > 0, step: sizes.findLast((size) => pulls.some((pull) => pull.step === size)) ?? null, lookedAt: repository.looked?.at ?? null, merges,
    // What its sheet still has to offer: somebody to look, or patches that merge by themselves.
    setup: missing.length ? "look" : repository.lists?.length && !merges ? "merge" : null, next: null, open: { view: "audit" },
  };
  const unknown = (reason, more = {}) => ({ ...base, state: "unknown", reason, ...more });
  if (pulls.length || alerts) {
    const failing = pulls.filter((pull) => pull.checks === "failing").length;
    const patches = pulls.filter((pull) => pull.step === "patch" && pull.checks !== "failing").length;
    const why = failing ? `The checks of ${plural(failing, "update")} fail` : !by.fixable || pulls.length ? null : newlyOn ? "Dependabot is making the updates: its security updates were just turned on"
      : base.fixes?.paused ? "Dependabot paused its updates here, because nobody merged one for a long time" : base.fixes?.on === false ? "GitHub's security updates are off here, so nothing fixes these alerts" : base.fixes?.on ? "Dependabot made no update for these alerts" : "No update fixes these alerts yet";
    return { ...base, state: "behind", reason: why, next: merges && patches ? { by: "itself", when: "once its checks pass", only: patches === pulls.length ? null : "patch" } : { by: "you", when: null, only: null } };
  }
  const stale = staleReason(source, now, "GitHub");
  if (stale) return unknown(stale);
  const lacking = repository.problems[0];
  if (lacking) return unknown(lacking.permission ? `The token may not read ${lacking.what}` : `${lacking.what} could not be read: ${lacking.message}`);
  if (!repository.lists.length) return null;
  if (!repository.config) return unknown("Nothing looks for new versions here");
  if (missing.length) return unknown(`Nothing looks at its ${missing.map((list) => list.ecosystem).join(", ")} packages`);
  // GitHub's own page for it: there is no request that makes Dependabot look.
  const lookPage = `${repository.url}/network/updates`;
  const looked = Date.parse(repository.looked?.at ?? "");
  if (!Number.isFinite(looked)) return unknown("Dependabot has not looked here yet", { lookPage });
  if (!repository.looked.ok) return unknown("Dependabot's last look failed", { problemUrl: repository.looked.url, lookPage });
  if (now.getTime() - looked > lookedMs) return unknown("Dependabot has not looked here for more than a week", { problemUrl: repository.looked.url, lookPage });
  return { ...base, state: "current", reason: null };
}

/** What the owner chose for a site: `{ repository, folder }`; a choice from before folders is a name alone. */
const chosenFor = (site, links) => { const value = links[site.id]; return typeof value === "string" ? { repository: value, folder: "" } : isObject(value) ? value : null; };

/**
 * Which repository a site is built from, in which folder, and how that is known: the owner said so,
 * Cloudflare did, one repository's Cloudflare config names it, its homepage is the site, or it has
 * the same name. Two repositories whose config names the same Worker leave it to the owner.
 */
function repositoryOf(site, repositories, links) {
  const chosen = chosenFor(site, links);
  if (chosen) return { name: chosen.repository, folder: chosen.folder ?? "", by: "you" };
  const own = repositories.filter((repository) => !repository.skipped);
  const naming = own.flatMap((repository) => (repository.workers ?? []).filter((worker) => worker.name === site.name).slice(0, 1).map((worker) => ({ name: repository.name, folder: worker.folder })));
  if (site.repository) return { name: site.repository, folder: naming.find((entry) => same(entry.name, site.repository))?.folder ?? "", by: "cloudflare" };
  if (naming.length) return naming.length === 1 ? { ...naming[0], by: "config" } : null;
  const home = own.find((repository) => repository.homepage && site.hostnames.includes(repository.homepage));
  if (home) return { name: home.name, folder: "", by: "homepage" };
  const named = own.find((repository) => same(repository.name.split("/")[1], site.name));
  return named ? { name: named.name, folder: "", by: "name" } : null;
}

/** The repositories that name a site's Worker, for the owner to choose from. */
function suggestedFor(site, repositories, mentions) {
  const naming = repositories.flatMap((repository) => (repository.workers ?? []).filter((worker) => worker.name === site.name).map((worker) => ({ repository: repository.name, folder: worker.folder, path: worker.folder || "its Cloudflare config" })));
  const found = (mentions[site.name]?.found ?? []).map(({ repository, path }) => ({ repository, folder: "", path }));
  return [...naming, ...found.filter((entry) => !naming.some((other) => other.repository === entry.repository))].slice(0, 5);
}

/**
 * How the newest commit gets live from here: a Pages or Workers build at Cloudflare, or the
 * repository's own deploy workflow. Null when it is deployed from somebody's computer, or when a
 * repository with several Workers leaves open which of them its workflow deploys.
 */
function deployWay(site, repository) {
  if (site.connected) return { by: site.kind === "pages" ? "pages" : "build", workflow: null };
  const [workflow, ...others] = repository?.deploys ?? [];
  return workflow && !others.length && (repository.workers ?? []).length <= 1 ? { by: "workflow", workflow: workflow.path } : null;
}

const answersNothing = (status) => status === 0 || status >= 500;

function siteRow(site, { repositories, rows, links, mentions, cloudflare, github, now }) {
  const found = repositoryOf(site, repositories, links);
  if (found?.name === noRepository) return null;
  const repository = found ? repositories.find((entry) => same(entry.name, found.name)) ?? null : null;
  const way = deployWay(site, repository);
  const worker = (repository?.workers ?? []).find((entry) => entry.name === site.name);
  const base = {
    id: `site:${site.id}`, site: site.id, kind: "site", name: site.hostnames[0], hostnames: site.hostnames, url: `https://${site.hostnames[0]}`, served: `${site.kind === "pages" ? "Pages project" : "Worker"} ${site.name}`, page: site.page, deployedAt: site.deployedAt,
    repository: found?.name ?? null, folder: found?.folder || null, repositoryUrl: repository?.url ?? null, repositoryBy: found?.by ?? null, suggested: found ? [] : suggestedFor(site, repositories, mentions),
    deploys: way?.by ?? null, script: repository?.scripts?.[0] ?? null, connected: site.connected ?? null, connectable: site.kind === "worker" && !site.connected && Boolean(worker), answer: site.status ?? null, down: false, unlive: false,
    security: false, next: null, open: { view: "audit" },
  };
  const say = (state, reason, more = {}) => ({ ...base, state, reason, ...more });
  const byYou = { next: { by: "you", when: null, only: null } };
  const stale = staleReason(cloudflare, now, "Cloudflare");
  if (!stale && Number.isInteger(site.status) && answersNothing(site.status)) return say("unknown", site.status ? `Nothing answers at this address (error ${site.status})` : "No connection could be made to this address", { down: true });
  const head = repository ? (found.folder && repository.folders?.[found.folder]) || repository.head : null;
  const elsewhere = Boolean(site.branch && repository && site.branch !== repository.defaultBranch);
  const readAt = Date.parse(github?.readAt ?? "");
  const newer = head && !elsewhere && site.deployedAt && (site.commit && head === repository.head ? site.commit !== head.sha : Date.parse(head.at) > Date.parse(site.deployedAt));
  if (newer && readAt - Date.parse(head.at) > deployingMs) return say("behind", `The newest commit on ${repository.defaultBranch} is not live`, { ...byYou, unlive: true });
  const row = repository && rows.find((entry) => entry.name === repository.name);
  if (row?.state === "behind") return say("behind", row.waiting ? `${plural(row.waiting, "update")} ${row.waiting === 1 ? "waits" : "wait"} in its repository` : `${plural(row.alerts, "security alert")} in its repository`, { security: row.security, next: row.next });
  if (stale) return say("unknown", stale);
  if (!found) return say("unknown", site.connected === false ? "It was deployed from a computer, so Cloudflare does not know its repository" : "BoxPilot does not know its repository");
  if (!repository || repository.skipped) return say("unknown", repository ? `Its repository is ${repository.skipped === "fork" ? "a fork" : "archived"}, which is not read` : "Its repository was not among the ones read");
  if (elsewhere) return say("unknown", `It is built from the branch ${site.branch}, which is not read`);
  if (!site.deployedAt) return say("unknown", "When it was last deployed could not be read");
  if (!head) return say("unknown", "The newest commit of its repository could not be read");
  if (row?.state === "unknown") return say("unknown", `Its repository: ${row.reason}`);
  return say("current", null);
}

/** The permissions a read lacked, once each, with how many repositories or lists it kept closed. */
function permissionsLacking(problems) {
  const counts = new Map();
  for (const { permission } of problems) if (permission) counts.set(permission, (counts.get(permission) ?? 0) + 1);
  return [...counts].map(([permission, count]) => ({ permission, count }));
}

/**
 * The two groups of the list. Pure.
 * @param {{ github?: any, cloudflare?: any, saved?: { github: boolean, cloudflare: boolean } | null, writer?: boolean, deployer?: boolean, links?: Record<string, any>, turnedOn?: Record<string, string>, problems?: Record<string, { reason: string, page: string | null }>, mentions?: Record<string, any>, domains?: string[], running?: boolean, scheduled?: boolean }} look
 * writer and deployer: whether the token that may update the repositories, and the one that may deploy the websites, is saved
 * @param {Date} now
 */
export function describeSources({ github = null, cloudflare = null, saved = null, writer = false, deployer = false, links = {}, turnedOn = {}, problems = {}, mentions = {}, domains = [], running = false, scheduled = true }, now) {
  const groups = [];
  const repositories = github?.data?.repositories ?? [];
  const judged = repositories.filter((repository) => !repository.skipped).map((repository) => ({ repository, row: repositoryRow(repository, github, now, turnedOn[repository.name]) }));
  const rows = judged.flatMap(({ row }) => (row ? [row] : []));
  const unread = (id, name, reason) => ({ id, kind: "unread", name, installed: null, newest: null, state: "unknown", reason, security: false, next: null, open: { view: "audit" } });
  if (saved?.github) {
    groups.push({
      id: "repositories", title: "Repositories", scheduled, readAt: github?.readAt ?? null, truncated: github?.data?.truncated === true, lacks: permissionsLacking(judged.flatMap(({ repository }) => repository.problems)),
      scripted: judged.filter(({ repository }) => !repository.config && uncovered(repository).length).length,
      rows: repositories.length || !staleReason(github, now, "GitHub") ? rows : [unread("repositories", "Repositories", staleReason(github, now, "GitHub"))],
      unwatched: [
        ...judged.filter(({ row }) => !row).map(({ repository }) => ({ id: repository.name, name: repository.name, url: repository.url, why: "nothing in it has versions" })),
        ...repositories.filter((repository) => repository.skipped).map((repository) => ({ id: repository.name, name: repository.name, url: repository.url, why: repository.skipped === "fork" ? "a fork" : "archived" })),
      ],
    });
  }
  if (saved?.cloudflare) {
    const sites = cloudflare?.data?.sites ?? [];
    const accounts = new Set(sites.map((site) => String(site.id).split(":")[1]));
    const read = sites.map((site) => ({ site, row: siteRow(site, { repositories, rows, links, mentions, cloudflare, github, now }) }));
    groups.push({
      id: "websites", title: "Websites", scheduled, readAt: cloudflare?.readAt ?? null, lacks: permissionsLacking(cloudflare?.data?.problems ?? []),
      rows: sites.length || !staleReason(cloudflare, now, "Cloudflare") ? read.flatMap(({ row }) => (row ? [row] : [])) : [unread("websites", "Websites", staleReason(cloudflare, now, "Cloudflare"))],
      unwatched: [...read.filter(({ row }) => !row).map(({ site }) => ({ id: `site:${site.id}`, site: site.id, name: site.hostnames[0], url: `https://${site.hostnames[0]}`, why: "built from no repository" })), ...(cloudflare?.data?.others ?? []).map((other) => (typeof other === "string" ? { name: other, part: false } : other)).map(({ name, part }) => ({ id: name, name, why: part ? "a Worker for single files of other websites" : "a Worker with no hostname" }))],
      // A domain of the account with no website at it, nor at any name under it.
      unused: domains.filter((domain) => !sites.some((site) => site.hostnames.some((host) => host === domain || host.endsWith(`.${domain}`)))).map((name) => ({ name, page: accounts.size === 1 ? `https://dash.cloudflare.com/${[...accounts][0]}/${name}` : null })),
      repositories: repositories.filter((repository) => !repository.skipped).map((repository) => repository.name).sort((left, right) => left.localeCompare(right)),
    });
  }
  for (const row of groups.flatMap((group) => group.rows)) row.problem = problems[row.id] ?? null;
  return { groups, connect: saved ? ["github", "cloudflare"].filter((source) => !saved[source]) : [], writer, deployer, running };
}

/**
 * @param {{ helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> }, store: any, settings?: () => { enabled: boolean, githubRepos: string[] }, domains?: () => string[], now?: () => Date }} dependencies
 * domains: the account's domains with no website, as Site traffic last read them
 */
export function createSourceUpdates({ helper, store, settings = () => ({ enabled: true, githubRepos: [] }), domains = () => [], now = () => new Date() }) {
  let reading = null;
  let saved = null;
  let writes = false;
  let deploys = false;
  const kept = () => { const value = store.getSetting(readSetting, null); return isObject(value) ? value : {}; };
  const links = () => { const value = store.getSetting(linkSetting, null); return isObject(value) ? value : {}; };
  const mentions = () => { const value = store.getSetting(mentionSetting, null); return isObject(value) ? value : {}; };
  const problems = () => { const value = store.getSetting(problemSetting, null); return isObject(value) ? value : {}; };
  const turnedOn = () => { const value = store.getSetting(turnedOnSetting, null); return isObject(value) ? value : {}; };

  /** Which tokens are saved. When the helper does not say, what it said last. */
  async function tokens() {
    const answer = await helper.request("audit.tokens.inspect", {}, { timeoutMs: 30_000 }).catch(() => null);
    if (isObject(answer?.tokens)) saved = { github: answer.tokens.github?.saved === true, cloudflare: answer.tokens.cloudflare?.saved === true };
    if (isObject(answer?.writer)) writes = answer.writer.saved === true;
    if (isObject(answer?.deployer)) deploys = answer.deployer.saved === true;
    return saved;
  }

  async function readOnce() {
    const has = await tokens();
    if (!has?.github && !has?.cloudflare) return;
    const at = now().toISOString();
    const known = mentions();
    const chosen = (kept().cloudflare?.data?.sites ?? []).flatMap((site) => { const choice = chosenFor(site, links()); return choice ? [{ worker: site.name, ...choice }] : []; });
    const folders = chosen.flatMap(({ repository, folder }) => (folder ? [{ repository, folder }] : [])).slice(0, 200);
    const settled = [...chosen.map((entry) => entry.worker), ...Object.keys(known).filter((worker) => now().getTime() - Date.parse(known[worker].at) < mentionedMs)];
    let run;
    try { run = await helper.request("audit.updates.collect", { githubRepos: settings().githubRepos, folders, settled: [...new Set(settled)].slice(0, 200) }, { timeoutMs: 10 * 60_000 }); } catch (error) { run = { failed: String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 300) }; }
    const before = kept();
    // A source that failed keeps what it said last, with why there is nothing newer.
    const next = (source) => {
      const answer = run[source];
      if (answer?.ok) { const { ok: _ok, message: _message, ...data } = answer; return { readAt: run.finishedAt ?? at, failedAt: null, error: null, data }; }
      return has[source] ? { ...before[source], failedAt: at, error: run.failed ?? answer?.message ?? "it gave no answer" } : null;
    };
    store.setSetting(readSetting, { github: next("github"), cloudflare: next("cloudflare"), triedAt: at }, { updatedBy: null });
    const found = Object.entries(isObject(run.mentions) ? run.mentions : {});
    if (found.length) store.setSetting(mentionSetting, { ...known, ...Object.fromEntries(found.map(([worker, list]) => [worker, { at, found: list }])) }, { updatedBy: null });
  }
  const read = () => (reading ??= readOnce().finally(() => { reading = null; }));

  /** What is known, with the tokens as they are now. A person who asks starts a read; it takes about a minute, so they get what is known with `running`. */
  async function look({ refresh = false } = {}) {
    if (refresh && !(now().getTime() - Date.parse(kept().triedAt ?? "") < pressedMs)) read().catch(logged("The repositories and websites"));
    const has = await tokens();
    const { github = null, cloudflare = null } = kept();
    return { github, cloudflare, saved: has, writer: writes, deployer: deploys, links: links(), turnedOn: turnedOn(), problems: problems(), mentions: mentions(), domains: domains(), running: Boolean(reading), scheduled: settings().enabled };
  }

  const repositories = () => (kept().github?.data?.repositories ?? []).filter((repository) => !repository.skipped);
  /** What one repository still needs, or null when it is not one that was read. */
  const setup = (name) => { const found = repositories().find((repository) => same(repository.name, name)); return found?.lists && found.merge ? repositorySetup(found) : null; };
  const script = () => setupScript(repositories().filter((repository) => repository.lists));

  /** Whether the token that may update the repositories is saved (ADR-024), and the one that may deploy the websites (ADR-025). */
  const writer = async () => { await tokens(); return writes; };
  const deployer = async () => { await tokens(); return deploys; };
  /** What the run needs to put one site's newest commit live, or connect it: from the last read, never from the caller. Null for a site that has no way. */
  function site(id) {
    const found = (kept().cloudflare?.data?.sites ?? []).find((entry) => entry.id === id);
    const known = found && repositoryOf(found, kept().github?.data?.repositories ?? [], links());
    if (!found || known?.name === noRepository) return null;
    const repository = known ? repositories().find((entry) => same(entry.name, known.name)) ?? null : null;
    const way = deployWay(found, repository);
    const worker = (repository?.workers ?? []).find((entry) => entry.name === found.name) ?? null;
    return { site: id, name: found.hostnames[0], repository: repository?.name ?? null, way: way?.by ?? null, workflow: way?.workflow ?? null, folder: worker?.folder ?? null, tool: worker?.tool ?? null, branch: repository?.defaultBranch ?? null, connectable: found.kind === "worker" && !found.connected && Boolean(worker) };
  }
  /** Why a job could not change some of what it was given, by row, until the same is tried again. */
  function keepProblems(results) {
    const next = { ...problems() };
    for (const { row, reason, page = null } of results) if (reason) next[row] = { reason, page, at: now().toISOString() }; else delete next[row];
    store.setSetting(problemSetting, next, { updatedBy: null });
  }
  /** Websites that were deployed just now show it before the next read. */
  function sitesDeployed(ids) {
    const state = kept();
    for (const entry of state.cloudflare?.data?.sites ?? []) if (ids.includes(entry.id)) Object.assign(entry, { deployedAt: now().toISOString(), commit: null });
    store.setSetting(readSetting, state, { updatedBy: null });
  }
  /**
   * What connecting Workers to their repositories came to.
   * @param {Array<{ site: string, connected: boolean, reason: string | null, page: string | null }>} results
   * @param {Array<{ site: string, repository: string }>} asked
   */
  function sitesConnected(results, asked) {
    const state = kept();
    for (const { site: id } of results.filter((entry) => entry.connected)) {
      const entry = (state.cloudflare?.data?.sites ?? []).find((other) => other.id === id);
      const repository = asked.find((other) => other.site === id)?.repository;
      if (entry && repository) Object.assign(entry, { connected: true, repository, branch: repositories().find((other) => same(other.name, repository))?.defaultBranch ?? null });
    }
    store.setSetting(readSetting, state, { updatedBy: null });
    keepProblems(results.map(({ site: id, reason, page }) => ({ row: `site:${id}`, reason, page })));
  }
  /**
   * What turning on security updates came to. Dependabot makes its updates now, so they are read again soon.
   * @param {Array<{ repository: string, on: boolean, paused: boolean, reason: string | null }>} results
   */
  function securityOn(results) {
    const on = results.filter((entry) => entry.on);
    const recent = Object.entries(turnedOn()).filter(([, since]) => now().getTime() - Date.parse(since) < newlyOnMs);
    store.setSetting(turnedOnSetting, { ...Object.fromEntries(recent), ...Object.fromEntries(on.filter((entry) => !entry.paused).map((entry) => [entry.repository, now().toISOString()])) }, { updatedBy: null });
    const state = kept();
    for (const repository of state.github?.data?.repositories ?? []) {
      const entry = on.find((other) => same(other.repository, repository.name));
      if (entry) repository.fixes = { on: true, paused: entry.paused };
    }
    store.setSetting(readSetting, { ...state, ...(on.length ? { againAt: new Date(now().getTime() + madeMs).toISOString() } : {}) }, { updatedBy: null });
    keepProblems(results.map(({ repository, paused, reason }) => ({ row: `repository:${repository}`, reason: paused ? null : reason })));
  }
  /** Every update that waits, with its repository and how big a step it is. */
  const waiting = () => repositories().flatMap((repository) => (repository.pulls ?? []).map((pull) => ({ ...pull, repository: repository.name, step: stepOf(pull) })));
  const maySet = (name) => repositories().some((repository) => same(repository.name, name));
  /** Updates that were merged or closed just now are gone from the list before the next read. */
  function settled(results) {
    const state = kept();
    if (!results.length || !state.github?.data?.repositories) return;
    for (const repository of state.github.data.repositories) if (repository.pulls) repository.pulls = repository.pulls.filter((pull) => !results.some((entry) => same(entry.repository, repository.name) && entry.number === pull.number));
    store.setSetting(readSetting, state, { updatedBy: null });
  }

  /**
   * Which repository each site is built from, as the owner says; a null repository forgets it, and
   * BoxPilot goes by what it can tell. All of them or none are saved.
   * @param {Array<{ site: string, repository: string | null, folder?: string | null }>} choices
   */
  function link(choices, updatedBy) {
    const sites = kept().cloudflare?.data?.sites ?? [];
    const next = { ...links() };
    for (const { site: id, repository, folder = null } of choices) {
      if (!sites.some((entry) => entry.id === id)) return false;
      if (repository !== null && repository !== noRepository && (!repositoryName.test(repository) || repository.includes(".."))) return false;
      if (folder && (!folderName.test(folder) || repository === null || repository === noRepository)) return false;
      if (repository === null) delete next[id]; else next[id] = folder ? { repository, folder } : repository;
    }
    store.setSetting(linkSetting, next, { updatedBy });
    return true;
  }

  function due() {
    const state = kept();
    if (saved?.github && Date.parse(state.againAt ?? "") <= now().getTime()) return true;
    return ["github", "cloudflare"].some((source) => {
      if (!saved?.[source]) return false;
      const { readAt = null, failedAt = null, error = null } = state[source] ?? {};
      const last = Date.parse((error ? failedAt : readAt) ?? "");
      return !Number.isFinite(last) || now().getTime() - last >= (error ? againMs : everyMs);
    });
  }

  async function tick() {
    // The Audit's switch says whether BoxPilot reads these accounts on its own.
    if (reading || !settings().enabled) return;
    await tokens();
    if (due()) await read();
  }

  /** @param {{ tickMs?: number, firstAfterMs?: number }} [options] */
  function start({ tickMs = 10 * 60_000, firstAfterMs = 7 * 60_000 } = {}) {
    const round = () => { tick().catch(logged("The repositories and websites")); };
    const first = setTimeout(round, firstAfterMs);
    const timer = setInterval(round, tickMs);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { look, read, tick, setup, script, link, writer, deployer, site, sitesDeployed, sitesConnected, securityOn, waiting, maySet, settled, start };
}
