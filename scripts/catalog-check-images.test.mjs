// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkImage, checkImages, checkLine, comparePlatforms, hasTag, pinnedDigest, platformDigests } from "./catalog-check-images.mjs";

const sha = (character) => `sha256:${character.repeat(64)}`;
const [pinned, other] = [sha("a"), sha("b")];
const [amd64, amd64Next] = [sha("c"), sha("d")];
const [arm64, arm64Next] = [sha("e"), sha("f")];
const [ppc64le, ppc64leNext] = [sha("0"), sha("1")];

/** A multi-arch index as a registry serves one, plus the attestation entries real ones carry. */
function index(entries) {
  return {
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      ...entries.map(([platform, digest]) => {
        const [os, architecture, variant] = platform.split("/");
        return { digest, mediaType: "application/vnd.oci.image.manifest.v1+json", platform: { os, architecture, ...(variant ? { variant } : {}) } };
      }),
      { digest: sha("2"), mediaType: "application/vnd.oci.image.manifest.v1+json", platform: { os: "unknown", architecture: "unknown" } },
    ],
  };
}

/**
 * A registry that wants a token first, then answers from `answers` (URL suffix → the
 * Docker-Content-Digest for a HEAD, `{ digest, body }` when a GET reads the manifest, or
 * `{ status }` for a refusal). Docker Hub's web API answers from the same list, with no token.
 */
function registry(answers) {
  const seen = [];
  const asked = [];
  const fetchImpl = async (url, options = {}) => {
    seen.push(url);
    asked.push(`${options.method ?? "GET"} ${url}`);
    const headers = (values) => ({ get: (name) => values[name.toLowerCase()] ?? null });
    if (url.includes("/token?")) return { status: 200, headers: headers({}), json: async () => ({ token: "t" }) };
    if (!options.headers?.Authorization && !url.startsWith("https://hub.docker.com/")) return { status: 401, headers: headers({ "www-authenticate": 'Bearer realm="https://auth.example/token",service="registry.example"' }) };
    const match = Object.entries(answers).find(([suffix]) => url.endsWith(suffix));
    if (!match) return { status: 404, headers: headers({}) };
    const answer = match[1] && typeof match[1] === "object" ? match[1] : { digest: match[1] };
    if (answer.status) return { status: answer.status, headers: headers({}), json: async () => null };
    return { status: 200, headers: headers(answer.digest ? { "docker-content-digest": answer.digest } : {}), json: async () => answer.body ?? null };
  };
  return { fetchImpl, seen, asked };
}

/** The per-platform images behind an index, each answering a HEAD for its digest. */
function images(...digests) {
  return Object.fromEntries(digests.map((digest) => [`/manifests/${digest}`, digest]));
}

/** A tag that has moved from `pinned` to `other`, with an index behind each digest. */
function drifted(before, after) {
  return registry({ ...images(...before.map(([, digest]) => digest)), "/manifests/1.0": other, [`/manifests/${pinned}`]: { body: index(before) }, [`/manifests/${other}`]: { body: index(after) } });
}

describe("reading a reference", () => {
  it("knows a pinned digest and whether there is a tag", () => {
    expect(pinnedDigest(`ghcr.io/o/app:1.0@${pinned}`)).toBe(pinned);
    expect(pinnedDigest("ghcr.io/o/app:1.0")).toBeNull();
    expect(hasTag(`ghcr.io/o/app@${pinned}`)).toBe(false);
    expect(hasTag("localhost:5000/app")).toBe(false);
    expect(hasTag(`localhost:5000/app:2@${pinned}`)).toBe(true);
  });
});

describe("reading an index's platforms", () => {
  it("drops attestation entries and treats arm64/v8 as linux/arm64", () => {
    const digests = platformDigests(index([["linux/amd64", amd64], ["linux/arm64/v8", arm64]]));
    expect([...digests.keys()]).toEqual(["linux/amd64", "linux/arm64"]);
    expect([...(digests.get("linux/arm64") ?? [])]).toEqual([arm64]);
  });

  it("has no platforms for a single manifest, which is not an index", () => {
    expect(platformDigests({ mediaType: "application/vnd.oci.image.manifest.v1+json", config: {}, layers: [] }).size).toBe(0);
  });

  it("separates the platforms BoxPilot runs from the rest", () => {
    const before = index([["linux/amd64", amd64], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64le]]);
    expect(comparePlatforms(before, index([["linux/amd64", amd64], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64leNext]]))).toEqual({ changed: [], rebuilt: ["linux/ppc64le"] });
    expect(comparePlatforms(before, index([["linux/amd64", amd64Next], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64le]]))).toEqual({ changed: ["linux/amd64"], rebuilt: [] });
    expect(comparePlatforms(index([["linux/amd64", amd64]]), index([["linux/amd64", amd64], ["linux/arm64/v8", arm64]]))).toEqual({ changed: [], rebuilt: ["linux/arm64 (new)"] });
  });
});

