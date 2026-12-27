import { fixedRun } from "../exec.mjs";

/**
 * Which files sit on a drive's unreadable sectors, so a test of a failing drive can say what is lost
 * rather than only where. Everything here reads; the drive is unmounted while it runs (drive-test.mjs).
 *
 * exFAT has no tool that answers this, so its folders are walked here: each file's record names its
 * first cluster and its length, and whether it lies in one piece; the others are followed through the
 * allocation table. ext2/3/4 answer through debugfs, which Ubuntu installs with the filesystem's tools.
 */

const binaries = { debugfs: "/usr/sbin/debugfs", dumpe2fs: "/usr/sbin/dumpe2fs" };
const pageBytes = 1024 * 1024;
/** Pages of the allocation table kept at once: 64 MiB, enough for a fragmented drive without holding its whole table. */
const cachedPages = 64;
/** A folder longer than this is damage, not a folder: exFAT's own limit is 256 MiB. */
const folderBytesMax = 256 * 1024 * 1024;

/** exFAT's layout from its boot sector, or null when this is not one. Offsets are bytes into the partition. */
function exfatLayout(sector) {
  if (!sector || sector.length < 512 || sector.toString("latin1", 3, 11) !== "EXFAT   ") return null;
  const sectorShift = sector[108]; const clusterShift = sector[109];
  if (sectorShift < 9 || sectorShift > 12 || clusterShift > 25 - sectorShift) return null;
  const sectorBytes = 2 ** sectorShift;
  return {
    clusterBytes: sectorBytes * 2 ** clusterShift,
    tableAt: sector.readUInt32LE(80) * sectorBytes,
    dataAt: sector.readUInt32LE(88) * sectorBytes,
    clusters: sector.readUInt32LE(92),
    root: sector.readUInt32LE(96),
  };
}

/**
 * The file at each byte offset of an exFAT partition.
 *
 * @param {number[]} offsets
 * @param {{ read: (offset: number, length: number) => Promise<Buffer>, clock?: () => number, budgetMs?: number }} options
 * @returns {Promise<{ found: Array<{ offset: number, path: string | null, use: "file" | "folder" | "free" | "filesystem" | "unknown" }>, complete: boolean }>}
 *   `use` is "filesystem" for the drive's own tables; "unknown" when a folder could not be read or time ran out before it was found.
 */
export async function exfatFilesAt(offsets, { read, clock = () => Date.now(), budgetMs = 5 * 60_000 }) {
  const layout = exfatLayout(await read(0, 512));
  if (!layout) return { found: offsets.map((offset) => ({ offset, path: null, use: "unknown" })), complete: false };
  const { clusterBytes, tableAt, dataAt, clusters, root } = layout;
  const valid = (cluster) => cluster >= 2 && cluster < clusters + 2;
  const at = (cluster) => dataAt + (cluster - 2) * clusterBytes;
  const wanted = new Map(offsets.filter((offset) => offset >= dataAt).map((offset) => [Math.floor((offset - dataAt) / clusterBytes) + 2, null]));
  const deadline = clock() + budgetMs;
  let complete = true;

  const pages = new Map();
  const next = async (cluster) => {
    const page = Math.floor((cluster * 4) / pageBytes);
    if (!pages.has(page)) {
      if (pages.size >= cachedPages) pages.delete(pages.keys().next().value);
      pages.set(page, await read(tableAt + page * pageBytes, Math.min(pageBytes, (clusters + 2) * 4 - page * pageBytes)));
    }
    return pages.get(page).readUInt32LE((cluster * 4) % pageBytes);
  };
  /** Every cluster of a chain, in order. A damaged table can loop, so it stops at `limit`. */
  async function* chain(first, limit) {
    let cluster = first;
    for (let count = 0; count < limit && valid(cluster); count += 1) { yield cluster; cluster = await next(cluster); }
  }
  async function folder(entry) {
    const parts = [];
    const limit = Math.ceil(Math.min(entry.bytes || folderBytesMax, folderBytesMax) / clusterBytes);
    if (entry.contiguous) for (let index = 0; index < limit; index += 1) parts.push(await read(at(entry.first + index), clusterBytes));
    else for await (const cluster of chain(entry.first, limit)) parts.push(await read(at(cluster), clusterBytes));
    return Buffer.concat(parts);
  }

  let bitmapAt = null;
  /** Whether the drive counts a cluster as in use; null when that cannot be read. */
  const inUse = async (cluster) => {
    if (bitmapAt === null) return null;
    try { return ((await read(bitmapAt + Math.floor((cluster - 2) / 8), 1))[0] >> ((cluster - 2) % 8) & 1) === 1; } catch { return null; }
  };
  const folders = [{ first: root, bytes: 0, contiguous: false, path: "" }];
  // A drive can hold a hundred thousand files, so the walk ends with the last place it was asked about.
  while (folders.length && [...wanted.values()].includes(null)) {
    if (clock() > deadline) { complete = false; break; }
    const parent = folders.pop();
    let records;
    try { records = await folder(parent); } catch { complete = false; continue; }
    for (let index = 0; index + 32 <= records.length && records[index] !== 0; index += 32) {
      if (records[index] === 0x81 && parent.path === "" && bitmapAt === null) bitmapAt = at(records.readUInt32LE(index + 20));
      if (records[index] !== 0x85) continue;
      const secondary = records[index + 1];
      const stream = index + 32;
      if (stream + 32 > records.length || records[stream] !== 0xc0) continue;
      const isFolder = (records.readUInt16LE(index + 4) & 0x10) !== 0;
      const contiguous = (records[stream + 1] & 0x2) !== 0;
      const first = records.readUInt32LE(stream + 20);
      const bytes = Number(records.readBigUInt64LE(stream + 24));
      const name = [];
      for (let entry = 2; entry <= secondary && index + 32 * entry + 32 <= records.length; entry += 1) name.push(records.subarray(index + 32 * entry + 2, index + 32 * entry + 32));
      const path = `${parent.path}/${Buffer.concat(name).toString("utf16le").slice(0, records[stream + 3])}`;
      index += 32 * secondary;
      if (!valid(first) || bytes === 0) continue;
      const use = isFolder ? "folder" : "file";
      const count = Math.ceil(bytes / clusterBytes);
      if (contiguous) {
        for (const cluster of wanted.keys()) if (cluster >= first && cluster < first + count) wanted.set(cluster, { path, use });
      } else {
        try {
          for await (const cluster of chain(first, count)) if (wanted.has(cluster)) wanted.set(cluster, { path, use });
        } catch { complete = false; }
      }
      if (isFolder) folders.push({ first, bytes, contiguous, path });
    }
    // The root's own records say where the map of used space is: a place in free space has no file to look for.
    if (parent.path === "") for (const [cluster, hit] of wanted) if (!hit && await inUse(cluster) === false) wanted.set(cluster, { path: null, use: "free" });
  }

  const found = [];
  for (const offset of offsets) {
    if (offset < dataAt) { found.push({ offset, path: null, use: "filesystem" }); continue; }
    const cluster = Math.floor((offset - dataAt) / clusterBytes) + 2;
    found.push({ offset, ...(wanted.get(cluster) ?? { path: null, use: "unknown" }) });
  }
  return { found, complete };
}

