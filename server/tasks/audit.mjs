/**
 * The Audit's network half (M117, ADR-021): root tasks, because the helper has no network and the
 * tokens are in the root-only credential store. Each reads the tokens itself, uses each one in one
 * header to its own API through packages/audit's GET-only readers, and returns results with no token
 * in them. Nothing here writes anywhere but the task's own result.
 */
import { createCloudflareReader, createGithubReader, createGoogleKeyChecker, githubWriteScopes, parseServiceAccount, runAudit, runUpdates, writePermission } from "../../packages/audit/src/index.mjs";
import { auditCredentials } from "../audit.mjs";
import { createCredentialStore } from "../credentials.mjs";
import { writerCredential } from "../repository-writer.mjs";
import { deployerCredential } from "../website-deployer.mjs";

const repoPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/** The repositories the owner limited the audit to; none means all the token can see. */
const watchedRepos = (names) => (Array.isArray(names) ? names : []).filter((name) => typeof name === "string" && repoPattern.test(name) && !name.includes("..")).slice(0, 100);

/**
 * One audit run over every source with a saved token.
 * @param {{ githubRepos?: string[] }} [parameters]
 * @param {{ credentials?: any, fetcher?: typeof fetch, now?: () => Date, log?: (line: string, stream?: string) => void }} [context]
 */
export async function auditCollect({ githubRepos = [] } = {}, { credentials = createCredentialStore(), fetcher = fetch, now = () => new Date(), log = () => {} } = {}) {
  const repos = watchedRepos(githubRepos);
  const [cloudflareToken, githubToken, googleAccount] = await Promise.all([credentials.read(auditCredentials.cloudflare), credentials.read(auditCredentials.github), credentials.read(auditCredentials.google)]);
  if (!cloudflareToken && !githubToken) return { startedAt: now().toISOString(), finishedAt: now().toISOString(), sources: {}, results: [], counts: {}, error: "No audit token is saved. Save a read-only Cloudflare or GitHub token on the Audit page." };
  log(`Reading ${[cloudflareToken ? "Cloudflare" : null, githubToken ? "GitHub" : null].filter(Boolean).join(" and ")} with read-only tokens${googleAccount && githubToken ? ", and asking Google whose each leaked Google key is" : ""}`, "stdout");
  const run = await runAudit({ cloudflareToken, githubToken, githubRepos: repos.length ? repos : null, googleAccount: googleAccount || null, fetcher, now });
  const text = JSON.stringify(run);
  // A token must never leave this task, whatever an API echoed back.
  let privateKey = null;
  try { privateKey = googleAccount ? parseServiceAccount(googleAccount).privateKey : null; } catch { privateKey = null; }
  const keyBody = privateKey ? privateKey.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "").slice(0, 64) : null;
  for (const token of [cloudflareToken, githubToken, keyBody]) if (token && text.includes(token)) throw new Error("The audit's answer held a token, so it was not kept");
  return run;
}

/**
 * What waits in the repositories and on the websites, for Updates: a read of its own with the Audit's
 * tokens. What one of those may not read is asked with the token that may update things there, when
 * the owner gave BoxPilot one (ADR-025): through the same readers, which only have GET.
 * @param {{ githubRepos?: string[], folders?: Array<{ repository: string, folder: string }>, settled?: string[] }} [parameters]
 * @param {{ credentials?: any, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void>, log?: (line: string, stream?: string) => void }} [context]
 */
