#!/usr/bin/env node
/**
 * Move catalog pins to newer releases: the owner's own images to their newest release tag, or, with
 * --upstream, everyone else's to their newest patch release.
 *   node scripts/catalog-update-images.mjs --owner <github-owner>              # report only
 *   node scripts/catalog-update-images.mjs --owner <github-owner> --upstream   # the other images
 *   node scripts/catalog-update-images.mjs --owner <github-owner> --write \
 *     --title-file title.txt --body-file body.md                               # edit manifests
 *
 * FarSpace shipped sixty-odd releases in one day and each needed a hand-made pull request; the one
 * that waited fell 22 releases behind. The owner's own images are released on the owner's say-so
 * already, so following them is bookkeeping. An upstream release can change ports, users or data
 * layout, so an image somebody else publishes moves only inside the minor version its manifest pins,
 * and only when the new image has the pinned one's shape. Newer minor and major versions are listed
 * for a person. The two sets are separate runs, so that each gets its own pull request.
 *
 * For the owner's images, only plain release tags in the shape the manifest already pins (1.2.3, or
 * v1.2.3) are candidates: never `latest`, pre-releases, or a bare digest with no tag. A pin that
 * carries a digest (`repo:1.2.3@sha256:…`) moves to the new tag's digest with it. Each move compares
 * the new image's shape (platforms, user, exposed ports, volumes, healthcheck) with the pinned one
 * and lists any difference, because the manifest may need to change with it.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultCatalogDirectory, loadCatalog } from "../server/catalog/index.mjs";
import { accept, bearer, headTag, parseReference } from "./catalog-check-images.mjs";

const releasePattern = /^(v?)(\d+)\.(\d+)\.(\d+)$/;
const versionTagPattern = /^((?:[a-z]+-)?v?)(\d+([.-])\d+(?:\3\d+)*)((?:[-_].*)?)$/i;
const commitSuffix = /-(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/;
// PostgreSQL has numbered its bug-fix releases second since version 10: 16.15 to 16.16 keeps the data
// directory as it is, and only the first number asks for an upgrade of it.
const patchIsSecondNumber = new Set(["registry-1.docker.io/library/postgres"]);
// Publishers that give their preview builds version tags like a release's: only the version that this
// tag of theirs names is one.
const releaseTag = new Map([["ghcr.io/suwayomi/tachidesk", "stable"]]);

/** `repo:tag`, with the digest after it when there is one, or null when the reference has no tag. */
export function splitReference(reference) {
  if (typeof reference !== "string") return null;
  const match = reference.match(/^(.+\/[^/:@]+|[^/:@]+):([^/:@]+)(?:@(sha256:[a-f0-9]{64}))?$/);
  return match ? { repo: match[1], tag: match[2], digest: match[3] ?? null } : null;
}

export function isOwnedImage(reference, owner) {
  const parts = splitReference(reference);
  return Boolean(parts && owner && parts.repo.toLowerCase().startsWith(`ghcr.io/${owner.toLowerCase()}/`));
}

function releaseKey(match) {
  return [Number(match[2]), Number(match[3]), Number(match[4])];
}

