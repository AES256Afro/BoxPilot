import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCatalog } from "../server/catalog/index.mjs";
import {
  applyUpdates, findUpdates, findUpstreamPatches, isOwnedImage, newerTags, newestRelease, pullRequestBody, pullRequestTitle, registryClient, retag, shapeChanges,
  upstreamBody, upstreamTitle, versionAfter,
} from "./catalog-update-images.mjs";

const manifest = ({ id = "game", reference = "ghcr.io/owner/game:1.2.3", version = "1.2.3", sidecar } = {}) => [
  "schemaVersion: 2",
  `id: ${id}`,
  "name: Game",
  "category: Games",
  'description: "A test app."',
  "image:",
  "  # pinned by the owner's release workflow",
  `  reference: ${reference}`,
  `  version: "${version}"`,
  "ports:",
  "  - id: web",
  "    label: Game",
  "    container: 8080",
  "    host: 8139",
  "    exposure: lan",
  ...(sidecar ? ["sidecars:", "  - id: worker", `    image: ${sidecar}`] : []),
  "",
].join("\n");

const shape = (overrides = {}) => ({ platforms: ["linux/amd64", "linux/arm64"], user: "101", ports: ["8080/tcp"], volumes: [], healthcheck: "CMD-SHELL wget -qO- http://127.0.0.1:8080/healthz", ...overrides });

describe("choosing the newest release", () => {
  it("compares numerically and ignores anything that is not a plain release", () => {
    const tags = ["latest", "sha-abc123", "1.2.3", "1.2.10", "1.10.0-rc.1", "1.9.9", "v2.0.0", "main"];
    expect(newestRelease(tags, "1.2.3")).toBe("1.9.9");
    expect(newestRelease(["0.9.0", "0.10.0"], "0.9.0")).toBe("0.10.0");
  });

  it("keeps the v prefix the manifest already uses", () => {
    expect(newestRelease(["1.5.0", "v1.4.0"], "v1.3.0")).toBe("v1.4.0");
    expect(newestRelease(["v1.5.0"], "1.3.0")).toBeNull();
  });

  it("does nothing when the pin is current or is not a release tag", () => {
    expect(newestRelease(["1.2.3", "1.2.2"], "1.2.3")).toBeNull();
    expect(newestRelease(["1.2.3"], "latest")).toBeNull();
    expect(newestRelease(["2026.9.1"], "RELEASE.2026-08-04T00-00-00Z")).toBeNull();
  });
});

describe("which images are followed", () => {
  it("follows only the owner's own GHCR images, pinned by tag (with or without a digest)", () => {
    expect(isOwnedImage("ghcr.io/owner/game:1.0.0", "Owner")).toBe(true);
    expect(isOwnedImage("ghcr.io/owner/game:1.0.0@sha256:" + "a".repeat(64), "owner")).toBe(true);
    expect(isOwnedImage("ghcr.io/someone-else/game:1.0.0", "owner")).toBe(false);
    expect(isOwnedImage("ghcr.io/owner/game@sha256:" + "a".repeat(64), "owner")).toBe(false);
    expect(isOwnedImage("owner/game:1.0.0", "owner")).toBe(false);
    expect(isOwnedImage("ghcr.io/owner/game:1.0.0", "")).toBe(false);
  });
});

describe("rewriting a manifest", () => {
  it("moves the reference and its version line and leaves comments and layout alone", () => {
    const text = manifest();
    const next = retag(text, { repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: true, version: "1.2.3" });
    expect(next).toBe(text.replace("game:1.2.3", "game:1.3.0").replace('version: "1.2.3"', 'version: "1.3.0"'));
    expect(next).toContain("# pinned by the owner's release workflow");
  });

  it("works on a Windows checkout with CRLF line endings", () => {
    const text = manifest().replace(/\n/g, "\r\n");
    const next = retag(text, { repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: true, version: "1.2.3" });
    expect(next).toContain('version: "1.3.0"\r\n');
    expect(next).toContain("game:1.3.0\r\n");
  });

  it("does not touch a longer tag that starts with the same digits", () => {
    const text = manifest({ reference: "ghcr.io/owner/game:1.2.30", version: "1.2.30" });
    expect(retag(text, { repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: true, version: "1.2.3" })).toBe(text);
  });

  it("moves a digest pin to the new tag's digest", () => {
    const [oldDigest, newDigest] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
    const text = manifest({ reference: `ghcr.io/owner/game:1.2.3@${oldDigest}` });
    const next = retag(text, { repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: true, version: "1.2.3", fromDigest: oldDigest, toDigest: newDigest });
    expect(next).toContain(`reference: ghcr.io/owner/game:1.3.0@${newDigest}\n`);
    expect(next).toContain('version: "1.3.0"');
    // A plain-tag move never touches a pinned reference, and a pinned move needs its own digest.
    expect(retag(text, { repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: false })).toBe(text);
  });

  it("moves a sidecar's image without touching the main image's version", () => {
    const text = manifest({ reference: "docker.io/library/nginx:1.29.0", version: "1.29.0", sidecar: "ghcr.io/owner/worker:0.4.0" });
    const next = retag(text, { repo: "ghcr.io/owner/worker", from: "0.4.0", to: "0.5.0", main: false, version: "1.29.0" });
    expect(next).toContain("image: ghcr.io/owner/worker:0.5.0");
    expect(next).toContain('version: "1.29.0"');
  });
});