describe("checking a catalog image", () => {
  it("passes a tag that exists, and fails one that does not", async () => {
    const { fetchImpl } = registry({ "/manifests/1.0": other });
    expect(await checkImage("ghcr.io/o/app:1.0", { fetchImpl })).toMatchObject({ ok: true, moved: false, digest: other });
    expect(await checkImage("ghcr.io/o/app:0.9", { fetchImpl })).toMatchObject({ ok: false, status: 404 });
  });

  it("passes a pin the tag still names, with both images behind it", async () => {
    const { fetchImpl, seen, asked } = registry({ ...images(amd64, arm64), "/manifests/1.0": pinned, [`/manifests/${pinned}`]: { body: index([["linux/amd64", amd64], ["linux/arm64/v8", arm64]]) } });
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: true, moved: false, restacked: false, gone: [], unread: [] });
    expect(checkLine("app", result)).toBe(`ok      app            ghcr.io/o/app:1.0@${pinned} (200)`);
    for (const digest of [amd64, arm64]) expect(asked).toContain(`HEAD https://ghcr.io/v2/o/app/manifests/${digest}`);
    // One token serves every question about the repository.
    expect(seen.filter((url) => url.includes("/token?"))).toHaveLength(1);
  });

  it("reports a restack, and does not fail, when only an arch BoxPilot never runs was rebuilt", async () => {
    const { fetchImpl } = drifted(
      [["linux/amd64", amd64], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64le]],
      [["linux/amd64", amd64], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64leNext]],
    );
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: true, moved: false, restacked: true, digest: other, platforms: { changed: [], rebuilt: ["linux/ppc64le"] } });
    expect(checkLine("app", result)).toBe(`RESTACK app            ghcr.io/o/app:1.0@${pinned} (tag now points to ${other}; linux/ppc64le rebuilt, nothing BoxPilot runs changed)`);
  });

  it("fails when the amd64 image under the index moved, and says so", async () => {
    const { fetchImpl } = drifted(
      [["linux/amd64", amd64], ["linux/arm64/v8", arm64]],
      [["linux/amd64", amd64Next], ["linux/arm64/v8", arm64]],
    );
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: false, moved: true, restacked: false, platforms: { changed: ["linux/amd64"] } });
    expect(checkLine("app", result)).toBe(`MOVED   app            ghcr.io/o/app:1.0@${pinned} (tag now points to ${other}; linux/amd64 changed)`);
  });

  it("fails when the arm64 image under the index moved, whatever its variant is called", async () => {
    const { fetchImpl } = drifted(
      [["linux/amd64", amd64], ["linux/arm64/v8", arm64]],
      [["linux/amd64", amd64], ["linux/arm64", arm64Next]],
    );
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: false, moved: true, platforms: { changed: ["linux/arm64"] } });
    expect(checkLine("app", result)).toContain("linux/arm64 changed");
  });

  it("fails when a platform BoxPilot runs has gone from the index", async () => {
    const { fetchImpl } = drifted([["linux/amd64", amd64], ["linux/arm64/v8", arm64]], [["linux/amd64", amd64]]);
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: false, moved: true, platforms: { changed: ["linux/arm64 (gone)"] } });
    expect(checkLine("app", result)).toContain("linux/arm64 (gone) changed");
  });

  it("fails a single-platform image with no index, where there are no platforms to compare", async () => {
    const manifest = { mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: amd64 }, layers: [] };
    const { fetchImpl } = registry({ "/manifests/1.0": other, [`/manifests/${pinned}`]: { body: manifest }, [`/manifests/${other}`]: { body: manifest } });
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: false, moved: true, restacked: false });
    expect(checkLine("app", result)).toContain("names no linux/amd64 or linux/arm64 image to compare");
  });

  it("fails a pin the registry no longer serves, rather than calling it a restack", async () => {
    const { fetchImpl } = registry({ "/manifests/1.0": other, [`/manifests/${other}`]: { body: index([["linux/amd64", amd64]]) } });
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: false, moved: true, restacked: false });
    expect(checkLine("app", result)).toContain("no longer serves the pinned digest (404)");
  });

  it("fails a pinned tag the registry gives no digest for, rather than passing it unchecked", async () => {
    const { fetchImpl } = registry({ "/manifests/1.0": null });
    const result = await checkImage(`ghcr.io/o/app:1.0@${pinned}`, { fetchImpl });
    expect(result).toMatchObject({ ok: false, unverified: true });
    expect(checkLine("app", result)).toContain("NODIGST");
    // A plain tag has nothing to compare, so a missing digest is fine there.
    expect(await checkImage("ghcr.io/o/app:1.0", { fetchImpl })).toMatchObject({ ok: true });
  });

  it("asks for a bare digest itself, since it has no tag that could move", async () => {
    const { fetchImpl, seen } = registry({ ...images(amd64), [`/manifests/${pinned}`]: { digest: pinned, body: index([["linux/amd64", amd64]]) } });
    expect(await checkImage(`ghcr.io/o/app@${pinned}`, { fetchImpl })).toMatchObject({ ok: true, moved: false });
    expect(seen.some((url) => url.endsWith("/manifests/latest"))).toBe(false);
  });
});