export async function auditUpdates({ githubRepos = [], folders = [], settled = [] } = {}, { credentials = createCredentialStore(), fetcher = fetch, now = () => new Date(), sleep, log = () => {} } = {}) {
  const repos = watchedRepos(githubRepos);
  const [cloudflareToken, githubToken, cloudflareSecond, githubSecond] = await Promise.all([auditCredentials.cloudflare, auditCredentials.github, deployerCredential, writerCredential].map((name) => credentials.read(name)));
  log("Reading what waits in the repositories and on the websites", "stdout");
  /** @type {Record<string, string[]>} */
  const byRepository = {};
  for (const { repository, folder } of folders) (byRepository[repository] ??= []).push(folder);
  const run = await runUpdates({ cloudflareToken, githubToken, cloudflareSecond, githubSecond, githubRepos: repos.length ? repos : null, folders: byRepository, settled, fetcher, now, ...(sleep ? { sleep } : {}) });
  const text = JSON.stringify(run);
  for (const token of [cloudflareToken, githubToken, cloudflareSecond, githubSecond]) if (token && text.includes(token)) throw new Error("The answer held a token, so it was not kept");
  return run;
}

/**
 * A token just saved, checked before it is kept: that it works, when it expires, and that it cannot
 * change anything where that can be told. A token that can write is refused.
 * @param {{ source?: "cloudflare" | "github" | "google" }} [parameters]
 * @param {{ credentials?: any, fetcher?: typeof fetch }} [context]
 */
export async function auditTokenCheck({ source } = {}, { credentials = createCredentialStore(), fetcher = fetch } = {}) {
  const name = auditCredentials[source];
  if (!name) throw new Error("Unknown audit source");
  const token = await credentials.read(name);
  if (!token) throw new Error("No token is saved for this source");
  if (source === "google") {
    let account;
    try { account = parseServiceAccount(token); } catch (error) { return { ok: false, reason: error.message }; }
    const checker = await createGoogleKeyChecker({ account, fetcher });
    if (!checker.ok) return { ok: false, reason: checker.message };
    // A value that is no Google key: Google must say so, which proves the API is on and the account may ask.
    const probe = await checker.lookup(`AIzaSy${"0".repeat(33)}`);
    if (probe.answer === "unknown") return { ok: false, reason: probe.message ?? "Google did not answer a test lookup" };
    return { ok: true, kind: "service-account", login: account.clientEmail, expiresOn: null, readOnly: null, writes: [], reason: null };
  }
  if (source === "cloudflare") {
    const reader = createCloudflareReader({ token, fetcher });
    const verify = await reader.verify();
    if (!verify.ok) return { ok: false, reason: verify.message };
    if (verify.status !== "active") return { ok: false, reason: `Cloudflare says the token is ${verify.status}` };
    const lists = [];
    if (verify.kind === "user") lists.push(await reader.list("/user/tokens"));
    else if (verify.accountId) lists.push(await reader.list(`/accounts/${verify.accountId}/tokens`));
    const own = lists.filter((answer) => answer.ok).flatMap((answer) => answer.result).find((entry) => entry?.id === verify.id) ?? null;
    const writes = own ? (Array.isArray(own.policies) ? own.policies : []).filter((policy) => policy?.effect === "allow").flatMap((policy) => (Array.isArray(policy.permission_groups) ? policy.permission_groups : []).map((group) => group?.name)).filter(writePermission) : null;
    return { ok: !writes?.length, kind: verify.kind, expiresOn: verify.expiresOn ?? null, readOnly: writes === null ? null : !writes.length, writes: writes ?? [], reason: writes?.length ? `The token can change your account (${writes.slice(0, 4).join(", ")}). Make one with Read permissions only.` : null };
  }
  const reader = createGithubReader({ token, fetcher });
  const me = await reader.whoAmI();
  if (!me.ok) return { ok: false, reason: me.denied ? "GitHub did not accept this token" : me.message };
  const writes = me.kind === "classic" ? (me.scopes ?? []).filter((scope) => githubWriteScopes.includes(scope)) : null;
  return { ok: !writes?.length, kind: me.kind, login: me.login, expiresOn: me.expiresOn, readOnly: writes === null ? null : !writes.length, writes: writes ?? [], reason: writes?.length ? `This classic token can change your repositories (${writes.join(", ")}). Make a fine-grained token with Read permissions only.` : null };
}