describe("comparing image shapes", () => {
  it("says nothing when the images match and names each difference when they do not", () => {
    expect(shapeChanges(shape(), shape())).toEqual([]);
    expect(shapeChanges(shape(), shape({ ports: ["8080/tcp", "9090/tcp"], user: "root" }))).toEqual([
      "user: 101 → root",
      "exposed ports: 8080/tcp → 8080/tcp, 9090/tcp",
    ]);
  });
});

describe("finding updates", () => {
  const fakeClients = (registry) => (reference) => {
    const repo = reference.slice(0, reference.lastIndexOf(":"));
    const entry = registry[repo];
    return {
      async tags() {
        if (entry.error) throw new Error(entry.error);
        return entry.tags;
      },
      async shape(tag) {
        return entry.shapes?.[tag] ?? shape();
      },
    };
  };

  it("finds owned main and sidecar images, flags a major move, and records lookups that failed", async () => {
    const manifests = [
      { id: "game", name: "Game", file: "game.yaml", image: { reference: "ghcr.io/owner/game:1.2.3", version: "1.2.3" } },
      { id: "stack", name: "Stack", file: "stack.yaml", image: { reference: "docker.io/library/nginx:1.29.0", version: "1.29.0" }, sidecars: [{ id: "worker", image: "ghcr.io/owner/worker:0.4.0" }] },
      { id: "notes", name: "Notes", file: "notes.yaml", image: { reference: "ghcr.io/owner/notes:1.0.0", version: "1.0.0" } },
      { id: "third", name: "Third", file: "third.yaml", image: { reference: "ghcr.io/upstream/tool:1.0.0", version: "1.0.0" } },
    ];
    const registry = {
      "ghcr.io/owner/game": { tags: ["1.2.3", "2.0.0", "latest"], shapes: { "2.0.0": shape({ volumes: ["/data"] }) } },
      "ghcr.io/owner/worker": { tags: ["0.4.0", "0.5.0"] },
      "ghcr.io/owner/notes": { error: "https://ghcr.io/v2/owner/notes/tags/list answered HTTP 503" },
    };
    const { updates, failures } = await findUpdates(manifests, "owner", { clientFor: fakeClients(registry) });
    expect(updates).toEqual([
      expect.objectContaining({ id: "game", from: "1.2.3", to: "2.0.0", main: true, changes: ["new major version", "volumes: none → /data"] }),
      expect.objectContaining({ id: "stack", repo: "ghcr.io/owner/worker", from: "0.4.0", to: "0.5.0", main: false, sidecar: "worker", changes: [] }),
    ]);
    expect(failures).toEqual([{ id: "notes", reference: "ghcr.io/owner/notes:1.0.0", error: "https://ghcr.io/v2/owner/notes/tags/list answered HTTP 503" }]);
  });

  it("keeps a digest-pinned image pinned, and does not move it without the new digest", async () => {
    const pinned = `sha256:${"a".repeat(64)}`;
    const manifests = [
      { id: "game", name: "Game", file: "game.yaml", image: { reference: `ghcr.io/owner/game:1.2.3@${pinned}`, version: "1.2.3" } },
      { id: "notes", name: "Notes", file: "notes.yaml", image: { reference: `ghcr.io/owner/notes:1.0.0@${pinned}`, version: "1.0.0" } },
    ];
    const clientFor = (reference) => ({
      tags: async () => (reference.includes("game") ? ["1.2.3", "1.2.4"] : ["1.0.0", "1.0.1"]),
      shape: async () => shape(),
      digest: async (tag) => { if (reference.includes("notes")) throw new Error("gave no digest"); return `sha256:${tag === "1.2.4" ? "b".repeat(64) : "0".repeat(64)}`; },
    });
    const { updates, failures } = await findUpdates(manifests, "owner", { clientFor });
    expect(updates).toEqual([expect.objectContaining({ id: "game", from: "1.2.3", to: "1.2.4", fromDigest: pinned, toDigest: `sha256:${"b".repeat(64)}` })]);
    expect(failures).toEqual([{ id: "notes", reference: `ghcr.io/owner/notes:1.0.0@${pinned}`, error: "gave no digest" }]);
  });

  it("still offers the move when the pinned image can no longer be inspected", async () => {
    const manifests = [{ id: "game", name: "Game", file: "game.yaml", image: { reference: "ghcr.io/owner/game:1.2.3", version: "1.2.3" } }];
    const clientFor = () => ({
      tags: async () => ["1.2.3", "1.2.4"],
      shape: async (tag) => { if (tag === "1.2.3") throw new Error("HTTP 404"); return shape(); },
    });
    const { updates } = await findUpdates(manifests, "owner", { clientFor });
    expect(updates[0]).toMatchObject({ to: "1.2.4", changes: ["could not compare image shapes: HTTP 404"] });
  });
});

