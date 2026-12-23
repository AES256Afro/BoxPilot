import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { createCatalogService, loadCatalog } from "./index.mjs";
import { applyPins, buildPins, openPins, parsePins, readPins, settingsHash } from "./pins.mjs";

const now = new Date("2026-12-23T09:30:00.000Z");
const commit = "c".repeat(40);
const digest = (letter) => `@sha256:${letter.repeat(64)}`;
const wiki = (tag = "1.0.0", letter = "a", more = {}) => ({
  schemaVersion: 2, id: "wiki", name: "Wiki", category: "Tools", description: "A wiki.", website: "https://wiki.example",
  image: { reference: `ghcr.io/example/wiki:${tag}${digest(letter)}`, version: tag },
  ports: [{ id: "web", label: "Web", container: 8080, host: 8080 }],
  sidecars: [{ id: "database", image: `postgres:17.1${digest("d")}` }], ...more,
});
/** A catalog as loadCatalog gives it, from files as written. */
const catalogOf = (...files) => ({ raws: new Map(files.map((raw) => [raw.id, raw])), manifests: files.map((raw) => ({ ...raw, source: "catalog", sha256: "f".repeat(64), image: { digestPinned: true, ...raw.image } })) });
const listOf = (files, version = "1.271.0") => parsePins(JSON.stringify(buildPins({ ...catalogOf(...files), version, commit, now })));
const apply = (installed, pins, version = "1.271.0") => applyPins({ ...catalogOf(installed), pins, version })[0];

