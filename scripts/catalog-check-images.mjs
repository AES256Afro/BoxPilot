#!/usr/bin/env node
/**
 * Verify every catalog manifest's image tag exists in its registry (anonymous pull scope), that a
 * tag pinned with a digest (`repo:tag@sha256:…`) still points at that digest, and that the
 * linux/amd64 and linux/arm64 images under the pinned index are still there.
 *   node scripts/catalog-check-images.mjs        # exit 1 if any image is missing, moved or gone
 *
 * A publisher can re-push a tag, and a compromised registry account can repoint one. A moved tag
 * fails here, so the new digest arrives as a reviewed catalog change (catalog-pin-digests.mjs
 * --refresh) rather than as different bytes on the next install.
 *
 * The pin is the multi-arch index's digest, and an index is rewritten whole when any one platform
 * under it is re-pushed. So a changed index digest is not by itself a changed image: when only the
 * platforms BoxPilot never runs moved, this reports RESTACK and does not fail. The pin is then
 * stale but harmless, and `--refresh` moves it in the weekly catalog-updates pull request.
 *
 * A registry can also delete the images and keep the index. The tag then answers 200 with the pinned
 * digest while every install fails with "manifest unknown", as Forgejo 16.0.2 did on Codeberg. That
 * is NOIMAGE, and only another tag fixes it. UNREAD is a question the registry did not answer.
 *
 * Docker Hub allows 100 anonymous manifest GETs an hour for each address and the catalog names more
 * images there than that. A HEAD is not counted, so the images are asked for with HEADs, and which
 * digests to ask for comes from Docker Hub's web API, which has a limit of its own (180 a minute).
 * What this leaves out is in ADR-016's addendum in docs/DECISIONS.md.
 */
import { setTimeout as delay } from "node:timers/promises";
import { loadCatalog } from "../server/catalog/index.mjs";

export const accept = "application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json";

/** Every BoxPilot server is one of these: the deployment target is Ubuntu Server on amd64 or arm64. */
export const targetedPlatforms = ["linux/amd64", "linux/arm64"];

const dockerHub = "registry-1.docker.io";

export function parseReference(reference) {
  const [name] = reference.split("@");
  const [repo, tag = "latest"] = name.split(/:(?=[^/]+$)/);
  const first = repo.split("/")[0];
  const hasRegistry = repo.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  const registry = hasRegistry ? first : dockerHub;
  let path = hasRegistry ? repo.split("/").slice(1).join("/") : repo.includes("/") ? repo : `library/${repo}`;
  let host = registry;
  if (registry === "lscr.io") { host = "ghcr.io"; path = `linuxserver/${path.split("/").pop()}`; }
  if (registry === "docker.io") { host = dockerHub; }
  return { host, path, tag };
}

/** The digest a reference pins (`sha256:…`), or null for a plain tag. */
export function pinnedDigest(reference) {
  return String(reference).match(/@(sha256:[a-f0-9]{64})$/)?.[1] ?? null;
}

/** Whether the reference names a tag (`repo:tag`, with or without a digest after it). */
export function hasTag(reference) {
  const [name] = String(reference).split("@");
  return name.lastIndexOf(":") > name.lastIndexOf("/");
}

export async function bearer(host, path, challenge, fetchImpl = fetch) {
  const realm = challenge?.match(/realm="([^"]+)"/)?.[1] ?? (host === dockerHub ? "https://auth.docker.io/token" : `https://${host}/token`);
  const service = challenge?.match(/service="([^"]+)"/)?.[1] ?? (host === dockerHub ? "registry.docker.io" : host);
  const response = await fetchImpl(`${realm}?service=${encodeURIComponent(service)}&scope=repository:${path}:pull`);
  const body = await response.json().catch(() => ({}));
  return body.token ?? body.access_token ?? null;
}

/**
 * Ask, and when the host answers 429 ask once more after the time it names, or after a minute: the
 * short limits (Docker Hub's web API, ghcr.io) are over by then, and two runs close together reach
 * them. A host that still refuses goes in `refused` and is not waited for again.
 */
