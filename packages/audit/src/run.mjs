/**
 * One audit run over whichever sources have a token. The result holds the check results, a
 * per-source inventory for the page, and how many requests were made; never a token.
 */
import { createCloudflareReader } from "./cloudflare/client.mjs";
import { collectCloudflare } from "./cloudflare/collect.mjs";
import { cloudflareChecks, cloudflareInventory } from "./cloudflare/rules.mjs";
import { createGithubReader } from "./github/client.mjs";
import { collectGithub } from "./github/collect.mjs";
import { githubChecks, githubInventory } from "./github/rules.mjs";
import { createGoogleKeyChecker, parseServiceAccount } from "./google/client.mjs";
import { bySeverity, countBySeverity } from "./findings.mjs";

export const auditFormat = 1;

/**
 * `googleAccount` is a service account's JSON key: with it, each committed Google API key is looked
 * up with Google to say whether it is the owner's (ADR-021, addendum). It needs the GitHub token.
 * @param {{ cloudflareToken?: string | null, githubToken?: string | null, githubRepos?: string[] | null, googleAccount?: string | null, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void> }} options
 */
export async function runAudit({ cloudflareToken = null, githubToken = null, githubRepos = null, googleAccount = null, fetcher = fetch, now = () => new Date(), sleep } = {}) {
  const startedAt = now().toISOString();
  const sources = {};
  const results = [];
  const jobs = [];
  /** @type {any} */
  let google = null;
  if (googleAccount) {
    try {
      google = await createGoogleKeyChecker({ account: parseServiceAccount(googleAccount), fetcher, now, sleep });
    } catch (error) {
      google = { ok: false, message: String(error?.message ?? error).slice(0, 300) };
    }
    if (!google.ok) sources.google = { ok: false, message: google.message, inventory: null, requests: 0 };
    else if (!githubToken) sources.google = { ok: false, message: "Google checks the keys GitHub found: save a GitHub token too.", inventory: null, requests: 0 };
  }
  if (cloudflareToken) {
    jobs.push((async () => {
      try {
        const snapshot = await collectCloudflare(createCloudflareReader({ token: cloudflareToken, fetcher, sleep }), { now });
        results.push(...cloudflareChecks(snapshot, { now: now() }));
        // With neither list there is nothing under them either: that is a source not read, whatever the token said.
        const listed = !snapshot.ok || snapshot.accountsRead.ok || snapshot.zonesRead.ok;
        sources.cloudflare = { ok: snapshot.ok && listed, message: !snapshot.ok ? snapshot.message : listed ? null : `Neither the accounts nor the domains could be read: ${snapshot.zonesRead.message ?? snapshot.accountsRead.message ?? "no answer"}`, startedAt: snapshot.startedAt, finishedAt: snapshot.finishedAt, inventory: cloudflareInventory(snapshot), requests: snapshot.requests.length };
      } catch (error) {
        sources.cloudflare = { ok: false, message: String(error?.message ?? error).split(cloudflareToken).join("[token]").slice(0, 300), inventory: null, requests: 0 };
      }
    })());
  }
  if (githubToken) {
    jobs.push((async () => {
      try {
        const snapshot = await collectGithub(createGithubReader({ token: githubToken, fetcher, sleep }), { now, only: githubRepos, checkers: google?.ok ? { google } : null });
        results.push(...githubChecks(snapshot, { now: now() }));
        sources.github = { ok: snapshot.ok, message: snapshot.ok ? null : snapshot.message, startedAt: snapshot.startedAt, finishedAt: snapshot.finishedAt, inventory: githubInventory(snapshot), requests: snapshot.requests.length };
      } catch (error) {
        sources.github = { ok: false, message: String(error?.message ?? error).split(githubToken).join("[token]").slice(0, 300), inventory: null, requests: 0 };
      }
    })());
  }
  await Promise.all(jobs);
  if (google?.ok && githubToken) {
    const verdicts = results.filter((entry) => entry.evidence?.issuer?.issuer === "google").map((entry) => entry.evidence.issuer.answer);
    const count = (answer) => verdicts.filter((value) => value === answer).length;
    sources.google = { ok: true, message: null, inventory: { account: google.account, looked: google.looked(), yours: count("yours"), notAKey: count("not-a-key") + count("not-found"), otherProject: count("other-project"), unknown: count("unknown") }, requests: google.requests.length };
  }
  // A looked-up key must never leave the run, whatever an API echoed back.
  if (google?.seen?.size) {
    const text = JSON.stringify({ sources, results });
    for (const value of google.seen) if (text.includes(value)) throw new Error("The audit's answer held a looked-up key, so it was not kept");
  }
  results.sort(bySeverity);
  return { format: auditFormat, startedAt, finishedAt: now().toISOString(), sources, results, counts: countBySeverity(results) };
}
