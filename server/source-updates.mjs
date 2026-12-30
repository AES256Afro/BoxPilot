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
const everyMs = 6 * 3600_000;
/** A source that failed is tried again after an hour: a revoked token must not mean a root task every few minutes. */
const againMs = 3600_000;
/** A press this soon after the last read shows that one. */
const pressedMs = 60_000;
/** A commit this new may still be on its way to the site. */
const deployingMs = 3600_000;
/** Dependabot looks every weekday or once a week; longer than this and it has stopped. */
const lookedMs = 8 * 86_400_000;
const repositoryName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** A site the owner said is built from no repository: a redirect, or one made by hand. */
const noRepository = "none";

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
function alertsBy(alerts, pulls) {
  const by = { waiting: 0, fixable: 0, unfixed: 0 };
  for (const alert of alerts?.list ?? []) by[pulls.some((pull) => pull.package && pull.package === alert.package) ? "waiting" : alert.fixedIn ? "fixable" : "unfixed"] += 1;
  return by;
}

/** What one repository's row says. `null` when nothing in it has versions to update. */
function repositoryRow(repository, source, now) {
  const pulls = (repository.pulls ?? []).map((pull) => ({ ...pull, step: stepOf(pull) }));
  const alerts = repository.alerts?.count ?? 0;
  const missing = uncovered(repository);
  const { allowed, checks, workflow } = repository.merge ?? {};
  const merges = Boolean(allowed && checks?.length && workflow);
  const base = {
    id: `repository:${repository.name}`, kind: "repository", name: repository.name, url: repository.url, private: repository.private, pulls, alerts, alertList: repository.alerts?.list ?? [], alertsBy: alertsBy(repository.alerts, pulls), fixes: repository.fixes ?? null, waiting: pulls.reduce((sum, pull) => sum + pull.count, 0),
    security: alerts > 0, step: sizes.findLast((size) => pulls.some((pull) => pull.step === size)) ?? null, lookedAt: repository.looked?.at ?? null, merges,
    // What its sheet still has to offer: somebody to look, or patches that merge by themselves.
    setup: missing.length ? "look" : repository.lists?.length && !merges ? "merge" : null, next: null, open: { view: "audit" },
  };
  const unknown = (reason, more = {}) => ({ ...base, state: "unknown", reason, ...more });
  if (pulls.length || alerts) {
    const failing = pulls.filter((pull) => pull.checks === "failing").length;
    const patches = pulls.filter((pull) => pull.step === "patch" && pull.checks !== "failing").length;
    return { ...base, state: "behind", reason: failing ? `The checks of ${plural(failing, "update")} fail` : null, next: merges && patches ? { by: "itself", when: "once its checks pass", only: patches === pulls.length ? null : "patch" } : { by: "you", when: null, only: null } };
  }
  const stale = staleReason(source, now, "GitHub");
  if (stale) return unknown(stale);
  const lacking = repository.problems[0];
  if (lacking) return unknown(lacking.permission ? `The token may not read ${lacking.what}` : `${lacking.what} could not be read: ${lacking.message}`);
  if (!repository.lists.length) return null;
  if (!repository.config) return unknown("Nothing looks for new versions here");
  if (missing.length) return unknown(`Nothing looks at its ${missing.map((list) => list.ecosystem).join(", ")} packages`);
  const looked = Date.parse(repository.looked?.at ?? "");
  if (!Number.isFinite(looked)) return unknown("Dependabot has not looked here yet");
  if (!repository.looked.ok) return unknown("Dependabot's last look failed", { problemUrl: repository.looked.url });
  if (now.getTime() - looked > lookedMs) return unknown("Dependabot has not looked here for more than a week", { problemUrl: repository.looked.url });
  return { ...base, state: "current", reason: null };
}