/**
 * The file at each byte offset of an ext2/3/4 partition, asked of debugfs (read-only unless told
 * otherwise): which inode owns the block, then which name the inode has.
 *
 * @param {number[]} offsets
 * @param {{ device: string, run?: typeof fixedRun, timeoutMs?: number }} options
 * @returns {ReturnType<typeof exfatFilesAt>}
 */
export async function extFilesAt(offsets, { device, run = fixedRun, timeoutMs = 90_000 }) {
  const unknown = { found: offsets.map((offset) => ({ offset, path: null, use: /** @type {const} */ ("unknown") })), complete: false };
  const header = await run(binaries.dumpe2fs, ["-h", device], { timeout: 30_000 });
  const blockBytes = Number(/^Block size:\s+(\d+)$/m.exec(header.stdout ?? "")?.[1]);
  if (!header.ok || !Number.isInteger(blockBytes) || blockBytes < 1024) return unknown;
  const blockOf = (offset) => Math.floor(offset / blockBytes);
  const blocks = [...new Set(offsets.map(blockOf))];
  const owners = await run(binaries.debugfs, ["-R", `icheck ${blocks.join(" ")}`, device], { timeout: timeoutMs });
  if (!owners.ok) return unknown;
  const inodeOf = new Map(); const unowned = new Set();
  for (const line of owners.stdout.split("\n")) {
    const row = /^(\d+)\s+(?:(\d+)|<block not found>)\s*$/.exec(line);
    if (row?.[2]) inodeOf.set(Number(row[1]), Number(row[2])); else if (row) unowned.add(Number(row[1]));
  }
  const pathOf = new Map();
  if (inodeOf.size) {
    const names = await run(binaries.debugfs, ["-R", `ncheck ${[...new Set(inodeOf.values())].join(" ")}`, device], { timeout: timeoutMs });
    for (const line of names.ok ? names.stdout.split("\n") : []) {
      const row = /^(\d+)\s+(\/.*)$/.exec(line);
      if (row && !pathOf.has(Number(row[1]))) pathOf.set(Number(row[1]), row[2]);
    }
  }
  const found = offsets.map((offset) => {
    const block = blockOf(offset); const path = pathOf.get(inodeOf.get(block)) ?? null;
    // An owned block with no name is the journal or another of the filesystem's own; an unowned one
    // is free or one of its tables, which debugfs does not tell apart.
    return { offset, path, use: /** @type {"file" | "filesystem" | "unknown"} */ (path ? "file" : inodeOf.has(block) ? "filesystem" : "unknown") };
  });
  return { found, complete: blocks.every((block) => inodeOf.has(block) || unowned.has(block)) };
}
