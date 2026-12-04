#!/usr/bin/env node
/**
 * Compress the built assets, once, at build time: a Brotli twin (`.br`) and a gzip one (`.gz`).
 *
 * The bundle is 686 KiB of JavaScript and the stylesheet another 105 KiB, and express.static sends
 * both exactly as they are: every first load on every device pays 773 KiB. Compressed that is 192
 * KiB, which over Tailscale from a phone is the difference between the page arriving and the owner
 * giving up on it.
 *
 * These files are content-hashed and served immutable, so the right time to compress them is now
 * rather than on every request: the work happens once here instead of once per visitor, and the
 * server spends no CPU on it at all. Brotli at its slowest setting packs the bundle a fifth smaller
 * than gzip -9 (M62), and every browser in use asks for it; gzip stays for whatever does not.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";
import { fileURLToPath } from "node:url";

const assets = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "assets");
const compressible = /\.(js|css|svg|json|map)$/;
// Below this, the gzip header and the extra request bookkeeping cost more than the bytes saved.
const worthCompressing = 1024;

const entries = await readdir(assets).catch(() => []);
const encoders = {
  br: (size) => createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY, [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: size } }),
  gz: () => createGzip({ level: 9 }),
};
const saved = { br: 0, gz: 0 }; let count = 0;
for (const name of entries) {
  if (name.endsWith(".gz") || name.endsWith(".br") || !compressible.test(name)) continue;
  const source = path.join(assets, name);
  const { size } = await stat(source);
  if (size < worthCompressing) continue;
  for (const [extension, encoder] of Object.entries(encoders)) {
    const target = `${source}.${extension}`;
    await pipeline(createReadStream(source), encoder(size), createWriteStream(target));
    const packed = await stat(target);
    // A file that did not shrink is one more thing to keep in step for nothing.
    if (packed.size >= size) { await unlink(target); continue; }
    saved[extension] += size - packed.size;
  }
  count += 1;
}
if (count) console.log(`[precompress] ${count} asset(s), ${(saved.br / 1024).toFixed(0)} KiB saved per first load with Brotli, ${(saved.gz / 1024).toFixed(0)} KiB with gzip`);
