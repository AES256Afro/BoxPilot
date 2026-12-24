/**
 * Newer images for catalog apps between two BoxPilot releases (ADR-023). A manifest ships inside a
 * release, so an app's new version used to wait for the next one and for this server to install it.
 * The catalog-pins workflow publishes the images `main` pins; this module writes that list, reads
 * it, and lays it over the manifests this release brought.
 *
 * The list may only move an image. It carries no ports, folders or settings: each entry holds a hash
 * of the rest of the manifest it was made from, and is used only where that is the manifest this
 * server has. Otherwise the app waits for BoxPilot's own update, and says so.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { compareVersions, parseVersion } from "../release-updates.mjs";
import { imageParts, imageRepository } from "./image-reference.mjs";

/** Root's file, 0644 in a root:boxpilot 0710 folder: the web service reads it and cannot write it. */
export const defaultPinsFile = process.env.BOXPILOT_CATALOG_PINS ?? "/var/lib/boxpilot-managed/catalog-pins.json";
export const maxPinsBytes = 2 * 1024 * 1024;

const pinned = /^(?=.{1,400}$)[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_.-]{1,128})?@sha256:[a-f0-9]{64}$/;
const appId = /^(?!private-)[a-z0-9][a-z0-9-]{0,62}$/;
const plainVersion = /^[^\u0000-\u001f\u007f]{1,128}$/;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);

/** What a manifest says besides which build of its images runs: the file as written, not as this release fills it in, so two releases agree on it. */
export function settingsHash(raw) {
  const { version: _version, ...image } = raw.image;
  return sha256(JSON.stringify(sorted({
    ...raw, image: { ...image, reference: imageRepository(image.reference) },
    ...(Array.isArray(raw.sidecars) ? { sidecars: raw.sidecars.map((sidecar) => ({ ...sidecar, image: imageRepository(sidecar.image) })) } : {}),
  })));
}

/**
 * The list for a catalog as loadCatalog returns it. An image without a digest is left out: the list
 * says which bytes run, never a tag somebody can move.
 * @param {{ manifests: any[], raws: Map<string, any>, version: string, commit: string, now: Date }} catalog
 */
export function buildPins({ manifests, raws, version, commit, now }) {
  const apps = {};
  for (const manifest of manifests) {
    const sidecars = Object.fromEntries((manifest.sidecars ?? []).map((sidecar) => [sidecar.id, sidecar.image]));
    if (![manifest.image.reference, ...Object.values(sidecars)].every((reference) => pinned.test(reference))) continue;
    apps[manifest.id] = { settings: settingsHash(raws.get(manifest.id)), image: manifest.image.reference, version: manifest.image.version ?? null, sidecars };
  }
  return { schema: 1, version, commit, publishedAt: now.toISOString(), apps };
}

/**
 * A published list, checked field by field, or an error saying what is wrong with it.
 * @param {string} text
 */
export function parsePins(text) {
  let list;
  try { list = JSON.parse(text); } catch { throw new Error("the list is not JSON"); }
  if (!isObject(list) || list.schema !== 1) throw new Error("the list has a shape this BoxPilot does not know");
  if (!parseVersion(list.version)) throw new Error("the list does not say which BoxPilot it belongs to");
  if (!/^[a-f0-9]{40}$/.test(list.commit ?? "")) throw new Error("the list does not say which commit it was made from");
  if (typeof list.publishedAt !== "string" || !Number.isFinite(Date.parse(list.publishedAt))) throw new Error("the list has no date");
  if (!isObject(list.apps)) throw new Error("the list names no apps");
  const apps = {};
  for (const [id, entry] of Object.entries(list.apps)) {
    const bad = (why) => new Error(`the list's entry for ${id.slice(0, 63)} ${why}`);
    if (!appId.test(id)) throw bad("is not a catalog app's id");
    if (!isObject(entry) || !/^[a-f0-9]{64}$/.test(entry.settings ?? "")) throw bad("does not say which settings it was made for");
    if (!isObject(entry.sidecars) || ![entry.image, ...Object.values(entry.sidecars)].every((reference) => typeof reference === "string" && pinned.test(reference))) throw bad("names an image without its digest");
    if (entry.version !== null && !(typeof entry.version === "string" && plainVersion.test(entry.version))) throw bad("has an unreadable version");
    apps[id] = { settings: entry.settings, image: entry.image, version: entry.version, sidecars: { ...entry.sidecars } };
  }
  return { version: list.version, commit: list.commit, publishedAt: new Date(list.publishedAt).toISOString(), apps };
}

/** The published file: the list as text, so its signature is over exact bytes, and the signature beside it. */
export function openPins(text) {
  let file;
  try { file = JSON.parse(text); } catch { throw new Error("the answer is not JSON"); }
  if (typeof file?.pins !== "string") throw new Error("the answer holds no list");
  return { list: parsePins(file.pins), text: file.pins, signature: typeof file.signature === "string" && file.signature.length <= 16_384 ? file.signature : null };
}

/** The list this server keeps, or null when it has none. */
export async function readPins(file = defaultPinsFile, { read = readFile } = {}) {
  let text;
  try { text = await read(file, "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return openPins(text).list;
}

/**
 * The manifests with their newer images. A list made for an older BoxPilot than this one is not
 * used at all: this release was made after it, so its own images are the newer ones.
 * @param {{ manifests: any[], raws: Map<string, any>, pins: ReturnType<typeof parsePins> | null, version: string }} parts
 */
export function applyPins({ manifests, raws, pins, version }) {
  if (!pins || (compareVersions(pins.version, version) ?? -1) < 0) return manifests;
  return manifests.map((manifest) => {
    const pin = Object.hasOwn(pins.apps, manifest.id) ? pins.apps[manifest.id] : null;
    const sidecars = manifest.sidecars ?? [];
    if (!pin || (pin.image === manifest.image.reference && sidecars.every((sidecar) => pin.sidecars[sidecar.id] === sidecar.image))) return manifest;
    // The hash is the list's own claim, so the repositories are compared here as well: whoever writes
    // the list can choose another build of an app, never another publisher's image.
    const same = (from, to) => typeof to === "string" && imageRepository(from) === imageRepository(to);
    const fits = pin.settings === settingsHash(raws.get(manifest.id)) && same(manifest.image.reference, pin.image)
      && Object.keys(pin.sidecars).length === sidecars.length && sidecars.every((sidecar) => same(sidecar.image, pin.sidecars[sidecar.id]));
    if (!fits) {
      const newer = pin.version ?? imageParts(pin.image).tag;
      // A rebuild of the version it already has is nothing to wait for.
      return imageParts(pin.image).tag === imageParts(manifest.image.reference).tag ? manifest : { ...manifest, waiting: { version: newer } };
    }
    return {
      ...manifest, image: { ...manifest.image, reference: pin.image, version: pin.version, digestPinned: true },
      ...(manifest.sidecars ? { sidecars: sidecars.map((sidecar) => ({ ...sidecar, image: pin.sidecars[sidecar.id] })) } : {}),
      sha256: sha256(`${manifest.sha256}${JSON.stringify(sorted(pin))}`),
    };
  });
}