async function askPatiently(host, ask, { wait = delay, refused = new Set() } = {}) {
  const response = await ask();
  if (response.status !== 429 || refused.has(host)) return response;
  const seconds = Number(response.headers.get("retry-after"));
  await wait(seconds > 0 && seconds < 61 ? seconds * 1000 : 61_000);
  const again = await ask();
  if (again.status === 429) refused.add(host);
  return again;
}

/**
 * One registry request, retried with an anonymous pull token when the registry asks for one.
 * `tokens` keeps that token for the next question about the same repository.
 */
async function registryRequest(url, { host, path, method, fetchImpl = fetch, tokens = new Map(), wait, refused }) {
  const repository = `${host}/${path}`;
  const ask = () => askPatiently(host, () => fetchImpl(url, { method, headers: { Accept: accept, ...(tokens.has(repository) ? { Authorization: `Bearer ${tokens.get(repository)}` } : {}) } }), { wait, refused });
  const response = await ask();
  if (response.status !== 401) return response;
  const token = await bearer(host, path, response.headers.get("www-authenticate"), fetchImpl);
  if (!token) return response;
  tokens.set(repository, token);
  return ask();
}

/** @typedef {{ fetchImpl?: typeof fetch, tokens?: Map<string, string>, wait?: (milliseconds: number) => Promise<unknown>, refused?: Set<string> }} RegistryOptions */

/** HEAD one manifest of the reference's repository, by tag or by digest. Docker Hub does not count a HEAD as a pull. */
async function headManifest(reference, target, options) {
  const { host, path } = parseReference(reference);
  return registryRequest(`https://${host}/v2/${path}/manifests/${target}`, { ...options, host, path, method: "HEAD" });
}

/**
 * HEAD the reference's tag. `digest` is the registry's Docker-Content-Digest for it: the multi-arch
 * index when there is one, which is also what Docker records in RepoDigests after a pull by tag.
 */
export async function headTag(reference, /** @type {RegistryOptions} */ options = {}) {
  // `repo@sha256:…` with no tag: nothing can move, so ask for the digest itself.
  const { tag } = parseReference(reference);
  const response = await headManifest(reference, hasTag(reference) ? tag : pinnedDigest(reference) ?? tag, options);
  const digest = response.headers.get("docker-content-digest");
  return { status: response.status, digest: response.status === 200 && /^sha256:[a-f0-9]{64}$/.test(digest ?? "") ? digest : null };
}

/** GET one manifest of the reference's repository by digest, parsed. `body` is null unless it is 200 JSON. */
export async function getManifest(reference, target, /** @type {RegistryOptions} */ options = {}) {
  const { host, path } = parseReference(reference);
  const response = await registryRequest(`https://${host}/v2/${path}/manifests/${target}`, { ...options, host, path, method: "GET" });
  if (response.status !== 200) return { status: response.status, body: null };
  return { status: response.status, body: await response.json().catch(() => null) };
}

/**
 * An index's per-platform manifest digests, keyed `os/architecture` so `arm64/v8` and a bare
 * `arm64` are one platform. `unknown/unknown` attestation entries are not images and are dropped;
 * a single-platform manifest has no entries at all, so this is empty for it.
 */
export function platformDigests(index) {
  const digests = new Map();
  for (const entry of index?.manifests ?? []) {
    const { os, architecture } = entry?.platform ?? {};
    if (!os || !architecture || os === "unknown" || architecture === "unknown" || !entry.digest) continue;
    const platform = `${os}/${architecture}`;
    if (!digests.has(platform)) digests.set(platform, new Set());
    digests.get(platform).add(entry.digest);
  }
  return digests;
}

/**
 * Which platforms moved between two indexes. `changed` is the targeted ones whose manifest digests
 * differ or that have gone — the ones that mean a BoxPilot server would pull other bytes. `rebuilt`
 * is everything else that moved or appeared, which no BoxPilot server pulls.
 */
