/**
 * What waits to be updated outside the server: the repositories GitHub shows this token, and the
 * websites Cloudflare serves. Its own read beside the audit's, because it is made more often and
 * answers a different question. The result holds no token and no file's contents.
 */
import { createCloudflareReader } from "./cloudflare/client.mjs";
import { collectSites } from "./cloudflare/updates.mjs";
import { createGithubReader } from "./github/client.mjs";
import { collectRepositoryUpdates } from "./github/updates.mjs";

/**
 * A source with no token answers null; one that failed answers `ok: false` with why.
 * @param {{ cloudflareToken?: string | null, githubToken?: string | null, githubRepos?: string[] | null, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void> }} options
 */
export async function runUpdates({ cloudflareToken = null, githubToken = null, githubRepos = null, fetcher = fetch, now = () => new Date(), sleep } = {}) {
  const startedAt = now().toISOString();
  const one = async (token, read, nothing) => {
    if (!token) return null;
    try { return await read(); } catch (error) { return { ok: false, message: String(error?.message ?? error).split(token).join("[token]").slice(0, 300), ...nothing }; }
  };
  const [github, cloudflare] = await Promise.all([
    one(githubToken, () => { const reader = createGithubReader({ token: String(githubToken), fetcher, sleep }); return collectRepositoryUpdates(reader, { only: githubRepos }).then((read) => ({ ...read, requests: reader.requests.length })); }, { repositories: [], truncated: false }),
    one(cloudflareToken, () => { const reader = createCloudflareReader({ token: String(cloudflareToken), fetcher, sleep }); return collectSites(reader).then((read) => ({ ...read, requests: reader.requests.length })); }, { sites: [], others: [], problems: [] }),
  ]);
  return { startedAt, finishedAt: now().toISOString(), github, cloudflare };
}