/** Which repository a site is built from, and how that is known: the owner said so, Cloudflare did, its homepage is the site, or it has the same name. */
function repositoryOf(site, repositories, links) {
  const chosen = links[site.id];
  if (chosen) return { name: chosen, by: "you" };
  if (site.repository) return { name: site.repository, by: "cloudflare" };
  const own = repositories.filter((repository) => !repository.skipped);
  const home = own.find((repository) => repository.homepage && site.hostnames.includes(repository.homepage));
  if (home) return { name: home.name, by: "homepage" };
  const named = own.find((repository) => same(repository.name.split("/")[1], site.name));
  return named ? { name: named.name, by: "name" } : null;
}

function siteRow(site, { repositories, rows, links, cloudflare, github, now }) {
  const found = repositoryOf(site, repositories, links);
  if (found?.name === noRepository) return null;
  const repository = found ? repositories.find((entry) => same(entry.name, found.name)) ?? null : null;
  const base = {
    id: `site:${site.id}`, site: site.id, kind: "site", name: site.hostnames[0], hostnames: site.hostnames, url: `https://${site.hostnames[0]}`, served: `${site.kind === "pages" ? "Pages project" : "Worker"} ${site.name}`, page: site.page, deployedAt: site.deployedAt,
    repository: found?.name ?? null, repositoryUrl: repository?.url ?? null, repositoryBy: found?.by ?? null, security: false, next: null, open: { view: "audit" },
  };
  const say = (state, reason, more = {}) => ({ ...base, state, reason, ...more });
  const byYou = { next: { by: "you", when: null, only: null } };
  const head = repository?.head ?? null;
  const elsewhere = Boolean(site.branch && repository && site.branch !== repository.defaultBranch);
  const readAt = Date.parse(github?.readAt ?? "");
  const newer = head && !elsewhere && site.deployedAt && (site.commit ? site.commit !== head.sha : Date.parse(head.at) > Date.parse(site.deployedAt));
  if (newer && readAt - Date.parse(head.at) > deployingMs) return say("behind", `The newest commit on ${repository.defaultBranch} is not live`, byYou);
  const row = repository && rows.find((entry) => entry.name === repository.name);
  if (row?.state === "behind") return say("behind", row.waiting ? `${plural(row.waiting, "update")} ${row.waiting === 1 ? "waits" : "wait"} in its repository` : `${plural(row.alerts, "security alert")} in its repository`, { security: row.security, next: row.next });
  const stale = staleReason(cloudflare, now, "Cloudflare");
  if (stale) return say("unknown", stale);
  if (!found) return say("unknown", "BoxPilot does not know which repository it is built from");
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
 * @param {{ github?: any, cloudflare?: any, saved?: { github: boolean, cloudflare: boolean } | null, writer?: boolean, links?: Record<string, string>, running?: boolean, scheduled?: boolean }} look
 * @param {Date} now
 */
export function describeSources({ github = null, cloudflare = null, saved = null, writer = false, links = {}, running = false, scheduled = true }, now) {
  const groups = [];
  const repositories = github?.data?.repositories ?? [];
  const judged = repositories.filter((repository) => !repository.skipped).map((repository) => ({ repository, row: repositoryRow(repository, github, now) }));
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
    const read = sites.map((site) => ({ site, row: siteRow(site, { repositories, rows, links, cloudflare, github, now }) }));
    groups.push({
      id: "websites", title: "Websites", scheduled, readAt: cloudflare?.readAt ?? null, lacks: permissionsLacking(cloudflare?.data?.problems ?? []),
      rows: sites.length || !staleReason(cloudflare, now, "Cloudflare") ? read.flatMap(({ row }) => (row ? [row] : [])) : [unread("websites", "Websites", staleReason(cloudflare, now, "Cloudflare"))],
      unwatched: [...read.filter(({ row }) => !row).map(({ site }) => ({ id: `site:${site.id}`, site: site.id, name: site.hostnames[0], url: `https://${site.hostnames[0]}`, why: "built from no repository" })), ...(cloudflare?.data?.others ?? []).map((name) => ({ id: name, name, why: "a Worker with no hostname" }))],
      repositories: repositories.filter((repository) => !repository.skipped).map((repository) => repository.name).sort((left, right) => left.localeCompare(right)),
    });
  }
  return { groups, connect: saved ? ["github", "cloudflare"].filter((source) => !saved[source]) : [], writer, running };
}

