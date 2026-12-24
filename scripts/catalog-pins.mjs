/**
 * Write the list of app images `main` pins, which servers read every hour (ADR-023,
 * server/catalog/pins.mjs). The catalog-pins workflow runs it and pushes the result.
 *
 *   node scripts/catalog-pins.mjs --commit <sha> --out catalog-pins.json [--previous <published file>]
 *
 * An image that is new in the list must pass the image check first; one already published did. So a
 * tag somebody rebuilt upstream, which the weekly check reports, does not keep other apps' updates back.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadCatalog } from "../server/catalog/index.mjs";
import { buildPins, openPins } from "../server/catalog/pins.mjs";
import { fixedRun } from "../server/exec.mjs";
import { pinsNamespace } from "../server/tasks/catalog-pins.mjs";
import { productVersion } from "../server/version.mjs";
import { checkImage, checkImages, checkLine } from "./catalog-check-images.mjs";

const imagesOf = (entry) => [entry.image, ...Object.values(entry.sidecars)];

/** Each app's images that its published entry does not name yet. */
export function newImages(list, previous) {
  return Object.entries(list.apps).flatMap(([id, entry]) => {
    const published = new Set(previous?.apps[id] ? imagesOf(previous.apps[id]) : []);
    return imagesOf(entry).filter((reference) => !published.has(reference)).map((reference) => ({ id, reference }));
  });
}

async function sign(text, key) {
  const work = await mkdtemp(path.join(os.tmpdir(), "catalog-pins-"));
  try {
    const list = path.join(work, "list"); const keyFile = path.join(work, "key");
    await writeFile(list, text, { mode: 0o600 });
    await writeFile(keyFile, `${key.trim()}\n`, { mode: 0o600 });
    const signed = await fixedRun("ssh-keygen", ["-Y", "sign", "-q", "-f", keyFile, "-n", pinsNamespace, list]);
    if (!signed.ok) throw new Error(`ssh-keygen could not sign the list: ${signed.stderr.trim().split("\n").at(-1)}`);
    return await readFile(`${list}.sig`, "utf8");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * The file to publish, or an error when the catalog or an image in it is not fit to be.
 * @param {{ catalog: { manifests: any[], problems: any[], raws: Map<string, any> }, previous?: ReturnType<typeof openPins>["list"] | null, version?: string, commit: string, key?: string | null, now: Date, check?: typeof checkImage, say?: (line: string) => void }} options
 */
export async function pinsFile({ catalog, previous = null, version = productVersion, commit, key = null, now, check = checkImage, say = () => {} }) {
  if (catalog.problems.length) throw new Error(`the catalog does not validate: ${catalog.problems.map((problem) => `${problem.file}: ${problem.errors.join("; ")}`).join(" | ")}`);
  const list = buildPins({ manifests: catalog.manifests, raws: catalog.raws, version, commit, now });
  const failed = [];
  const images = newImages(list, previous);
  const results = await checkImages(images.map(({ reference }) => reference), check);
  for (const { id, reference } of images) {
    const result = results.get(reference);
    say(checkLine(id, result));
    if (!result.ok) failed.push(id);
  }
  if (failed.length) throw new Error(`the image check failed for ${[...new Set(failed)].join(", ")}; nothing was published`);
  const text = JSON.stringify(list);
  const file = JSON.stringify({ pins: text, signature: key ? await sign(text, key) : null });
  openPins(file);
  return file;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const commit = argument("--commit"); const out = argument("--out"); const before = argument("--previous");
  if (!commit || !out) {
    console.error("Pass --commit <sha> and --out <file>.");
    process.exit(2);
  }
  // One this version cannot read is published anew, every image checked.
  const previous = before ? await readFile(before, "utf8").then((text) => openPins(text).list).catch((error) => { console.log(`no published list to compare with (${error.message})`); return null; }) : null;
  try {
    await writeFile(out, `${await pinsFile({ catalog: await loadCatalog(), previous, commit, key: process.env.BOXPILOT_RELEASE_SIGNING_KEY || null, now: new Date(), say: console.log })}\n`);
    console.log(`wrote ${out}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
