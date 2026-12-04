/**
 * Release notes in an app's update preview (M59). A manifest may say where its version's notes are
 * (`image.releaseNotes`); the preview links there, and when it is a GitHub release page the notes
 * themselves are read from GitHub's public API and shown as plain text, so "what changes" is answered
 * before the update rather than after it. Read from the web process, which has the network; bounded
 * in time and size, and kept for six hours per page so the preview never asks twice in a row.
 */
import { createGithubRequester } from "./github-provenance.mjs";

const githubRelease = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/releases\/tag\/([A-Za-z0-9._+-]{1,128})$/;

/**
 * The repository and tag of a GitHub release page, or null for any other address.
 * @param {unknown} url
 */
export function githubReleaseOf(url) {
  const match = typeof url === "string" ? githubRelease.exec(url) : null;
  if (!match || match[2] === "." || match[2] === "..") return null;
  return { owner: match[1], repository: match[2], tag: match[3] };
}

/**
 * Text someone else wrote, as plain lines: control characters gone, line breaks kept, at most
 * `maxLines` lines and `maxChars` characters, with a note when it was cut.
 * @param {unknown} text @param {{ maxLines?: number, maxChars?: number }} [limits]
 */
export function plainNotes(text, { maxLines = 60, maxChars = 6000 } = {}) {
  if (typeof text !== "string") return null;
  const lines = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").split("\n").map((line) => line.trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return null;
  let kept = lines.slice(0, maxLines).join("\n");
  const cut = lines.length > maxLines || kept.length > maxChars;
  if (kept.length > maxChars) kept = kept.slice(0, maxChars);
  return cut ? `${kept.trimEnd()}\n…` : kept;
}

/**
 * @param {{ requestJson?: (path: string, options?: { allowNotFound?: boolean }) => Promise<any>, clock?: () => number, ttlMs?: number }} [dependencies]
 */
export function createAppReleaseNotes({ requestJson = createGithubRequester(), clock = () => Date.now(), ttlMs = 6 * 60 * 60_000 } = {}) {
  /** @type {Map<string, { at: number, value: any }>} */
  const kept = new Map();

  /** What the preview shows for this manifest's version: the page, and its notes when they could be read. */
  async function read(manifest) {
    const url = typeof manifest?.image?.releaseNotes === "string" ? manifest.image.releaseNotes : null;
    const version = manifest?.image?.version ?? null;
    if (!url) return { url: null, version, notes: null };
    const release = githubReleaseOf(url);
    if (!release) return { url, version, notes: null };
    const held = kept.get(url);
    if (held && clock() - held.at < ttlMs) return held.value;
    let value;
    try {
      const body = await requestJson(`/repos/${release.owner}/${release.repository}/releases/tags/${encodeURIComponent(release.tag)}`, { allowNotFound: true });
      value = { url, version, notes: plainNotes(body?.body), name: typeof body?.name === "string" ? plainNotes(body.name, { maxLines: 1, maxChars: 160 }) : null, publishedAt: typeof body?.published_at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(body.published_at) ? body.published_at : null, ...(body ? {} : { error: "GitHub has no release under that name" }) };
    } catch (error) {
      // Not kept: the next preview asks again.
      return { url, version, notes: null, error: `GitHub could not be asked (${String(error?.message ?? error).slice(0, 120)})` };
    }
    kept.set(url, { at: clock(), value });
    while (kept.size > 200) kept.delete(kept.keys().next().value);
    return value;
  }

  return { read };
}
