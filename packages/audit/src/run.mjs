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
import { bySeverity, countBySeverity } from "./findings.mjs";

export const auditFormat = 1;

/**
 * @param {{ cloudflareToken?: string | null, githubToken?: string | null, githubRepos?: string[] | null, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void> }} options
 */
export async function runAudit({ cloudflareToken = null, githubToken = null, githubRepos = null, fetcher = fetch, now = () => new Date(), sleep } = {}) {
  const startedAt = now().toISOString();
  const sources = {};
  const results = [];
  const jobs = [];
  if (cloudflareToken) {
    jobs.push((async () => {
      try {
        const snapshot = await collectCloudflare(createCloudflareReader({ token: cloudflareToken, fetcher, sleep }), { now });
        results.push(...cloudflareChecks(snapshot, { now: now() }));
        sources.cloudflare = { ok: snapshot.ok, message: snapshot.ok ? null : snapshot.message, startedAt: snapshot.startedAt, finishedAt: snapshot.finishedAt, inventory: cloudflareInventory(snapshot), requests: snapshot.requests.length };
      } catch (error) {
        sources.cloudflare = { ok: false, message: String(error?.message ?? error).split(cloudflareToken).join("[token]").slice(0, 300), inventory: null, requests: 0 };
      }
    })());
  }
  if (githubToken) {
    jobs.push((async () => {
      try {
        const snapshot = await collectGithub(createGithubReader({ token: githubToken, fetcher, sleep }), { now, only: githubRepos });
        results.push(...githubChecks(snapshot, { now: now() }));
        sources.github = { ok: snapshot.ok, message: snapshot.ok ? null : snapshot.message, startedAt: snapshot.startedAt, finishedAt: snapshot.finishedAt, inventory: githubInventory(snapshot), requests: snapshot.requests.length };
      } catch (error) {
        sources.github = { ok: false, message: String(error?.message ?? error).split(githubToken).join("[token]").slice(0, 300), inventory: null, requests: 0 };
      }
    })());
  }
  await Promise.all(jobs);
  results.sort(bySeverity);
  return { format: auditFormat, startedAt, finishedAt: now().toISOString(), sources, results, counts: countBySeverity(results) };
}