describe("writing updates into the catalog", () => {
  let directory;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-catalog-update-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("writes every move and leaves a catalog that still validates with the new pins", async () => {
    await writeFile(path.join(directory, "game.yaml"), manifest());
    await writeFile(path.join(directory, "stack.yaml"), manifest({ id: "stack", reference: "docker.io/library/nginx:1.29.0", version: "1.29.0", sidecar: "ghcr.io/owner/worker:0.4.0" }));
    await applyUpdates([
      { file: "game.yaml", repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: true, version: "1.2.3" },
      { file: "stack.yaml", repo: "ghcr.io/owner/worker", from: "0.4.0", to: "0.5.0", main: false, version: "1.29.0" },
    ], directory);
    const { manifests, problems } = await loadCatalog({ directory });
    expect(problems).toEqual([]);
    expect(manifests.find((entry) => entry.id === "game").image).toMatchObject({ reference: "ghcr.io/owner/game:1.3.0", version: "1.3.0" });
    expect(manifests.find((entry) => entry.id === "stack").sidecars[0].image).toBe("ghcr.io/owner/worker:0.5.0");
    expect(manifests.find((entry) => entry.id === "stack").image.version).toBe("1.29.0");
  });

  it("writes a digest move and checks the catalog now names the new digest", async () => {
    const [oldDigest, newDigest] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
    await writeFile(path.join(directory, "game.yaml"), manifest({ reference: `ghcr.io/owner/game:1.2.3@${oldDigest}` }));
    await applyUpdates([{ file: "game.yaml", repo: "ghcr.io/owner/game", from: "1.2.3", to: "1.3.0", main: true, version: "1.2.3", fromDigest: oldDigest, toDigest: newDigest }], directory);
    const { manifests } = await loadCatalog({ directory });
    expect(manifests[0].image).toMatchObject({ reference: `ghcr.io/owner/game:1.3.0@${newDigest}`, version: "1.3.0", digestPinned: true });
  });

  it("refuses when the pin it was asked to move is not in the file", async () => {
    await writeFile(path.join(directory, "game.yaml"), manifest());
    await expect(applyUpdates([{ file: "game.yaml", repo: "ghcr.io/owner/game", from: "1.2.2", to: "1.3.0", main: true, version: "1.2.2" }], directory))
      .rejects.toThrow("could not find ghcr.io/owner/game:1.2.2");
    expect(await readFile(path.join(directory, "game.yaml"), "utf8")).toBe(manifest());
  });
});

describe("the pull request", () => {
  const update = (name, to, extra = {}) => ({ name, to, from: "1.0.0", repo: `ghcr.io/owner/${name.toLowerCase()}`, changes: [], ...extra });

  it("names up to three moves in the title and counts beyond that", () => {
    expect(pullRequestTitle([update("Game", "1.3.0")])).toBe("Update Game catalog image to 1.3.0");
    expect(pullRequestTitle([update("Game", "1.3.0"), update("Stack", "0.5.0", { sidecar: "worker" })])).toBe("Update catalog images: Game 1.3.0, Stack (worker) 0.5.0");
    expect(pullRequestTitle(["A", "B", "C", "D"].map((name) => update(name, "2.0.0")))).toBe("Update 4 catalog images");
  });

  it("lists what needs a look and what could not be checked", () => {
    const body = pullRequestBody([update("Game", "2.0.0", { changes: ["new major version"] })], [{ id: "notes", reference: "ghcr.io/owner/notes:1.0.0", error: "HTTP 503" }], "owner");
    expect(body).toContain("| Game | `ghcr.io/owner/game` | 1.0.0 | 2.0.0 | new major version |");
    expect(body).toContain("- notes: `ghcr.io/owner/notes:1.0.0`: HTTP 503");
    expect(body).toContain("next BoxPilot release");
  });
});

