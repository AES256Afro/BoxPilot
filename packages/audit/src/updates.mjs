/**
 * What waits to be updated outside the server: the repositories GitHub shows this token, and the
 * websites Cloudflare serves. Its own read beside the audit's, because it is made more often and
 * answers a different question. The result holds no token and no file's contents.
 */
import { createCloudflareReader } from "./cloudflare/client.mjs";
import { collectSites } from "./cloudflare/updates.mjs";
import { createGithubReader } from "./github/client.mjs";
import { collectRepositoryUpdates, findMentions } from "./github/updates.mjs";

/**
 * A source with no token answers null; one that failed answers `ok: false` with why. The second token
 * of a source is the one that may update things there: it reads only what the first may not, through
 * the same reader, which has GET and nothing else.
 * @param {{
 *   cloudflareToken?: string | null, cloudflareSecond?: string | null, githubToken?: string | null, githubSecond?: string | null, githubRepos?: string[] | null,
 *   folders?: Record<string, string[]>, settled?: string[], fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void>,
 * }} options folders: by repository, the folders its websites are built from; settled: Workers nobody has to look up in the repositories
 */
export async function runUpdates({ cloudflareToken = null, cloudflareSecond = null, githubToken = null, githubSecond = null, githubRepos = null, folders = {}, settled = [], fetcher = fetch, now = () => new Date(), sleep } = {}) {
  const startedAt = now().toISOString();
  const tokens = [cloudflareToken, cloudflareSecond, githubToken, githubSecond].filter(Boolean).map(String);
  const one = async (token, read, nothing) => {
    if (!token) return null;
    try { return await read(); } catch (error) { return { ok: false, message: tokens.reduce((text, secret) => text.split(secret).join("[token]"), String(error?.message ?? error)).slice(0, 300), ...nothing }; }
  };
  const onGithub = (token) => createGithubReader({ token: String(token), fetcher, sleep });
  const onCloudflare = (token) => createCloudflareReader({ token: String(token), fetcher, sleep });
  const [github, cloudflare] = await Promise.all([
    one(githubToken, () => collectRepositoryUpdates(onGithub(githubToken), { only: githubRepos, spare: githubSecond ? onGithub(githubSecond) : null, folders }), { repositories: [], truncated: false }),
    one(cloudflareToken, () => collectSites(onCloudflare(cloudflareToken), { builder: cloudflareSecond ? onCloudflare(cloudflareSecond) : null, fetcher }), { sites: [], others: [], problems: [] }),
  ]);
  const repositories = (github?.repositories ?? []).filter((repository) => !repository.skipped);
  const configured = new Set([...settled, ...repositories.flatMap((repository) => (repository.workers ?? []).map((worker) => worker.name))]);
  const unknown = (cloudflare?.sites ?? []).filter((site) => !site.repository && !configured.has(site.name)).map((site) => site.name).slice(0, 15);
  // Whichever token may search: without an answer the owner chooses with nothing suggested.
  const mentions = unknown.length && repositories.length ? await findMentions(onGithub(githubSecond ?? githubToken), { workers: unknown, repositories: repositories.map((repository) => repository.name), sleep }).catch(() => ({})) : {};
  return { startedAt, finishedAt: now().toISOString(), github, cloudflare, mentions };
}