export function comparePlatforms(pinnedIndex, currentIndex) {
  const before = platformDigests(pinnedIndex);
  const after = platformDigests(currentIndex);
  const same = (platform) => {
    const [was, now] = [before.get(platform), after.get(platform)];
    return Boolean(now && was && now.size === was.size && [...was].every((digest) => now.has(digest)));
  };
  const changed = [];
  const rebuilt = [];
  for (const platform of before.keys()) {
    if (same(platform)) continue;
    if (!targetedPlatforms.includes(platform)) rebuilt.push(platform);
    else changed.push(after.has(platform) ? platform : `${platform} (gone)`);
  }
  for (const platform of after.keys()) if (!before.has(platform)) rebuilt.push(`${platform} (new)`);
  return { changed, rebuilt };
}

/**
 * The pinned index, or on Docker Hub the same list of platforms from its web API. That API answers
 * for a tag, not a digest, so its answer counts only while it names the pinned digest; otherwise the
 * index itself is read, which costs one of the hour's 100.
 */
async function readPinnedIndex(reference, pinned, options) {
  const { host, path, tag } = parseReference(reference);
  if (host === dockerHub && hasTag(reference)) {
    const [namespace, repository] = path.split("/");
    const url = `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${repository}/tags/${tag}`;
    const response = await askPatiently("hub.docker.com", () => (options.fetchImpl ?? fetch)(url), options);
    if (response.status !== 200) return { status: response.status, body: null };
    const listed = await response.json().catch(() => null);
    if (listed?.digest === pinned && Array.isArray(listed.images)) {
      return { status: 200, body: { manifests: listed.images.map(({ digest, ...platform }) => ({ digest, platform })) } };
    }
  }
  return getManifest(reference, pinned, options);
}

/**
 * Whether the images a BoxPilot server would pull are still behind the pinned index: `gone` names
 * the ones the registry has deleted, `unread` what it would not say. Only a 404 is a deletion; a
 * limit or an outage is not evidence of one, and is not a pass either.
 */
async function confirmPlatforms(reference, { status, body }, options) {
  if (status !== 200) return { gone: [], unread: [`the list of platforms under the pin (${status})`] };
  if (!Array.isArray(body?.manifests)) {
    // A single-platform image has no index: the pin is the image, and its tag has just answered.
    return { gone: [], unread: body?.config || body?.fsLayers ? [] : ["the list of platforms under the pin (not a manifest)"] };
  }
  const digests = platformDigests(body);
  const targeted = targetedPlatforms.flatMap((platform) => [...digests.get(platform) ?? []].map((digest) => ({ platform, digest })));
  if (!targeted.length) return { gone: [`any ${targetedPlatforms.join(" or ")} image`], unread: [] };
  const answers = await Promise.all(targeted.map(async ({ platform, digest }) => {
    const { status: answer } = await headManifest(reference, digest, options);
    return { answer, line: `${platform} ${digest.slice(0, 19)}… (${answer})` };
  }));
  return {
    gone: answers.filter(({ answer }) => answer === 404).map(({ line }) => line),
    unread: answers.filter(({ answer }) => answer !== 200 && answer !== 404).map(({ line }) => line),
  };
}

/**
 * Why a pinned index's digest changed: read both indexes and compare the platforms BoxPilot runs
 * on. Anything that cannot be compared fails as a move, so an unreadable index never reads as a
 * pass: a pinned index the registry has dropped, a reference that is not a multi-arch index, or a
 * request that errors.
 */
export async function comparePinnedIndex(reference, pinned, current, options = {}) {
  let before;
  let after;
  try {
    before = await getManifest(reference, pinned, options);
    after = await getManifest(reference, current, options);
  } catch (error) {
    return { moved: true, reason: `could not read the indexes to compare (${error.message})` };
  }
  if (before.status !== 200) return { moved: true, reason: `the registry no longer serves the pinned digest (${before.status})` };
  if (after.status !== 200) return { moved: true, reason: `could not read the index the tag now names (${after.status})` };
  const platforms = comparePlatforms(before.body, after.body);
  const targeted = [...platformDigests(before.body).keys()].filter((platform) => targetedPlatforms.includes(platform));
  if (!targeted.length) return { moved: true, platforms, reason: `the pinned digest names no ${targetedPlatforms.join(" or ")} image to compare` };
  if (platforms.changed.length) return { moved: true, platforms, reason: `${platforms.changed.join(", ")} changed` };
  return { moved: false, restacked: true, platforms, index: before };
}