describe("newer app images between two releases", () => {
  it("moves the app and its sidecars, and says it is another manifest", () => {
    const newer = wiki("1.0.1", "b", { sidecars: [{ id: "database", image: `postgres:17.2${digest("e")}` }] });
    const moved = apply(wiki(), listOf([newer]));
    expect(moved.image).toMatchObject({ reference: newer.image.reference, version: "1.0.1", digestPinned: true });
    expect(moved.sidecars).toEqual([{ id: "database", image: `postgres:17.2${digest("e")}` }]);
    expect(moved.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(moved.sha256).not.toBe("f".repeat(64));
    expect(moved.ports).toEqual(wiki().ports);
    // The same images: the manifest as the release brought it.
    const same = apply(wiki(), listOf([wiki()]));
    expect([same.sha256, same.waiting]).toEqual(["f".repeat(64), undefined]);
  });

  it("leaves an app whose settings changed too for BoxPilot's own update, and says which version waits", () => {
    const moved = apply(wiki(), listOf([wiki("2.0.0", "b", { ports: [{ id: "web", label: "Web", container: 9090, host: 8080 }] })]));
    expect(moved.image.reference).toBe(wiki().image.reference);
    expect(moved.waiting).toEqual({ version: "2.0.0" });
    // A rebuild of the version it has, with other settings, is nothing to wait for.
    expect(apply(wiki(), listOf([wiki("1.0.0", "b", { description: "Another." })])).waiting).toBeUndefined();
  });

  it("reads the tag of a Docker Hub image by its short name too", () => {
    const hub = (tag, letter, more) => wiki(tag, letter, { image: { reference: `wiki:${tag}${digest(letter)}` }, ...more });
    expect(apply(hub("1.0.0", "a"), listOf([hub("1.0.1", "b", { ports: [] })])).waiting).toEqual({ version: "1.0.1" });
    expect(apply(hub("1.0.0", "a"), listOf([hub("1.0.0", "b", { ports: [] })])).waiting).toBeUndefined();
  });

  it("never takes another publisher's image, whatever hash the list claims", () => {
    for (const change of [{ image: `ghcr.io/stranger/wiki:1.0.1${digest("b")}` }, { sidecars: { database: `stranger/postgres:17.2${digest("e")}` } }, { sidecars: {} }, { sidecars: { database: `postgres:17.2${digest("e")}`, extra: `postgres:17.2${digest("e")}` } }]) {
      const list = listOf([wiki("1.0.1", "b")]);
      list.apps.wiki = { ...list.apps.wiki, ...change };
      expect(list.apps.wiki.settings).toBe(settingsHash(wiki()));
      const kept = apply(wiki(), list);
      expect(kept.image.reference).toBe(wiki().image.reference);
      expect(kept.sidecars).toEqual(wiki().sidecars);
    }
  });

  it("is not used by a BoxPilot newer than the list, and is by one that is older", () => {
    const list = listOf([wiki("1.0.1", "b")], "1.271.0");
    expect(apply(wiki(), list, "1.272.0").image.version).toBe("1.0.0");
    expect(apply(wiki(), list, "1.270.4").image.version).toBe("1.0.1");
    expect(apply(wiki(), null).image.version).toBe("1.0.0");
  });

  it("hashes the settings alone: not the version, the build or the order they are written in", () => {
    const { image, ...rest } = wiki("9.9.9", "b");
    expect(settingsHash({ ...rest, image })).toBe(settingsHash(wiki()));
    expect(settingsHash(wiki("1.0.0", "a", { ports: [] }))).not.toBe(settingsHash(wiki()));
    expect(settingsHash(wiki("1.0.0", "a", { image: { reference: `docker.io/example/wiki:1.0.0${digest("a")}` } }))).not.toBe(settingsHash(wiki()));
  });

  it("leaves an image without a digest out of the list", () => {
    expect(buildPins({ ...catalogOf(wiki("1.0.0", "a", { sidecars: [{ id: "database", image: "postgres:17.1" }] })), version: "1.271.0", commit, now }).apps).toEqual({});
  });

  it("refuses a list with anything in it that is not an image and its digest", () => {
    const good = buildPins({ ...catalogOf(wiki()), version: "1.271.0", commit, now });
    const bad = (change) => () => parsePins(JSON.stringify({ ...good, ...change }));
    const entry = (change) => bad({ apps: { wiki: { ...good.apps.wiki, ...change } } });
    expect(bad({})).not.toThrow();
    expect(() => parsePins("<html>")).toThrow("not JSON");
    expect(bad({ schema: 2 })).toThrow("does not know");
    expect(bad({ version: "latest" })).toThrow("which BoxPilot");
    expect(bad({ commit: "main" })).toThrow("which commit");
    expect(bad({ publishedAt: "soon" })).toThrow("no date");
    expect(bad({ apps: [] })).toThrow("names no apps");
    expect(bad({ apps: { "private-notes": good.apps.wiki } })).toThrow("not a catalog app's id");
    expect(bad({ apps: { "../wiki": good.apps.wiki } })).toThrow("not a catalog app's id");
    expect(entry({ image: "ghcr.io/example/wiki:1.0.1" })).toThrow("without its digest");
    expect(entry({ image: `ghcr.io/example/wiki:1.0.1 --privileged${digest("a")}` })).toThrow("without its digest");
    expect(entry({ sidecars: { database: 5 } })).toThrow("without its digest");
    expect(entry({ settings: "" })).toThrow("which settings");
    expect(entry({ version: "1.0\n2.0" })).toThrow("unreadable version");
    expect(() => openPins("{}")).toThrow("holds no list");
  });
});

describe("the catalog with a list beside it", () => {
  let folder; let directory; let file;
  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "boxpilot-pins-")); directory = path.join(folder, "catalog"); file = path.join(folder, "catalog-pins.json");
    await mkdir(directory);
    await writeFile(path.join(directory, "wiki.yaml"), YAML.stringify(wiki()));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));
  const service = () => createCatalogService({ directory, privateDirectory: null, pinsFile: file, version: "1.271.0", ttlMs: 0 });
  const publish = async (raw) => {
    const { manifests: [manifest] } = await loadCatalog({ directory });
    const pins = JSON.stringify(buildPins({ manifests: [{ ...manifest, image: raw.image, sidecars: raw.sidecars }], raws: new Map([["wiki", raw]]), version: "1.271.0", commit, now }));
    await writeFile(file, JSON.stringify({ pins, signature: null }));
  };

  it("offers the newer image as soon as the list is there", async () => {
    const catalog = service();
    expect((await catalog.get("wiki")).image.version).toBe("1.0.0");
    await publish(wiki("1.0.1", "b"));
    expect(await catalog.get("wiki")).toMatchObject({ source: "catalog", image: { version: "1.0.1", reference: `ghcr.io/example/wiki:1.0.1${digest("b")}` }, sidecars: [{ id: "database", image: `postgres:17.1${digest("d")}` }] });
    // The scripts and the publisher read the files alone.
    expect((await loadCatalog({ directory })).manifests[0].image.version).toBe("1.0.0");
  });

  it("falls back to this release's versions when the list cannot be read, and says so", async () => {
    await writeFile(file, "{ broken");
    const { manifests, problems } = await service().all();
    expect(manifests[0].image.version).toBe("1.0.0");
    expect(problems).toEqual([{ file: "catalog-pins.json", errors: [expect.stringContaining("not JSON")] }]);
    await rm(file);
    expect((await service().all()).problems).toEqual([]);
    expect(await readPins(file)).toBeNull();
  });
});