describe("the newest tag in the pinned tag's style", () => {
  const patch = (tags, current) => newerTags(tags, current).patch;

  it("steps to a patch release and names newer minor and major versions apart from it", () => {
    const tags = ["latest", "11.8", "11.8.9", "11.8.10", "11.9.1", "11.10.0", "12.0.2", "13.1.2", "13.2.0-rc1", "11.8.7"];
    expect(newerTags(tags, "11.8.8")).toEqual({ patch: "11.8.10", minor: "11.10.0", major: "13.1.2" });
    expect(newerTags(["11.8.8", "11.8.7"], "11.8.8")).toEqual({ patch: null, minor: null, major: null });
  });

  it("keeps the prefix, the suffix and how many numbers there are", () => {
    expect(patch(["8.1.10", "8.1.11-alpine", "8.1.12-alpine3.22", "8.1.13-bookworm", "v8.1.14-alpine"], "8.1.9-alpine")).toBe("8.1.11-alpine");
    expect(patch(["v0.8.4", "v0.8.6-omnibus", "0.8.9-omnibus", "v0.8.7-web"], "v0.8.3-omnibus")).toBe("v0.8.6-omnibus");
    expect(patch(["0.2.41-cuda13", "0.2.50-cuda14"], "0.2.12-cuda13")).toBe("0.2.41-cuda13");
    expect(patch(["1.15.9", "version-v1.15.3", "version-1.15.4", "arm64v8-version-v1.15.5"], "version-v1.15.0")).toBe("version-v1.15.3");
    expect(patch(["vanilla-1.4.5.8", "tshock-1.4.5.9", "vanilla-1.4.5"], "vanilla-1.4.5.7")).toBe("vanilla-1.4.5.8");
    expect(patch(["1-3-3", "1-3-3-24926468", "1.3.4"], "1-3-2")).toBe("1-3-3");
    expect(patch(["26.05.10", "26.05.9"], "26.05.3")).toBe("26.05.10");
  });

  it("follows build counters, a bundled library's version and a commit, which change with every build", () => {
    expect(patch(["4.0.20.3014-ls325", "4.0.20.3014-ls329", "4.0.20", "arm64v8-4.0.20.3014-ls330"], "4.0.19.2979-ls322")).toBe("4.0.20.3014-ls329");
    expect(patch(["version-4.1.4-r2", "version-4.1.5-r0"], "version-4.1.3-r0")).toBe("version-4.1.5-r0");
    expect(patch(["5.2.4_v2.0.15-ls480", "5.2.4_v2.0.15-ls481", "5.2.4-libtorrentv1"], "5.2.3_v2.0.14-ls472")).toBe("5.2.4_v2.0.15-ls481");
    expect(patch(["1.43.6.11212-fa660d0cd", "1.43.6.11212-fa660d0cd-amd64"], "1.43.3.10896-cb3ebc72d")).toBe("1.43.6.11212-fa660d0cd");
  });

  it("does not count a rebuild of the pinned version as a patch release", () => {
    expect(patch(["1.6.0-ls361", "1.6.0-ls372"], "1.6.0-ls360")).toBeNull();
  });

  it("passes over a version whose builds only their commits tell apart, and is not confused by a tag listed twice", () => {
    expect(patch(["2026.11.30-65d37f292", "2026.11.30-83df62b08", "2026.11.29-d8ac114e2"], "2026.11.6-ac11e14c5")).toBe("2026.11.29-d8ac114e2");
    expect(patch(["1.0.1", "1.0.1"], "1.0.0")).toBe("1.0.1");
  });

  it("has no patch step where the tag has two numbers: the second is the minor version", () => {
    expect(newerTags(["16.16-alpine", "19.0-alpine", "16.15.1-alpine"], "16.15-alpine")).toEqual({ patch: null, minor: "16.16-alpine", major: "19.0-alpine" });
  });

  it("steps to the second number where that is the patch, and never past the first", () => {
    expect(newerTags(["16.16-alpine", "16.17-bookworm", "16.17rc1-alpine", "17.1-alpine", "19.0-alpine"], "16.15-alpine", { secondIsPatch: true })).toEqual({ patch: "16.16-alpine", minor: null, major: "19.0-alpine" });
  });

  it("does not take a date for a later version, and still follows versions that are dates", () => {
    expect(newerTags(["20261223.0.184337", "0.24.0"], "0.23.1")).toEqual({ patch: null, minor: "0.24.0", major: null });
    expect(newerTags(["2026.8.3", "2026.12.3", "2027.1.0"], "2026.8.2")).toEqual({ patch: "2026.8.3", minor: "2026.12.3", major: "2027.1.0" });
  });

  it("says so when the pinned tag holds no version", () => {
    for (const tag of ["124", "260728", "RELEASE.2026-08-04T00-00-00Z", "14-vectorchord0.4.3-pgvectors0.2.0", "latest"]) expect(newerTags(["1.2.3"], tag)).toBeNull();
  });
});

