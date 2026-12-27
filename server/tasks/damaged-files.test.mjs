import { describe, expect, it, vi } from "vitest";
import { exfatFilesAt, extFilesAt } from "./damaged-files.mjs";

const sectorBytes = 512; const clusterBytes = 4096;
const tableAt = 24 * sectorBytes; const dataAt = 64 * sectorBytes; const clusters = 64;
const clusterAt = (cluster) => dataAt + (cluster - 2) * clusterBytes;

/** A small exFAT volume: a boot sector, an allocation table, and the folders and files it is given. */
function volume() {
  const image = Buffer.alloc(clusterAt(clusters + 2));
  image.write("EXFAT   ", 3, "latin1");
  image.writeUInt32LE(24, 80); image.writeUInt32LE(8, 84); image.writeUInt32LE(64, 88); image.writeUInt32LE(clusters, 92); image.writeUInt32LE(2, 96);
  image[108] = 9; image[109] = 3;
  const used = new Set();
  const link = (chain) => chain.forEach((cluster, index) => { used.add(cluster); image.writeUInt32LE(chain[index + 1] ?? 0xffffffff, tableAt + cluster * 4); });
  const record = (name, { folder = false, first, bytes, contiguous = true }) => {
    const names = Math.ceil(name.length / 15);
    const entry = Buffer.alloc(32 * (2 + names));
    entry[0] = 0x85; entry[1] = 1 + names; entry.writeUInt16LE(folder ? 0x10 : 0x20, 4);
    entry[32] = 0xc0; entry[33] = contiguous ? 0x3 : 0x1; entry[35] = name.length; entry.writeUInt32LE(first, 52); entry.writeBigUInt64LE(BigInt(bytes), 56);
    for (let index = 0; index < names; index += 1) { entry[64 + index * 32] = 0xc1; entry.write(name.slice(index * 15, index * 15 + 15), 66 + index * 32, "utf16le"); }
    return entry;
  };
  const folder = (cluster, records) => { used.add(cluster); Buffer.concat(records).copy(image, clusterAt(cluster)); };
  const bitmap = Buffer.alloc(32); bitmap[0] = 0x81; bitmap.writeUInt32LE(3, 20); bitmap.writeBigUInt64LE(8n, 24);
  link([2]); used.add(3);
  folder(2, [bitmap, record("Films", { folder: true, first: 4, bytes: clusterBytes }), record("notes.txt", { first: 10, bytes: 3 * clusterBytes })]);
  folder(4, [record("a film with quite a long name.mkv", { first: 20, bytes: 3 * clusterBytes, contiguous: false })]);
  for (const cluster of [10, 11, 12]) used.add(cluster);
  link([20, 30, 25]);
  used.add(40);   // in use, and no file has it
  for (const cluster of used) image[clusterAt(3) + Math.floor((cluster - 2) / 8)] |= 1 << ((cluster - 2) % 8);
  return image;
}
const reader = (image, bad = []) => vi.fn(async (offset, length) => {
  if (bad.some((byte) => byte >= offset && byte < offset + length)) throw Object.assign(new Error("EIO"), { code: "EIO" });
  return Buffer.from(image.subarray(offset, offset + length));
});

describe("which files are on a sector: exFAT", () => {
  it("names a file in one piece, one in several, a folder, free space and the drive's own tables", async () => {
    const places = [clusterAt(12) + 100, clusterAt(25), clusterAt(4), clusterAt(50), tableAt, clusterAt(40)];
    const { found, complete } = await exfatFilesAt(places, { read: reader(volume()) });
    expect(found.map(({ path, use }) => [path, use])).toEqual([
      ["/notes.txt", "file"], ["/Films/a film with quite a long name.mkv", "file"], ["/Films", "folder"], [null, "free"], [null, "filesystem"], [null, "unknown"],
    ]);
    expect(found.map(({ offset }) => offset)).toEqual(places);
    expect(complete).toBe(true);
  });

  it("does not claim a cluster beside a fragmented file, nor the rounded-up end of the drive", async () => {
    const { found } = await exfatFilesAt([clusterAt(21), clusterAt(13)], { read: reader(volume()) });
    expect(found).toEqual([{ offset: clusterAt(21), path: null, use: "free" }, { offset: clusterAt(13), path: null, use: "free" }]);
  });

  it("stops reading folders once every place is named", async () => {
    const read = reader(volume());
    await exfatFilesAt([clusterAt(10)], { read });
    expect(read.mock.calls.some(([offset]) => offset === clusterAt(4))).toBe(false);
  });

  it("says the list may be short when a folder is itself on a bad sector", async () => {
    const { found, complete } = await exfatFilesAt([clusterAt(25), clusterAt(10)], { read: reader(volume(), [clusterAt(4)]) });
    expect(found.map(({ path, use }) => [path, use])).toEqual([[null, "unknown"], ["/notes.txt", "file"]]);
    expect(complete).toBe(false);
  });

  it("gives up when its time is over, and on something that is not exFAT", async () => {
    let time = 0;
    expect(await exfatFilesAt([clusterAt(25)], { read: reader(volume()), clock: () => (time += 1000), budgetMs: 1500 })).toMatchObject({ complete: false });
    expect(await exfatFilesAt([5], { read: reader(Buffer.alloc(4096)) })).toEqual({ found: [{ offset: 5, path: null, use: "unknown" }], complete: false });
  });
});

describe("which files are on a sector: ext4", () => {
  const debugfs = ({ owners, names = "Inode\tPathname\n", header = "Block size:               4096\n" }) => vi.fn(async (binary, args) => {
    if (binary.endsWith("dumpe2fs")) return { ok: true, stdout: header, stderr: "" };
    return { ok: true, stdout: args[1].startsWith("icheck") ? owners : names, stderr: "" };
  });

  it("asks which inode has each block, then what the inode is called", async () => {
    const run = debugfs({ owners: "Block\tInode number\n100\t12\n101\t12\n200\t8\n300\t<block not found>\n", names: "Inode\tPathname\n12\t/photos/2024 summer/one.jpg\n" });
    const { found, complete } = await extFilesAt([100 * 4096, 101 * 4096 + 512, 200 * 4096, 300 * 4096], { device: "/dev/sdb1", run });
    expect(found.map(({ path, use }) => [path, use])).toEqual([["/photos/2024 summer/one.jpg", "file"], ["/photos/2024 summer/one.jpg", "file"], [null, "filesystem"], [null, "unknown"]]);
    expect(complete).toBe(true);
    expect(run.mock.calls[1][1]).toEqual(["-R", "icheck 100 101 200 300", "/dev/sdb1"]);
    for (const [, args] of run.mock.calls) expect(args).not.toContain("-w");
  });

  it("names nothing when the filesystem does not answer", async () => {
    expect(await extFilesAt([4096], { device: "/dev/sdb1", run: vi.fn(async () => ({ ok: false, stdout: "", stderr: "Bad magic number" })) })).toEqual({ found: [{ offset: 4096, path: null, use: "unknown" }], complete: false });
  });
});