describe("the images under a pinned index", () => {
  const both = [["linux/amd64", amd64], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64le]];
  /** A tag that still names its pin, over whichever of the index's images the registry has kept. */
  const pinnedOver = (kept, entries = both) => registry({ ...kept, "/manifests/1.0": pinned, [`/manifests/${pinned}`]: { body: index(entries) } });
  const reference = `codeberg.org/o/app:1.0@${pinned}`;
  const noWait = async () => {};

  it("fails when they are gone and the index is not, as with Forgejo 16.0.2 on Codeberg", async () => {
    const { fetchImpl } = pinnedOver({});
    const result = await checkImage(reference, { fetchImpl });
    expect(result).toMatchObject({ ok: false, status: 200, digest: pinned, moved: false, unread: [] });
    expect(result.gone).toEqual([`linux/amd64 ${amd64.slice(0, 19)}… (404)`, `linux/arm64 ${arm64.slice(0, 19)}… (404)`]);
    expect(checkLine("app", result)).toMatch(/^NOIMAGE app .*no longer has linux\/amd64 .*, linux\/arm64 .*installs fail/);
  });

  it("fails when only one of the two is gone", async () => {
    const { fetchImpl } = pinnedOver(images(amd64, ppc64le));
    const result = await checkImage(reference, { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.gone).toEqual([`linux/arm64 ${arm64.slice(0, 19)}… (404)`]);
  });

  it("stays quiet about a platform BoxPilot never runs, and about attestations", async () => {
    const { fetchImpl } = pinnedOver(images(amd64, arm64));
    expect(await checkImage(reference, { fetchImpl })).toMatchObject({ ok: true, gone: [], unread: [] });
  });

  it("stays quiet about an image built for amd64 alone", async () => {
    const { fetchImpl } = pinnedOver(images(amd64), [["linux/amd64", amd64]]);
    expect(await checkImage(reference, { fetchImpl })).toMatchObject({ ok: true });
  });

  it("stays quiet about a single-platform image, which has nothing under it", async () => {
    const { fetchImpl } = registry({ "/manifests/1.0": pinned, [`/manifests/${pinned}`]: { body: { config: { digest: amd64 }, layers: [] } } });
    expect(await checkImage(reference, { fetchImpl })).toMatchObject({ ok: true });
  });

  it("fails an index with nothing for amd64 or arm64", async () => {
    const { fetchImpl } = pinnedOver(images(ppc64le), [["linux/ppc64le", ppc64le]]);
    const result = await checkImage(reference, { fetchImpl });
    expect(result.ok).toBe(false);
    expect(checkLine("app", result)).toContain("no longer has any linux/amd64 or linux/arm64 image");
  });

  it("fails a restacked pin whose own images are gone", async () => {
    const after = [["linux/amd64", amd64], ["linux/arm64/v8", arm64], ["linux/ppc64le", ppc64leNext]];
    const { fetchImpl } = registry({ ...images(arm64), "/manifests/1.0": other, [`/manifests/${pinned}`]: { body: index(both) }, [`/manifests/${other}`]: { body: index(after) } });
    const result = await checkImage(reference, { fetchImpl });
    expect(result).toMatchObject({ ok: false, moved: false, restacked: true });
    expect(checkLine("app", result)).toMatch(/^NOIMAGE /);
  });

  it("does not call a refusal or an outage a deletion, and does not pass it", async () => {
    const limited = pinnedOver({ ...images(arm64), [`/manifests/${amd64}`]: { status: 429 } });
    const result = await checkImage(reference, { fetchImpl: limited.fetchImpl, wait: noWait });
    expect(result).toMatchObject({ ok: false, gone: [], unread: [`linux/amd64 ${amd64.slice(0, 19)}… (429)`] });
    expect(checkLine("app", result)).toMatch(/^UNREAD {2}app .*could not confirm linux\/amd64/);

    const down = pinnedOver(images(arm64));
    const fetchImpl = async (url, options) => { if (url.endsWith(amd64)) throw new Error("fetch failed"); return down.fetchImpl(url, options); };
    expect(await checkImage(reference, { fetchImpl })).toMatchObject({ ok: false, gone: [], unread: ["the images under the pin (fetch failed)"] });

    const garbled = registry({ "/manifests/1.0": pinned, [`/manifests/${pinned}`]: { body: { errors: [] } } });
    expect(await checkImage(reference, { fetchImpl: garbled.fetchImpl })).toMatchObject({ ok: false, gone: [], unread: ["the list of platforms under the pin (not a manifest)"] });
  });

  it("waits out a short limit once for each host, for as long as the host says", async () => {
    const { fetchImpl } = pinnedOver(images(amd64, arm64));
    const waits = [];
    const wait = async (milliseconds) => { waits.push(milliseconds); };
    const limitedOnce = (retryAfter) => {
      let refusals = 0;
      return async (url, options) => (url.endsWith(amd64) && !refusals++ ? { status: 429, headers: { get: () => retryAfter } } : fetchImpl(url, options));
    };
    expect(await checkImage(reference, { fetchImpl: limitedOnce("7"), wait })).toMatchObject({ ok: true, unread: [] });
    // Some hosts put a date or an epoch there; a minute is the longest any of the short limits lasts.
    expect(await checkImage(reference, { fetchImpl: limitedOnce("1798068395"), wait })).toMatchObject({ ok: true });
    expect(await checkImage(reference, { fetchImpl: limitedOnce(null), wait })).toMatchObject({ ok: true });
    expect(waits).toEqual([7_000, 61_000, 61_000]);

    const refused = new Set();
    const closed = pinnedOver({ ...images(arm64), [`/manifests/${amd64}`]: { status: 429 } });
    for (let run = 0; run < 3; run += 1) expect((await checkImage(reference, { fetchImpl: closed.fetchImpl, wait, refused })).ok).toBe(false);
    expect(waits).toHaveLength(4);
  });

  describe("on Docker Hub, which counts a manifest GET and not a HEAD", () => {
    const hubReference = `redis:1.0@${pinned}`;
    const hubTag = (digest, entries) => ({ digest: null, body: { digest, images: entries.map(([platform, image]) => { const [os, architecture, variant = null] = platform.split("/"); return { os, architecture, variant, digest: image, status: "active" }; }) } });
    const countedReads = (asked) => asked.filter((line) => line.startsWith("GET https://registry-1.docker.io/"));

    it("finds a deleted image without one counted read", async () => {
      const { fetchImpl, asked } = registry({ ...images(arm64), "/manifests/1.0": pinned, "/repositories/redis/tags/1.0": hubTag(pinned, both) });
      const result = await checkImage(hubReference, { fetchImpl });
      expect(result.ok).toBe(false);
      expect(result.gone).toEqual([`linux/amd64 ${amd64.slice(0, 19)}… (404)`]);
      expect(asked).toContain("GET https://hub.docker.com/v2/namespaces/library/repositories/redis/tags/1.0");
      expect(countedReads(asked)).toEqual([]);
    });

    it("reads the index itself when the web API names another digest for the tag", async () => {
      const { fetchImpl, asked } = registry({ ...images(amd64Next, arm64Next), "/manifests/1.0": pinned, [`/manifests/${pinned}`]: { body: index(both) }, "/repositories/redis/tags/1.0": hubTag(other, [["linux/amd64", amd64Next]]) });
      const result = await checkImage(hubReference, { fetchImpl });
      expect(result.gone).toHaveLength(2);
      expect(countedReads(asked)).toEqual([`GET https://registry-1.docker.io/v2/library/redis/manifests/${pinned}`]);
    });

    it("says so when the web API keeps refusing, rather than spending the hour's reads", async () => {
      const { fetchImpl, asked } = registry({ ...images(amd64, arm64), "/manifests/1.0": pinned, [`/manifests/${pinned}`]: { body: index(both) }, "/repositories/redis/tags/1.0": { status: 429 } });
      expect(await checkImage(hubReference, { fetchImpl, wait: noWait })).toMatchObject({ ok: false, gone: [], unread: ["the list of platforms under the pin (429)"] });
      expect(countedReads(asked)).toEqual([]);
    });
  });
});

describe("checking a list of images", () => {
  it("asks once for each image, with one record of the hosts that refuse, and reports one it could not reach", async () => {
    const asked = [];
    const check = async (reference, { refused }) => {
      asked.push({ reference, refused });
      if (reference === "ghcr.io/o/away:1") throw new Error("fetch failed");
      return { reference, ok: true, status: 200 };
    };
    const results = await checkImages(["ghcr.io/o/app:1", "redis:8", "ghcr.io/o/away:1", "redis:8"], /** @type {any} */ (check));
    expect(asked.map(({ reference }) => reference)).toEqual(["ghcr.io/o/app:1", "redis:8", "ghcr.io/o/away:1"]);
    expect(new Set(asked.map(({ refused }) => refused)).size).toBe(1);
    expect(results.get("redis:8")).toMatchObject({ ok: true });
    expect(results.get("ghcr.io/o/away:1")).toMatchObject({ ok: false, unread: ["the tag (fetch failed)"] });
  });
});