/**
 * @param {{ helper: { request: (operation: string, parameters?: any, options?: any) => Promise<any> }, store: any, settings?: () => { enabled: boolean, githubRepos: string[] }, now?: () => Date }} dependencies
 */
export function createSourceUpdates({ helper, store, settings = () => ({ enabled: true, githubRepos: [] }), now = () => new Date() }) {
  let reading = null;
  let saved = null;
  let writes = false;
  const kept = () => { const value = store.getSetting(readSetting, null); return isObject(value) ? value : {}; };
  const links = () => { const value = store.getSetting(linkSetting, null); return isObject(value) ? value : {}; };

  /** Which tokens are saved. When the helper does not say, what it said last. */
  async function tokens() {
    const answer = await helper.request("audit.tokens.inspect", {}, { timeoutMs: 30_000 }).catch(() => null);
    if (isObject(answer?.tokens)) saved = { github: answer.tokens.github?.saved === true, cloudflare: answer.tokens.cloudflare?.saved === true };
    if (isObject(answer?.writer)) writes = answer.writer.saved === true;
    return saved;
  }

  async function readOnce() {
    const has = await tokens();
    if (!has?.github && !has?.cloudflare) return;
    const at = now().toISOString();
    let run;
    try { run = await helper.request("audit.updates.collect", { githubRepos: settings().githubRepos }, { timeoutMs: 7 * 60_000 }); } catch (error) { run = { failed: String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 300) }; }
    const before = kept();
    // A source that failed keeps what it said last, with why there is nothing newer.
    const next = (source) => {
      const answer = run[source];
      if (answer?.ok) { const { ok: _ok, message: _message, ...data } = answer; return { readAt: run.finishedAt ?? at, failedAt: null, error: null, data }; }
      return has[source] ? { ...before[source], failedAt: at, error: run.failed ?? answer?.message ?? "it gave no answer" } : null;
    };
    store.setSetting(readSetting, { github: next("github"), cloudflare: next("cloudflare"), triedAt: at }, { updatedBy: null });
  }
  const read = () => (reading ??= readOnce().finally(() => { reading = null; }));

  /** What is known, with the tokens as they are now. A person who asks starts a read; it takes about a minute, so they get what is known with `running`. */
  async function look({ refresh = false } = {}) {
    if (refresh && !(now().getTime() - Date.parse(kept().triedAt ?? "") < pressedMs)) read().catch(logged("The repositories and websites"));
    const has = await tokens();
    const { github = null, cloudflare = null } = kept();
    return { github, cloudflare, saved: has, writer: writes, links: links(), running: Boolean(reading), scheduled: settings().enabled };
  }

  const repositories = () => (kept().github?.data?.repositories ?? []).filter((repository) => !repository.skipped);
  /** What one repository still needs, or null when it is not one that was read. */
  const setup = (name) => { const found = repositories().find((repository) => same(repository.name, name)); return found?.lists && found.merge ? repositorySetup(found) : null; };
  const script = () => setupScript(repositories().filter((repository) => repository.lists));

  /** Whether the token that may update the repositories is saved (ADR-024). */
  const writer = async () => { await tokens(); return writes; };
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

  /** Which repository a site is built from, as the owner says; null forgets it, and BoxPilot goes by what it can tell. */
  function link(site, repository, updatedBy) {
    if (!(kept().cloudflare?.data?.sites ?? []).some((entry) => entry.id === site)) return false;
    if (repository !== null && repository !== noRepository && !repositoryName.test(repository)) return false;
    const next = { ...links(), [site]: repository };
    if (repository === null) delete next[site];
    store.setSetting(linkSetting, next, { updatedBy });
    return true;
  }

  function due() {
    const state = kept();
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

  return { look, read, tick, setup, script, link, writer, waiting, maySet, settled, start };
}