describe("a manifest's version line after a move", () => {
  it("follows the tag however much of it the line spells", () => {
    expect(versionAfter("v3.1.0", "v3.1.0", "v3.1.4")).toBe("v3.1.4");
    expect(versionAfter("10.7.3", "v10.7.3", "v10.7.5")).toBe("10.7.5");
    expect(versionAfter("v1.6.0", "v1.6.0-ls360", "v1.6.3-ls378")).toBe("v1.6.3");
    expect(versionAfter("4.0.19", "4.0.19.2979-ls322", "4.0.20.3014-ls329")).toBe("4.0.20");
    expect(versionAfter("3.1.0.4875", "3.1.0.4875-ls39", "3.1.6.5079-ls54")).toBe("3.1.6.5079");
    expect(versionAfter("26.05.3", "v26.05.3-ls280", "v26.05.5-ls284")).toBe("26.05.5");
    expect(versionAfter("1.3.2", "1-3-2", "1-3-3")).toBe("1.3.3");
  });

  it("is left to a person when it does not come from the tag", () => {
    expect(versionAfter("2026 edition", "1.2.3", "1.2.4")).toBeNull();
    expect(versionAfter("1.2.2", "1.2.3", "1.2.4")).toBeNull();
  });
});

describe("following the images other publishers own", () => {
  const digestOf = (letter) => `sha256:${letter.repeat(64)}`;
  const app = (id, reference, sidecars = []) => ({
    id, name: id.toUpperCase(), file: `${id}.yaml`, image: { reference, version: reference.match(/:v?([^@]+)/)[1] }, sidecars: sidecars.map(([sidecar, image]) => ({ id: sidecar, image })),
  });
  /** Registries as `repo → { tags, digests, shapes, error }`; every read is written to `reads`. */
  const registries = (known, reads = []) => (reference) => {
    const repo = reference.replace(/(:[^/:@]+)?(@.*)?$/, "");
    const entry = known[repo];
    const read = (what) => {
      reads.push(`${repo} ${what}`);
      if (entry.error) throw entry.error;
    };
    return {
      tags: async () => { read("tags"); return entry.tags; },
      digest: async (tag) => { read(`digest ${tag}`); return entry.digests?.[tag] ?? digestOf("b"); },
      shape: async (target) => { read(`shape ${target}`); return entry.shapes?.[target] ?? shape(); },
    };
  };
  const refusal = () => Object.assign(new Error("https://registry-1.docker.io/v2/x answered HTTP 429"), { status: 429 });

  it("moves a patch release with its digest and version, and leaves the owner's images to the other run", async () => {
    const manifests = [app("notes", `ghcr.io/upstream/notes:v1.2.3@${digestOf("a")}`), app("game", "ghcr.io/owner/game:1.0.0")];
    const reads = [];
    const found = await findUpstreamPatches(manifests, "owner", { clientFor: registries({ "ghcr.io/upstream/notes": { tags: ["v1.2.3", "v1.2.4"] } }, reads) });
    expect(found).toMatchObject({ held: [], newer: [], unfollowed: [], failures: [] });
    expect(found.updates).toEqual([expect.objectContaining({
      id: "notes", file: "notes.yaml", repo: "ghcr.io/upstream/notes", from: "v1.2.3", to: "v1.2.4", fromDigest: digestOf("a"), toDigest: digestOf("b"), main: true, version: "1.2.3", toVersion: "1.2.4",
    })]);
    // What runs today is compared with what would be pinned, not with what either tag names by now.
    expect(reads).toEqual(["ghcr.io/upstream/notes tags", "ghcr.io/upstream/notes digest v1.2.4", `ghcr.io/upstream/notes shape ${digestOf("a")}`, `ghcr.io/upstream/notes shape ${digestOf("b")}`]);
  });

  it("only lists a minor or major release, and reads nothing but the tags for it", async () => {
    const reads = [];
    const found = await findUpstreamPatches([app("notes", "upstream/notes:1.2.3")], "owner", { clientFor: registries({ "upstream/notes": { tags: ["1.3.0", "1.4.1", "2.0.0"] } }, reads) });
    expect(found.updates).toEqual([]);
    expect(found.held).toEqual([]);
    expect(found.newer).toEqual([expect.objectContaining({ repo: "upstream/notes", from: "1.2.3", minor: "1.4.1", major: "2.0.0" })]);
    expect(reads).toEqual(["upstream/notes tags"]);
  });

  it("follows Suwayomi only to the version its publisher calls stable, past newer preview builds", async () => {
    const repo = "ghcr.io/suwayomi/tachidesk";
    const manifests = [app("manga", `${repo}:v2.4.2373@${digestOf("a")}`)];
    const tags = ["stable", "preview", "v2.3.2243", "v2.4.2373", "v2.4.2380", "v2.4.2539"];
    const known = (stable) => ({ [repo]: { tags, digests: { stable, "v2.4.2380": digestOf("c"), "v2.4.2539": digestOf("d") } } });
    const moved = await findUpstreamPatches(manifests, "owner", { clientFor: registries(known(digestOf("c"))) });
    expect(moved.updates).toEqual([expect.objectContaining({ from: "v2.4.2373", to: "v2.4.2380", toDigest: digestOf("c") })]);
    const current = await findUpstreamPatches(manifests, "owner", { clientFor: registries(known(digestOf("a"))) });
    expect(current).toMatchObject({ updates: [], held: [], newer: [], failures: [] });
  });

  it("moves PostgreSQL to a bug-fix release, however the image is spelled, and no other image with two numbers", async () => {
    const tags = ["16.16-alpine", "17.4-alpine"];
    const manifests = [
      app("postgres", `postgres:16.15-alpine@${digestOf("a")}`),
      app("wiki", "upstream/wiki:1.0.0", [["db", `docker.io/library/postgres:16.15-alpine@${digestOf("a")}`]]),
      app("fork", "upstream/postgres:16.15-alpine"),
    ];
    manifests[0].image.version = "16.15";
    const known = { postgres: { tags }, "docker.io/library/postgres": { tags }, "upstream/postgres": { tags }, "upstream/wiki": { tags: [] } };
    const found = await findUpstreamPatches(manifests, "owner", { clientFor: registries(known) });
    expect(found.updates.map(({ id, to, toVersion }) => ({ id, to, toVersion }))).toEqual([
      { id: "wiki", to: "16.16-alpine", toVersion: undefined },
      { id: "postgres", to: "16.16-alpine", toVersion: "16.16" },
    ]);
    expect(found.newer.map(({ repo, minor, major }) => ({ repo, minor, major }))).toEqual([
      { repo: "docker.io/library/postgres", minor: null, major: "17.4-alpine" },
      { repo: "postgres", minor: null, major: "17.4-alpine" },
      { repo: "upstream/postgres", minor: "16.16-alpine", major: "17.4-alpine" },
    ]);
  });

  it("holds a patch release whose image changed shape", async () => {
    const known = {
      "upstream/notes": { tags: ["1.2.4"], shapes: { "1.2.4": shape({ user: "1000", volumes: ["/data"] }) } },
      "upstream/wiki": { tags: ["2.0.1"] },
    };
    const found = await findUpstreamPatches([app("notes", "upstream/notes:1.2.3"), app("wiki", "upstream/wiki:2.0.0")], "owner", { clientFor: registries(known) });
    expect(found.held).toEqual([expect.objectContaining({ id: "notes", from: "1.2.3", to: "1.2.4", changes: ["user: 101 → 1000", "volumes: none → /data"] })]);
    expect(found.updates.map((update) => update.id)).toEqual(["wiki"]);
  });

  it("holds a move whose version line it cannot write", async () => {
    const manifest = app("notes", "upstream/notes:1.2.3");
    manifest.image.version = "spring";
    const found = await findUpstreamPatches([manifest], "owner", { clientFor: registries({ "upstream/notes": { tags: ["1.2.4"] } }) });
    expect(found.updates).toEqual([]);
    expect(found.held[0].changes).toEqual(["version: spring does not follow the tag"]);
  });

  it("reads an image several apps share once, and moves it in each of them", async () => {
    const database = `mariadb:11.8.8@${digestOf("a")}`;
    const manifests = [app("books", "upstream/books:1.0.0", [["db", database]]), app("photos", "upstream/photos:1.0.0", [["db", database]])];
    const known = { "upstream/books": { tags: ["1.0.0"] }, "upstream/photos": { tags: ["1.0.0"] }, mariadb: { tags: ["11.8.10", "12.0.2"] } };
    const reads = [];
    const found = await findUpstreamPatches(manifests, "owner", { clientFor: registries(known, reads) });
    expect(found.updates.map(({ id, sidecar, main, from, to }) => ({ id, sidecar, main, from, to }))).toEqual([
      { id: "books", sidecar: "db", main: false, from: "11.8.8", to: "11.8.10" },
      { id: "photos", sidecar: "db", main: false, from: "11.8.8", to: "11.8.10" },
    ]);
    expect(reads.filter((read) => read.startsWith("mariadb"))).toHaveLength(4);
  });

  it("moves what it could read when a registry refuses, asks that registry no further and reports the rest", async () => {
    const manifests = [app("aa", "docker.io/upstream/aa:1.0.0"), app("bb", "docker.io/upstream/bb:1.0.0"), app("cc", "quay.io/upstream/cc:1.0.0")];
    const known = { "docker.io/upstream/aa": { error: refusal() }, "docker.io/upstream/bb": { tags: ["1.0.1"] }, "quay.io/upstream/cc": { tags: ["1.0.1"] } };
    const reads = [];
    const found = await findUpstreamPatches(manifests, "owner", { clientFor: registries(known, reads) });
    expect(found.updates.map((update) => update.id)).toEqual(["cc"]);
    expect(found.failures).toEqual([
      { id: "aa", reference: "docker.io/upstream/aa:1.0.0", error: "https://registry-1.docker.io/v2/x answered HTTP 429" },
      { id: "bb", reference: "docker.io/upstream/bb:1.0.0", error: "not asked, registry-1.docker.io is refusing requests (HTTP 429)" },
    ]);
    expect(reads.filter((read) => read.includes("docker.io"))).toEqual(["docker.io/upstream/aa tags"]);
  });

  it("keeps the moves read before a registry's limit ran out while comparing images", async () => {
    const manifests = ["aa", "bb", "cc"].map((id) => app(id, `upstream/${id}:1.0.0`));
    const known = Object.fromEntries(["aa", "bb", "cc"].map((id) => [`upstream/${id}`, { tags: ["1.0.1", "1.1.0"] }]));
    const clients = registries(known);
    const clientFor = (reference) => ({ ...clients(reference), ...(reference.includes("/bb") ? { shape: async () => { throw refusal(); } } : {}) });
    const found = await findUpstreamPatches(manifests, "owner", { clientFor });
    expect(found.updates.map((update) => update.id)).toEqual(["aa"]);
    expect(found.failures.map((failure) => failure.id)).toEqual(["bb", "cc"]);
    // The tag lists were read first, so the list of newer versions is whole.
    expect(found.newer.map((image) => image.repo)).toEqual(["upstream/aa", "upstream/bb", "upstream/cc"]);
  });

  it("goes on asking a registry after a failure that is not a refusal", async () => {
    const known = { "upstream/aa": { error: Object.assign(new Error("answered HTTP 404"), { status: 404 }) }, "upstream/bb": { tags: ["1.0.1"] } };
    const found = await findUpstreamPatches([app("aa", "upstream/aa:1.0.0"), app("bb", "upstream/bb:1.0.0")], "owner", { clientFor: registries(known) });
    expect(found.updates.map((update) => update.id)).toEqual(["bb"]);
    expect(found.failures).toEqual([{ id: "aa", reference: "upstream/aa:1.0.0", error: "answered HTTP 404" }]);
  });

  it("moves an app's images from one release together, or not at all", async () => {
    const suite = () => [app("photos", "ghcr.io/upstream/server:v3.1.0", [["learning", "ghcr.io/upstream/learning:v3.1.0"], ["cache", "valkey/valkey:9.1.1"]])];
    const known = (learning) => ({ "ghcr.io/upstream/server": { tags: ["v3.1.4"] }, "ghcr.io/upstream/learning": learning, "valkey/valkey": { tags: ["9.1.5"] } });
    const together = await findUpstreamPatches(suite(), "owner", { clientFor: registries(known({ tags: ["v3.1.4"] })) });
    expect(together.updates.map((update) => update.repo)).toEqual(["ghcr.io/upstream/learning", "ghcr.io/upstream/server", "valkey/valkey"]);
    for (const learning of [{ tags: ["v3.1.3"] }, { tags: [] }, { error: new Error("HTTP 503") }, { tags: ["v3.1.4"], shapes: { "v3.1.4": shape({ user: "root" }) } }]) {
      const apart = await findUpstreamPatches(suite(), "owner", { clientFor: registries(known(learning)) });
      expect(apart.updates.map((update) => update.repo)).toEqual(["valkey/valkey"]);
      expect(apart.held).toContainEqual(expect.objectContaining({ repo: "ghcr.io/upstream/server", changes: ["has to move together with ghcr.io/upstream/learning"] }));
    }
  });

  it("names the images whose tag holds no version", async () => {
    const manifests = [app("photos", "upstream/photos:260728"), { ...app("valheim", "upstream/x:1.0.0"), image: { reference: `ghcr.io/upstream/valheim@${digestOf("a")}`, version: "latest" } }];
    const found = await findUpstreamPatches(manifests, "owner", { clientFor: registries({}) });
    expect(found).toMatchObject({ updates: [], held: [], newer: [], failures: [] });
    expect(found.unfollowed.map((image) => image.reference)).toEqual(["upstream/photos:260728", `ghcr.io/upstream/valheim@${digestOf("a")}`]);
  });

  it("writes a move whose version line is not spelled like the tag", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-catalog-upstream-"));
    try {
      const before = manifest({ reference: `lscr.io/linuxserver/game:4.0.19.2979-ls322@${digestOf("a")}`, version: "4.0.19" });
      await writeFile(path.join(directory, "game.yaml"), before);
      const { manifests } = await loadCatalog({ directory });
      const { updates } = await findUpstreamPatches(manifests, "owner", { clientFor: registries({ "lscr.io/linuxserver/game": { tags: ["4.0.20.3014-ls329"] } }) });
      await applyUpdates(updates, directory);
      const written = await loadCatalog({ directory });
      expect(written.problems).toEqual([]);
      expect(written.manifests[0].image).toMatchObject({ reference: `lscr.io/linuxserver/game:4.0.20.3014-ls329@${digestOf("b")}`, version: "4.0.20" });
      await writeFile(path.join(directory, "game.yaml"), before);
      await expect(applyUpdates([{ ...updates[0], version: "4.0.18" }], directory)).rejects.toThrow("image.version did not move to 4.0.20");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("writes one row per image in the pull request, and lists apart what it did not move", async () => {
    const move = { repo: "mariadb", from: "11.8.8", to: "11.8.10", changes: [], main: false, sidecar: "db" };
    const updates = [{ ...move, name: "Books" }, { ...move, name: "Photos" }];
    const body = upstreamBody({
      updates,
      held: [{ repo: "upstream/notes", from: "1.2.3", to: "1.2.4", name: "Notes", changes: ["user: 101 → root"] }],
      newer: [{ repo: "upstream/wiki", from: "2.5.3", minor: null, major: "3.1.0", uses: [{ name: "Wiki" }] }],
      unfollowed: [{ repo: "upstream/photos", from: "260728", reference: "upstream/photos:260728", uses: [{ name: "Photos" }] }],
      failures: [{ id: "aa", reference: "upstream/aa:1.0.0", error: "HTTP 429" }],
    });
    expect(body).toContain("| `mariadb` | 11.8.8 | 11.8.10 | Books (db), Photos (db) |");
    expect(body).toContain("- `upstream/notes` 1.2.3 → 1.2.4 (Notes): user: 101 → root");
    expect(body).toContain("| `upstream/wiki` | 2.5.3 | none | 3.1.0 | Wiki |");
    expect(body).toContain("Photos (`upstream/photos:260728`)");
    expect(body).toContain("- aa: `upstream/aa:1.0.0`: HTTP 429");
    expect(upstreamTitle(updates)).toBe("Update to patch releases: mariadb 11.8.10");
    expect(upstreamTitle(["a", "b", "c", "d"].map((repo) => ({ ...move, repo, name: repo })))).toBe("Update 4 catalog images to their newest patch releases");
    expect(upstreamBody({ updates: [], held: [], newer: [], unfollowed: [], failures: [] })).toContain("Nothing to move today.");
  });
});

describe("reading a registry", () => {
  const answer = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  const client = (answers, { waited = [], asked = [] } = {}) => registryClient("quay.io/upstream/notes:1.0.0", {
    fetchImpl: async (url) => { asked.push(url); return typeof answers === "function" ? answers(url) : answers.shift(); },
    sleep: async (ms) => { waited.push(ms); },
  });

  it("waits out a burst limit and then reads on", async () => {
    const waited = [];
    const tags = await client([answer(429), answer(429, {}, { "retry-after": "5" }), answer(200, { tags: ["1.0.1"] })], { waited }).tags();
    expect(tags).toEqual(["1.0.1"]);
    expect(waited).toEqual([2000, 5000]);
  });

  it("gives up on a registry that goes on refusing, or that asks for more than a minute", async () => {
    const waited = [];
    await expect(client(() => answer(429), { waited }).tags()).rejects.toMatchObject({ status: 429 });
    expect(waited).toEqual([2000, 4000, 8000]);
    const asked = [];
    await expect(client(() => answer(429, {}, { "retry-after": "3600" }), { waited: [], asked }).tags()).rejects.toMatchObject({ status: 429 });
    expect(asked).toHaveLength(1);
    await expect(client(() => answer(429)).digest("1.0.1")).rejects.toMatchObject({ status: 429 });
  });

  it("follows every page of tags, and fails instead of answering with part of a list that never ends", async () => {
    const paged = await client([answer(200, { tags: ["1.0.0"] }, { link: '</v2/upstream/notes/tags/list?last=1.0.0&n=1000>; rel="next"' }), answer(200, { tags: ["1.0.1"] })]).tags();
    expect(paged).toEqual(["1.0.0", "1.0.1"]);
    await expect(client(() => answer(200, { tags: ["pr-1"] }, { link: '</v2/upstream/notes/tags/list?last=pr-1&n=1000>; rel="next"' })).tags()).rejects.toThrow("more than 1000 pages of tags");
  });
});