/**
 * `moved` when the reference pins a digest and the bytes a BoxPilot server would pull have changed;
 * `restacked` when the pinned index was rewritten but linux/amd64 and linux/arm64 are the same
 * manifests as before. `gone` lists the images of those two that the registry has deleted from
 * under a pin that still answers, and `unread` what could not be asked. A pinned tag whose registry
 * gives no digest cannot be checked, which is a failure too: it must not read as a pass.
 */
export async function checkImage(reference, /** @type {RegistryOptions} */ given = {}) {
  const options = { tokens: new Map(), refused: new Set(), ...given };
  const { status, digest } = await headTag(reference, options);
  const pinned = pinnedDigest(reference);
  const unverified = Boolean(pinned && status === 200 && !digest);
  const drifted = Boolean(pinned && digest && digest !== pinned);
  const result = { reference, status, digest, pinned, moved: drifted, restacked: false, unverified, platforms: { changed: [], rebuilt: [] }, reason: null, gone: [], unread: [] };
  let index = null;
  if (drifted) {
    const { index: before = null, ...compared } = await comparePinnedIndex(reference, pinned, digest, options);
    Object.assign(result, compared);
    index = before;
  }
  if (pinned && digest && !result.moved) {
    try {
      Object.assign(result, await confirmPlatforms(reference, index ?? await readPinnedIndex(reference, pinned, options), options));
    } catch (error) {
      result.unread = [`the images under the pin (${error.message})`];
    }
  }
  return { ...result, ok: status === 200 && !result.moved && !unverified && !result.gone.length && !result.unread.length };
}

/**
 * Every reference's result, keyed by it. Sidecars share images, so each is asked about once, eight at
 * a time, and a host that refuses is waited for once in the whole run.
 */
export async function checkImages(references, check = checkImage) {
  const waiting = [...new Set(references)];
  const results = new Map();
  const refused = new Set();
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let reference = waiting.shift(); reference; reference = waiting.shift()) {
      const unreached = (error) => ({ reference, ok: false, unread: [`the tag (${error.message})`] });
      results.set(reference, await check(reference, { refused }).catch(unreached));
    }
  }));
  return results;
}

export function checkLine(id, result) {
  const word = result.moved ? "MOVED  " : result.gone?.length ? "NOIMAGE" : result.unread?.length ? "UNREAD " : result.restacked ? "RESTACK" : result.unverified ? "NODIGST" : result.ok ? "ok     " : "MISSING";
  const rebuilt = result.platforms?.rebuilt?.length ? result.platforms.rebuilt.join(", ") : "no platform";
  const detail = result.moved
    ? [`tag now points to ${result.digest}`, result.reason].filter(Boolean).join("; ")
    : result.gone?.length ? `the index is there but the registry no longer has ${result.gone.join(", ")}; installs fail until the manifest names a tag that is whole`
    : result.unread?.length ? `could not confirm ${result.unread.join(", ")}`
    : result.restacked ? `tag now points to ${result.digest}; ${rebuilt} rebuilt, nothing BoxPilot runs changed`
    : result.unverified ? "registry gave no digest to compare"
    : String(result.status);
  return `${word} ${id.padEnd(14)} ${result.reference} (${detail})`;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const { manifests, problems } = await loadCatalog();
  let failed = problems.length;
  let restacked = 0;
  for (const problem of problems) console.log(`INVALID ${problem.file}: ${problem.errors.join("; ")}`);
  const images = manifests.flatMap((manifest) => [manifest.image.reference, ...(manifest.sidecars ?? []).map((sidecar) => sidecar.image)]
    .map((reference) => ({ id: manifest.id, reference })));
  const results = await checkImages(images.map(({ reference }) => reference));
  for (const { id, reference } of images) {
    const result = results.get(reference);
    console.log(checkLine(id, result));
    if (!result.ok) failed += 1;
    if (result.restacked) restacked += 1;
  }
  if (restacked) console.log(`${restacked} pin${restacked === 1 ? "" : "s"} are stale on platforms BoxPilot does not run; catalog-pin-digests.mjs --refresh --write moves them in the weekly update.`);
  process.exitCode = failed ? 1 : 0;
}