function compareKeys(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The highest release tag above `current` with the same `v` prefix, or null. */
export function newestRelease(tags, current) {
  const pinned = String(current).match(releasePattern);
  if (!pinned) return null;
  let best = null;
  for (const tag of tags) {
    const match = String(tag).match(releasePattern);
    if (!match || match[1] !== pinned[1]) continue;
    if (compareKeys(releaseKey(match), releaseKey(pinned)) <= 0) continue;
    if (!best || compareKeys(releaseKey(match), releaseKey(best)) > 0) best = match;
  }
  return best ? best[0] : null;
}

export function isMajorMove(from, to) {
  const a = String(from).match(releasePattern);
  const b = String(to).match(releasePattern);
  return Boolean(a && b && a[2] !== b[2]);
}

/**
 * A tag as version numbers and the style around them, or null when it holds no version to compare.
 * Two tags are of one style when the prefix, the separator, how many numbers there are and the suffix
 * agree: `8.1.9-alpine` never becomes `8.1.10`, nor `1.2.3` the floating `1.3`. Three things in a
 * suffix change with every build and are not part of the style: LinuxServer's and Alpine's build
 * counters (`-ls322`, `-r0`), a bundled library's version (`_v2.0.14`) and a commit (`-cb3ebc72d`).
 */
function readVersionTag(tag) {
  const match = String(tag).match(versionTagPattern);
  if (!match) return null;
  const [, prefix, version, separator, suffix] = match;
  const written = version.split(separator);
  const build = [];
  const suffixStyle = suffix.replace(commitSuffix, "-<commit>").replace(/(-ls|-r|_v)(\d+(?:\.\d+)*)/g, (_, name, number) => {
    build.push(...number.split(".").map(Number));
    return `${name}#`;
  });
  return { tag: String(tag), written, numbers: written.map(Number), build, style: [prefix, separator, written.length, suffixStyle].join(" ") };
}

function compareNumbers(a, b) {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? -1) - (b[index] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

/** The highest version, on its latest build. A version with two builds told apart only by their commits is passed over: nothing says which is newer. */
function newestTag(candidates) {
  const sorted = [...candidates].sort((a, b) => compareNumbers(b.numbers, a.numbers) || compareNumbers(b.build, a.build));
  const same = (a, b) => Boolean(b) && !compareNumbers(a.numbers, b.numbers) && !compareNumbers(a.build, b.build);
  return sorted.find((candidate, index) => !same(candidate, sorted[index - 1]) && !same(candidate, sorted[index + 1]))?.tag ?? null;
}

/**
 * The newest tag of the pinned tag's style in each kind of step: `patch` inside the same minor
 * version, `minor` inside the same major one, `major` beyond it. The first number is the major
 * version and the second the minor one, whatever the publisher calls them; with `secondIsPatch` the
 * second is a patch already and nothing is minor. A date is not a later version than `0.23.1`
 * (kopia's nightly builds are `20261223.0.184337`). Null when the pinned tag holds no version.
 */
export function newerTags(tags, current, { secondIsPatch = false } = {}) {
  const pinned = readVersionTag(current);
  if (!pinned) return null;
  const startsWithYear = (tag) => tag.numbers[0] >= 1900;
  const newer = [...new Set(tags)].map(readVersionTag)
    .filter((tag) => tag && tag.style === pinned.style && startsWithYear(tag) === startsWithYear(pinned) && compareNumbers(tag.numbers, pinned.numbers) > 0);
  const step = (tag) => {
    if (tag.numbers[0] !== pinned.numbers[0]) return "major";
    return tag.numbers[1] === pinned.numbers[1] || secondIsPatch ? "patch" : "minor";
  };
  const newestIn = (kind) => newestTag(newer.filter((tag) => step(tag) === kind));
  return { patch: newestIn("patch"), minor: newestIn("minor"), major: newestIn("major") };
}

/**
 * What a manifest's `version:` becomes when its image moves. It is often the tag's version without the
 * rest (`4.0.19` beside `4.0.19.2979-ls322`), and the release notes link is built from it. Null when
 * it is spelled some other way, which a person has to move.
 */
export function versionAfter(version, from, to) {
  if (version === from) return to;
  const [, prefix, written] = String(version).match(/^(v?)(\d+(?:\.\d+)*)$/) ?? [];
  const [before, after] = [readVersionTag(from), readVersionTag(to)];
  if (!written || !before || !after) return null;
  const count = written.split(".").length;
  return before.written.slice(0, count).join(".") === written ? `${prefix}${after.written.slice(0, count).join(".")}` : null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rewrite one image's tag in a manifest's text, keeping comments and layout. The main image's
 * `version:` line moves with it when it spelled the same tag, or to `toVersion` when that is given.
 */
export function retag(text, { repo, from, to, main, version, toVersion = version === from ? to : version, fromDigest = null, toDigest = null }) {
  const pinned = fromDigest ? `@${escapeRegExp(fromDigest)}` : "";
  const reference = new RegExp(`(${escapeRegExp(repo)}):${escapeRegExp(from)}${pinned}(?=["'\\s]|$)`, "gm");
  let next = text.replace(reference, (_, name) => `${name}:${to}${fromDigest ? `@${toDigest}` : ""}`);
  if (main && toVersion !== version) {
    // `\r?` because a Windows checkout has CRLF endings, and `$` in multiline mode stops before `\n`.
    const versionLine = new RegExp(`^(\\s+version:[ \\t]*)(["']?)${escapeRegExp(version)}\\2([ \\t]*\\r?)$`, "m");
    next = next.replace(versionLine, (_, key, quote, tail) => `${key}${quote}${toVersion}${quote}${tail}`);
  }
  return next;
}

const shapeFields = [["platforms", "platforms"], ["user", "user"], ["ports", "exposed ports"], ["volumes", "volumes"], ["healthcheck", "healthcheck"]];

function showShapeValue(value) {
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
  return value ?? "none";
}

export function shapeChanges(before, after) {
  return shapeFields
    .filter(([key]) => showShapeValue(before[key]) !== showShapeValue(after[key]))
    .map(([key, label]) => `${label}: ${showShapeValue(before[key])} → ${showShapeValue(after[key])}`);
}

const refusedStatus = 429;
const longestWaitSeconds = 60;
const waits = 3;
// immich's machine-learning image had 239 pages of tags on 2026-12-23, its releases near the end.
const tagPageLimit = 1000;

/**
 * Send one request, waiting out a refusal: as long as the registry asks for, or 2, 4 and 8 seconds
 * when it does not say. GHCR limits bursts and answers again within a second. A registry that asks for
 * more than a minute (Docker Hub counts by the hour) gets its refusal passed on instead.
 */
async function waitOutRefusal(send, sleep) {
  for (let attempt = 1; ; attempt += 1) {
    const response = await send();
    if (response.status !== refusedStatus || attempt > waits) return response;
    const seconds = Number(response.headers?.get("retry-after")) || 2 ** attempt;
    if (seconds > longestWaitSeconds) return response;
    await sleep(seconds * 1000);
  }
}

function registryError(message, status) {
  return Object.assign(new Error(message), { status });
}

/** Anonymous registry reads for one repository: its tags, and the shape of one tag's image. */
export function registryClient(reference, { fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
  const { host, path: repository } = parseReference(reference);
  let token = null;
  async function get(url, headers = {}) {
    const send = () => waitOutRefusal(() => fetchImpl(url, { headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) } }), sleep);
    let response = await send();
    if (response.status === 401 && !token) {
      token = await bearer(host, repository, response.headers.get("www-authenticate"), fetchImpl);
      if (token) response = await send();
    }
    if (!response.ok) throw registryError(`${url} answered HTTP ${response.status}`, response.status);
    return response;
  }
  return {
    async digest(tag) {
      // `refused` names the host so that headTag passes a refusal on: it would wait a minute of its own.
      const { status, digest } = await waitOutRefusal(() => headTag(`${splitReference(reference)?.repo ?? reference}:${tag}`, { fetchImpl, refused: new Set([host]) }), sleep);
      if (!digest) throw registryError(`${host}/${repository}:${tag} gave no digest (HTTP ${status})`, status);
      return digest;
    },
    async tags() {
      const tags = [];
      let next = `https://${host}/v2/${repository}/tags/list?n=1000`;
      for (let page = 0; next; page += 1) {
        // Half a list would read as "no newer release".
        if (page === tagPageLimit) throw new Error(`${host}/${repository} has more than ${tagPageLimit} pages of tags`);
        const response = await get(next);
        tags.push(...((await response.json()).tags ?? []));
        const link = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
        next = link ? new URL(link, `https://${host}`).href : null;
      }
      return tags;
    },
    async shape(tag) {
      let manifest = await (await get(`https://${host}/v2/${repository}/manifests/${tag}`, { Accept: accept })).json();
      let platforms = [];
      if (Array.isArray(manifest.manifests)) {
        const images = manifest.manifests.filter((entry) => entry.platform && entry.platform.os !== "unknown");
        platforms = images.map(({ platform }) => [platform.os, platform.architecture, platform.variant].filter(Boolean).join("/")).sort();
        const chosen = images.find((entry) => entry.platform.architecture === "amd64") ?? images[0];
        manifest = await (await get(`https://${host}/v2/${repository}/manifests/${chosen.digest}`, { Accept: accept })).json();
      }
      const config = (await (await get(`https://${host}/v2/${repository}/blobs/${manifest.config.digest}`)).json()).config ?? {};
      return {
        platforms,
        user: config.User || "root",
        ports: Object.keys(config.ExposedPorts ?? {}).sort(),
        volumes: Object.keys(config.Volumes ?? {}).sort(),
        healthcheck: config.Healthcheck?.Test?.join(" ") ?? "none",
      };
    },
  };
}

/** Every owned image in the catalog with a newer release, and every lookup that failed. */
export async function findUpdates(manifests, owner, { clientFor = registryClient } = {}) {
  const updates = [];
  const failures = [];
  for (const manifest of manifests) {
    const images = [
      { reference: manifest.image.reference, main: true },
      ...(manifest.sidecars ?? []).map((sidecar) => ({ reference: sidecar.image, main: false, sidecar: sidecar.id })),
    ];
    for (const image of images) {
      if (!isOwnedImage(image.reference, owner)) continue;
      const { repo, tag: from, digest: fromDigest } = splitReference(image.reference);
      const client = clientFor(image.reference);
      let to;
      try {
        to = newestRelease(await client.tags(), from);
      } catch (error) {
        failures.push({ id: manifest.id, reference: image.reference, error: error.message });
        continue;
      }
      if (!to) continue;
      // A digest-pinned image stays pinned: the move carries the new tag's digest, or does not happen.
      let toDigest = null;
      if (fromDigest) {
        try {
          toDigest = await client.digest(to);
        } catch (error) {
          failures.push({ id: manifest.id, reference: image.reference, error: error.message });
          continue;
        }
      }
      let changes;
      try {
        changes = shapeChanges(await client.shape(from), await client.shape(to));
      } catch (error) {
        changes = [`could not compare image shapes: ${error.message}`];
      }
      if (isMajorMove(from, to)) changes.unshift("new major version");
      updates.push({ id: manifest.id, name: manifest.name, file: manifest.file, repo, from, to, ...(fromDigest ? { fromDigest, toDigest } : {}), main: image.main, sidecar: image.sidecar, version: manifest.image.version, changes });
    }
  }
  return { updates, failures };
}

/** Everyone else's images in the catalog, each once however many apps use it, and the ones whose tag holds no version. */
function upstreamImages(manifests, owner) {
  const images = new Map();
  const unfollowed = new Map();
  for (const manifest of manifests) {
    const references = [
      { reference: manifest.image.reference, main: true, version: manifest.image.version },
      ...(manifest.sidecars ?? []).map((sidecar) => ({ reference: sidecar.image, main: false, sidecar: sidecar.id })),
    ];
    for (const { reference, ...use } of references) {
      if (isOwnedImage(reference, owner)) continue;
      const parts = splitReference(reference);
      const found = parts && readVersionTag(parts.tag) ? images : unfollowed;
      if (!found.has(reference)) found.set(reference, { reference, repo: parts?.repo, from: parts?.tag, fromDigest: parts?.digest ?? null, uses: [] });
      found.get(reference).uses.push({ id: manifest.id, name: manifest.name, file: manifest.file, ...use });
    }
  }
  return { images: [...images.values()], unfollowed: [...unfollowed.values()] };
}

/**
 * Do `read` for every image: registries side by side, one request at a time to each. An image that
 * could not be read is a failure of its own. Once a registry has refused and gone on refusing, the
 * rest of its images are failures too and it is not asked again.
 */
async function readByRegistry(images, read) {
  const failures = [];
  const byHost = Map.groupBy(images, (image) => parseReference(image.reference).host);
  await Promise.all([...byHost].map(async ([host, own]) => {
    let refused = false;
    for (const image of own) {
      try {
        if (refused) throw new Error(`not asked, ${host} is refusing requests (HTTP ${refusedStatus})`);
        await read(image);
      } catch (error) {
        refused ||= error.status === refusedStatus;
        failures.push({ id: image.uses.map((use) => use.id).join(", "), reference: image.reference, error: error.message });
      }
    }
  }));
  return failures;
}

/**
 * Images of one app from one publisher on one tag are one release: immich's server and its
 * machine-learning service must match. Each names the ones it has to move with.
 */
function releaseMates(update, manifests) {
  const publisher = (repo) => repo.slice(0, Math.max(0, repo.lastIndexOf("/")));
  const manifest = manifests.find((candidate) => candidate.id === update.id);
  return [manifest.image.reference, ...(manifest.sidecars ?? []).map((sidecar) => sidecar.image)]
    .map(splitReference)
    .filter((other) => other && other.repo !== update.repo && other.tag === update.from && publisher(update.repo) && publisher(other.repo) === publisher(update.repo));
}

/** The one tag newer than `from` that `channel` names too, as a list: empty when that is no newer one. */
async function releasedTags(client, tags, from, channel) {
  const newer = tags.filter((tag) => Object.values(newerTags([tag], from) ?? {}).some(Boolean));
  if (!newer.length) return [];
  const released = await client.digest(channel);
  for (const tag of newer) if (await client.digest(tag) === released) return [tag];
  return [];
}

/**
 * Patch releases of the images other publishers own.
 *   `updates`     moves to write, in the form `applyUpdates` takes: one per app and image
 *   `held`        patch releases that need a person first, with the reason in `changes`
 *   `newer`       images with a newer minor or major version, which is only listed
 *   `unfollowed`  images whose tag holds no version to compare
 *   `failures`    images that could not be read; the others move without them
 */
export async function findUpstreamPatches(manifests, owner, { clientFor = registryClient } = {}) {
  const { images, unfollowed } = upstreamImages(manifests, owner);
  const newer = [];
  const candidates = [];
  const tagLists = new Map();
  // Every tag list first: they do not count against Docker Hub's hourly limit, and image reads do.
  const failures = await readByRegistry(images, async (image) => {
    if (!tagLists.has(image.repo)) tagLists.set(image.repo, await clientFor(image.reference).tags());
    const { host, path: repository } = parseReference(image.reference);
    const channel = releaseTag.get(`${host}/${repository}`);
    const tags = channel ? await releasedTags(clientFor(image.reference), tagLists.get(image.repo), image.from, channel) : tagLists.get(image.repo);
    const { patch, minor, major } = newerTags(tags, image.from, { secondIsPatch: patchIsSecondNumber.has(`${host}/${repository}`) });
    if (minor || major) newer.push({ ...image, minor, major });
    if (patch) candidates.push({ ...image, to: patch });
  });

  const found = [];
  failures.push(...await readByRegistry(candidates, async (image) => {
    const { repo, from, to, fromDigest, uses } = image;
    const client = clientFor(image.reference);
    const toDigest = fromDigest ? await client.digest(to) : null;
    // By digest, so what is compared is what runs today and what would be pinned.
    const changes = shapeChanges(await client.shape(fromDigest ?? from), await client.shape(toDigest ?? to));
    for (const use of uses) {
      const toVersion = use.main ? versionAfter(use.version, from, to) : undefined;
      found.push({
        ...use, repo, from, to, ...(fromDigest ? { fromDigest, toDigest } : {}), ...(use.main ? { toVersion } : {}),
        changes: toVersion === null ? [...changes, `version: ${use.version} does not follow the tag`] : changes,
      });
    }
  }));

  const ready = found.filter((update) => !update.changes.length);
  const updates = [];
  const held = found.filter((update) => update.changes.length);
  for (const update of ready) {
    const waitsFor = releaseMates(update, manifests).filter((mate) => !ready.some((other) => other.id === update.id && other.repo === mate.repo && other.to === update.to));
    if (waitsFor.length) held.push({ ...update, changes: [`has to move together with ${waitsFor.map((mate) => mate.repo).join(", ")}`] });
    else updates.push(update);
  }
  // Registries finish in any order; the branch and the text should not change with it.
  const byImage = (a, b) => `${a.repo} ${a.file ?? ""}`.localeCompare(`${b.repo} ${b.file ?? ""}`);
  return { updates: updates.sort(byImage), held: held.sort(byImage), newer: newer.sort(byImage), unfollowed, failures: failures.sort((a, b) => a.reference.localeCompare(b.reference)) };
}

/** Write the moves into the manifests, then load the catalog again to prove it still validates. */
export async function applyUpdates(updates, directory = defaultCatalogDirectory) {
  for (const file of new Set(updates.map((update) => update.file))) {
    const target = path.join(directory, file);
    const before = await readFile(target, "utf8");
    let text = before;
    for (const update of updates.filter((candidate) => candidate.file === file)) {
      const next = retag(text, update);
      if (next === text) throw new Error(`${file}: could not find ${update.repo}:${update.from} to move`);
      text = next;
    }
    await writeFile(target, text);
  }
  const { manifests, problems } = await loadCatalog({ directory });
  if (problems.length) throw new Error(`the catalog no longer validates: ${problems.map((problem) => `${problem.file}: ${problem.errors.join("; ")}`).join(" | ")}`);
  for (const update of updates) {
    const manifest = manifests.find((candidate) => candidate.file === update.file);
    const references = [manifest?.image.reference, ...(manifest?.sidecars ?? []).map((sidecar) => sidecar.image)];
    if (!references.includes(`${update.repo}:${update.to}${update.fromDigest ? `@${update.toDigest}` : ""}`)) throw new Error(`${update.file}: ${update.repo} did not move to ${update.to}`);
    const version = update.toVersion ?? (update.version === update.from ? update.to : update.version);
    if (update.main && manifest.image.version !== version) throw new Error(`${update.file}: image.version did not move to ${version}`);
  }
}

function label(update) {
  return update.sidecar ? `${update.name} (${update.sidecar})` : update.name;
}

export function pullRequestTitle(updates) {
  if (updates.length === 1) return `Update ${label(updates[0])} catalog image to ${updates[0].to}`;
  if (updates.length <= 3) return `Update catalog images: ${updates.map((update) => `${label(update)} ${update.to}`).join(", ")}`;
  return `Update ${updates.length} catalog images`;
}

export function pullRequestBody(updates, failures, owner) {
  const lines = [
    `Newer releases of images published by \`${owner}\`.`,
    "",
    "| App | Image | From | To | Needs a look |",
    "|---|---|---|---|---|",
    ...updates.map((update) => `| ${label(update)} | \`${update.repo}\` | ${update.from} | ${update.to} | ${update.changes.length ? update.changes.join("; ") : "—"} |`),
    "",
    "Each move compares the two images' platforms, user, exposed ports, volumes and healthcheck. Anything under *Needs a look* may need a matching change in the manifest.",
  ];
  if (failures.length) {
    lines.push("", "**Could not check:**", ...failures.map((failure) => `- ${failure.id}: \`${failure.reference}\`: ${failure.error}`));
  }
  lines.push(
    "",
    "Installed servers are offered this within about an hour of the merge, or with the next BoxPilot release when the manifest's settings change too (ADR-023).",
    "",
    "The Catalog updates workflow keeps this pull request current from `main` once a day. Merging or closing it is safe; the next run starts again from `main`."
  );
  return `${lines.join("\n")}\n`;
}

/** One row per image and move, with every app that uses it. */
function rowsByImage(entries) {
  return [...Map.groupBy(entries, (entry) => `${entry.repo} ${entry.from} ${entry.to} ${entry.changes.join("; ")}`).values()]
    .map((uses) => ({ ...uses[0], apps: uses.map(label).join(", ") }));
}

export function upstreamTitle(updates) {
  const rows = rowsByImage(updates);
  if (rows.length <= 3) return `Update to patch releases: ${rows.map((row) => `${row.repo.split("/").pop()} ${row.to}`).join(", ")}`;
  return `Update ${rows.length} catalog images to their newest patch releases`;
}

export function upstreamBody({ updates, held, newer, unfollowed, failures }) {
  const lines = ["Patch releases of images other publishers own: the newest tag inside the minor version the manifest pins (for PostgreSQL, the major one), in the same tag style."];
  if (updates.length) {
    lines.push(
      "",
      "| Image | From | To | Apps |",
      "|---|---|---|---|",
      ...rowsByImage(updates).map((row) => `| \`${row.repo}\` | ${row.from} | ${row.to} | ${row.apps} |`),
      "",
      "In every row the new image has the pinned one's platforms, user, exposed ports, volumes and healthcheck."
    );
  } else {
    lines.push("", "Nothing to move today.");
  }
  if (held.length) {
    lines.push("", "**Needs a look, not moved:**", ...rowsByImage(held).map((row) => `- \`${row.repo}\` ${row.from} → ${row.to} (${row.apps}): ${row.changes.join("; ")}`));
  }
  if (failures.length) {
    lines.push("", "**Could not check:**", ...failures.map((failure) => `- ${failure.id}: \`${failure.reference}\`: ${failure.error}`));
  }
  if (newer.length) {
    lines.push(
      "",
      `<details><summary>Newer minor and major versions, not moved (${newer.length} images)</summary>`,
      "",
      "| Image | Pinned | Newest minor | Newest major | Apps |",
      "|---|---|---|---|---|",
      ...newer.map((image) => `| \`${image.repo}\` | ${image.from} | ${image.minor ?? "none"} | ${image.major ?? "none"} | ${image.uses.map(label).join(", ")} |`),
      "",
      "</details>"
    );
  }
  if (unfollowed.length) {
    lines.push("", `Not followed, because the tag holds no version to compare: ${unfollowed.map((image) => `${image.uses.map(label).join(", ")} (\`${image.from ? `${image.repo}:${image.from}` : image.reference}\`)`).join(", ")}.`);
  }
  lines.push(
    "",
    "Installed servers are offered these within about an hour of the merge (ADR-023).",
    "",
    "The Catalog updates workflow keeps this pull request current from `main` once a day. Merging or closing it is safe; the next run starts again from `main`."
  );
  return `${lines.join("\n")}\n`;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const owner = argument("--owner") ?? process.env.GITHUB_REPOSITORY_OWNER;
  if (!owner) {
    console.error("Pass --owner <github-owner>: images under ghcr.io/<owner>/ are the ones followed.");
    process.exit(2);
  }
  const { manifests, problems } = await loadCatalog();
  if (problems.length) {
    for (const problem of problems) console.error(`INVALID ${problem.file}: ${problem.errors.join("; ")}`);
    process.exit(1);
  }
  const upstream = process.argv.includes("--upstream");
  const found = upstream ? await findUpstreamPatches(manifests, owner) : { ...await findUpdates(manifests, owner), held: [], newer: [], unfollowed: [] };
  const { updates, held, newer, failures } = found;
  for (const update of updates) console.log(`update  ${update.id.padEnd(14)} ${update.repo} ${update.from} → ${update.to}${update.changes.length ? ` (${update.changes.join("; ")})` : ""}`);
  for (const update of held) console.log(`LOOK    ${update.id.padEnd(14)} ${update.repo} ${update.from} → ${update.to} (${update.changes.join("; ")})`);
  for (const image of newer) console.log(`listed  ${image.uses[0].id.padEnd(14)} ${image.repo} ${image.from}, newer: ${[image.minor, image.major].filter(Boolean).join(", ")}`);
  for (const failure of failures) console.log(`FAILED  ${failure.id.padEnd(14)} ${failure.reference}: ${failure.error}`);
  if (!updates.length && !failures.length) console.log(upstream ? "No image has a patch release to move to." : "Every owned image is on its newest release.");
  if (process.argv.includes("--write") && updates.length) await applyUpdates(updates);
  const titleFile = argument("--title-file");
  const bodyFile = argument("--body-file");
  if (titleFile && updates.length) await writeFile(titleFile, `${upstream ? upstreamTitle(updates) : pullRequestTitle(updates)}\n`);
  // The upstream text is written with nothing to move as well: it still lists what waits for a person.
  if (bodyFile && upstream) await writeFile(bodyFile, upstreamBody(found));
  else if (bodyFile && updates.length) await writeFile(bodyFile, pullRequestBody(updates, failures, owner));
  // A lookup that could not run must not look like "nothing to update".
  process.exitCode = failures.length ? 1 : 0;
}
