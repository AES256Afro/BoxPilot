// @vitest-environment node
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { loadCatalog } from "../server/catalog/index.mjs";
import { applyPins, openPins } from "../server/catalog/pins.mjs";
import { pinsNamespace } from "../server/tasks/catalog-pins.mjs";
import { productVersion } from "../server/version.mjs";
import { onWindows } from "../test/platform.mjs";
import { newImages, pinsFile } from "./catalog-pins.mjs";

const now = new Date("2026-12-23T09:30:00.000Z");
const commit = "c".repeat(40);
const reference = (name, tag, letter) => `${name}:${tag}@sha256:${letter.repeat(64)}`;
const raw = (id, tag, letter) => ({ id, name: id, image: { reference: reference(`ghcr.io/example/${id}`, tag, letter), version: tag } });
const catalog = (...files) => ({ manifests: files, problems: [], raws: new Map(files.map((file) => [file.id, file])) });
const passes = vi.fn(async (image) => ({ reference: image, ok: true, status: 200 }));

describe("publishing the catalog's pins", () => {
  it("checks only the images that are new in the list", async () => {
    const first = openPins(await pinsFile({ catalog: catalog(raw("wiki", "1.0.0", "a"), raw("photos", "2.0.0", "b")), commit, now, check: passes })).list;
    expect(passes).toHaveBeenCalledTimes(2);
    passes.mockClear();
    const next = catalog(raw("wiki", "1.0.1", "d"), raw("photos", "2.0.0", "b"));
    const published = openPins(await pinsFile({ catalog: next, previous: first, commit, now, check: passes })).list;
    expect(passes.mock.calls.map(([image]) => image)).toEqual([reference("ghcr.io/example/wiki", "1.0.1", "d")]);
    expect(published.apps.wiki.version).toBe("1.0.1");
    expect(newImages(published, published)).toEqual([]);
  });

  it("publishes nothing when a new image fails its check or the catalog does not validate", async () => {
    const missing = async (image) => ({ reference: image, ok: !image.includes("wiki"), status: 404 });
    await expect(pinsFile({ catalog: catalog(raw("wiki", "1.0.1", "d"), raw("photos", "2.0.0", "b")), commit, now, check: /** @type {any} */ (missing) })).rejects.toThrow("the image check failed for wiki; nothing was published");
    await expect(pinsFile({ catalog: { ...catalog(), problems: [{ file: "wiki.yaml", errors: ["image: missing"] }] }, commit, now, check: passes })).rejects.toThrow("wiki.yaml: image: missing");
  });

  it("fits the catalog it was made from: every app is in it, and none moves or waits", async () => {
    const real = await loadCatalog();
    const { list } = openPins(await pinsFile({ catalog: real, commit, now, check: passes }));
    expect(Object.keys(list.apps).sort()).toEqual(real.manifests.map((manifest) => manifest.id).sort());
    expect(applyPins({ ...real, pins: list, version: productVersion })).toEqual(real.manifests);
  });

  // Needs ssh-keygen where Ubuntu and macOS have it.
  it.skipIf(onWindows)("signs the exact text when it is given the release key", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "boxpilot-pins-sign-"));
    try {
      const key = path.join(folder, "key"); const run = promisify(execFile);
      await run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", key]);
      const { text, signature } = openPins(await pinsFile({ catalog: catalog(raw("wiki", "1.0.0", "a")), commit, now, check: passes, key: await readFile(key, "utf8") }));
      await writeFile(path.join(folder, "signers"), `boxpilot-release ${await readFile(`${key}.pub`, "utf8")}`);
      await writeFile(path.join(folder, "sig"), signature);
      const verify = (body) => { const child = run("/usr/bin/ssh-keygen", ["-Y", "verify", "-f", path.join(folder, "signers"), "-I", "boxpilot-release", "-n", pinsNamespace, "-s", path.join(folder, "sig")]); child.child.stdin.end(body); return child; };
      await expect(verify(text)).resolves.toBeTruthy();
      await expect(verify(`${text} `)).rejects.toThrow();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
