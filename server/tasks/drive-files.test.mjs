import { chmod, link, lstat, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { driveOnDisk } from "../../test/drive-on-disk.mjs";
import { onLinux, onWindows } from "../../test/platform.mjs";
import { driveFilesEmpty, driveFilesRestore, driveFilesTrash } from "./drive-files.mjs";

/*
 * Deleting files from a drive, putting them back and emptying the trash, as root (ADR-027). The
 * folders are real, in a temporary folder standing in for the drive. The request is hostile here,
 * and so is the drive: other computers write to it, and it may be gone at any moment.
 */

let drive;
afterEach(async () => { await drive?.remove(); drive = null; });

const now = () => new Date("2026-12-30T10:20:30.000Z");
const trash = (request, more = {}) => driveFilesTrash({ drive: "media", folder: "", uses: [], ...request }, { ...drive.dependencies, now, ...more });
const restore = (ids) => driveFilesRestore({ drive: "media", ids }, drive.dependencies);
const empty = (ids, more = {}, request = {}) => driveFilesEmpty({ drive: "media", ids, ...request }, { ...drive.dependencies, ...more });
const there = (relative) => lstat(drive.at(relative)).then(() => true, () => false);
const names = async (relative = "") => (await readdir(drive.at(relative))).sort();
const trashIds = async () => (await there(".boxpilot-trash") ? names(".boxpilot-trash") : []);

// Holding a folder open needs O_DIRECTORY and O_NOFOLLOW, which Windows does not have.
describe.skipIf(onWindows)("deleting files from a drive", () => {
  it("moves the items to the drive's trash with a record of where each was", async () => {
    drive = await driveOnDisk({ "films/old/a.mkv": "x".repeat(20_000), "films/keep.mkv": "x", "films/b.mkv": "x" });
    const result = await trash({ folder: "films", names: ["old", "b.mkv"] });
    expect(result).toMatchObject({ drive: "media", folder: "films", failed: [], finished: true, moved: [{ name: "old", from: "films/old", kind: "folder", files: 1 }, { name: "b.mkv", from: "films/b.mkv", kind: "file" }] });
    expect(result.warnings).toBeUndefined();
    expect(result.bytes).toBeGreaterThanOrEqual(20_000);
    expect(await names("films")).toEqual(["keep.mkv"]);
    const { id } = result.moved[0];
    expect(id).toMatch(/^20261230T102030Z-[a-f0-9]{8}$/);
    expect(await readFile(drive.at(`.boxpilot-trash/${id}/files/old/a.mkv`), "utf8")).toHaveLength(20_000);
    expect(JSON.parse(await readFile(drive.at(`.boxpilot-trash/${id}/record.json`), "utf8"))).toMatchObject({ from: "films/old", kind: "folder", deletedAt: "2026-12-30T10:20:30.000Z", files: 1, finished: true });
    // Nobody else on this server reads what waits in the trash.
    expect((await lstat(drive.at(".boxpilot-trash"))).mode & 0o777).toBe(0o700);
  });

  it("moves a link as a link and leaves what it points to", async () => {
    drive = await driveOnDisk({ "films/a.mkv": "x" });
    const outside = path.join(drive.root, "outside");
    await mkdir(outside); await writeFile(path.join(outside, "precious"), "x");
    await symlink(outside, drive.at("shortcut"));
    const { moved } = await trash({ names: ["shortcut"] });
    expect(moved[0]).toMatchObject({ kind: "link", bytes: 0 });
    await empty([moved[0].id]);
    expect(await readdir(outside)).toEqual(["precious"]);
    expect(await names()).toEqual(["films"]);
  });

  it("refuses the whole request when one item must stay, and moves nothing", async () => {
    drive = await driveOnDisk({ "a.txt": "x", "boxpilot-local-mirror/x": "", "films/x": "", "nas/restic-controller/x": "", ".boxpilot-copy.json": "{}" });
    const before = await names();
    const uses = [{ kind: "app", by: "Jellyfin", path: drive.at("films") }];
    const refused = async (request, words) => { await expect(trash(request)).rejects.toThrow(words); expect(await names()).toEqual(before); };
    await refused({ names: ["a.txt", "boxpilot-local-mirror"] }, "Nothing was deleted. boxpilot-local-mirror stays: BoxPilot keeps its backups here. Delete old ones on the Backups page.");
    await refused({ folder: "boxpilot-local-mirror", names: ["x"] }, "Delete old ones on the Backups page");
    await refused({ names: ["nas"] }, "nas holds BoxPilot's backups");
    await refused({ names: ["a.txt", "films"], uses }, "films stays: Jellyfin uses this.");
    await refused({ folder: "films", names: ["x"], uses }, "films/x stays: It is in films, which Jellyfin uses.");
    await refused({ names: [".boxpilot-copy.json"] }, "BoxPilot keeps its own records");
    await refused({ names: ["a.txt", "gone.txt"] }, "gone.txt is no longer there");
    await refused({ names: ["A.TXT"] }, "A.TXT is no longer there");
  });

  it("takes only plain names in a folder on the drive", async () => {
    drive = await driveOnDisk({ "a.txt": "x", "films/x": "" });
    await writeFile(path.join(drive.root, "mnt", "outside.txt"), "x");
    for (const request of [{ names: [".."] }, { names: ["."] }, { names: [""] }, { names: ["../outside.txt"] }, { names: ["films/x"] }, { names: ["a\0b"] }, { names: [7] }, { names: [] }, { names: ["a.txt", "a.txt"] }, { names: Array.from({ length: 201 }, (_, index) => `${index}`) },
      { folder: "..", names: ["outside.txt"] }, { folder: "films/../..", names: ["outside.txt"] }, { folder: "/", names: ["a.txt"] }, { folder: ".boxpilot-trash", names: ["x"] }, { drive: "../media", names: ["a.txt"] }, { drive: "swap", names: ["a.txt"] }, { names: ["a.txt"], uses: undefined }]) {
      await expect(trash(request), JSON.stringify(request)).rejects.toThrow();
    }
    expect(await names()).toEqual(["a.txt", "films"]);
    expect(await readdir(path.join(drive.root, "mnt"))).toEqual(["media", "outside.txt"]);
  });

  it("does not go through a link: in the folder's path, or in place of the trash", async () => {
    drive = await driveOnDisk({ "a.txt": "x" });
    const outside = path.join(drive.root, "outside");
    await mkdir(outside); await writeFile(path.join(outside, "precious"), "x");
    await symlink(outside, drive.at("films"));
    await expect(trash({ folder: "films", names: ["precious"] })).rejects.toThrow("is a link or a file, so it was not opened");
    await symlink(outside, drive.at(".boxpilot-trash"));
    await expect(trash({ names: ["a.txt"] })).rejects.toThrow("Nothing was deleted. The drive's trash folder could not be opened");
    expect(await readdir(outside)).toEqual(["precious"]);
    expect(await there("a.txt")).toBe(true);
  });

  it("refuses a drive that is not mounted or is read-only, and stops when it disappears", async () => {
    drive = await driveOnDisk({ "a.txt": "x", "b.txt": "x", "c.txt": "x" });
    const [system, mounted] = drive.host.mounts;
    drive.host.mounts = [system];
    await expect(trash({ names: ["a.txt"] })).rejects.toThrow("Nothing is mounted at");
    drive.host.mounts = [system, mounted.replace("rw,", "ro,")];
    await expect(trash({ names: ["a.txt"] })).rejects.toThrow("is mounted read-only");
    drive.host.mounts = [system, mounted];
    // Gone after the first item: the mount table is read before each one.
    const run = async (binary, args) => { const answer = await drive.run(binary, args); if (await there(".boxpilot-trash") && (await trashIds()).length) drive.host.mounts = [system]; return answer; };
    await expect(trash({ names: ["a.txt", "b.txt", "c.txt"] }, { run })).rejects.toThrow(/is no longer mounted, so this stopped\. 2 items had been moved to the trash: a\.txt and b\.txt\./);
    expect(await names()).toEqual([".boxpilot-trash", "c.txt"]);
  });

  it("says so when the count was not finished", async () => {
    drive = await driveOnDisk({ "films/a": "x", "films/b": "x" });
    const result = await trash({ names: ["films"] }, { measureMs: 0 });
    expect(result).toMatchObject({ finished: false, moved: [{ name: "films", finished: false }] });
  });
});

describe.skipIf(onWindows)("putting deleted files back", () => {
  it("puts each item where it was, and takes the empty trash away", async () => {
    drive = await driveOnDisk({ "films/old/a.mkv": "one", "films/b.mkv": "two", "c.txt": "three" });
    await symlink("c.txt", drive.at("films/short"));
    const first = await trash({ folder: "films", names: ["old", "b.mkv", "short"] });
    const second = await trash({ names: ["c.txt"] });
    const ids = [...first.moved, ...second.moved].map((item) => item.id);
    const result = await restore(ids);
    expect(result).toMatchObject({ failed: [] });
    expect(result.restored.map((item) => item.from).sort()).toEqual(["c.txt", "films/b.mkv", "films/old", "films/short"]);
    expect(await names("films")).toEqual(["b.mkv", "old", "short"]);
    expect(await readFile(drive.at("films/old/a.mkv"), "utf8")).toBe("one");
    expect(await there(".boxpilot-trash")).toBe(false);
  });

  it("never replaces what has its name now", async () => {
    drive = await driveOnDisk({ "a.txt": "old", "folder/x": "old" });
    const { moved } = await trash({ names: ["a.txt", "folder"] });
    await drive.put("a.txt", "new"); await mkdir(drive.at("folder"));
    await expect(restore(moved.map((item) => item.id))).rejects.toThrow("Nothing was put back. a.txt: there is an item with that name in its old place now; folder: there is");
    expect(await readFile(drive.at("a.txt"), "utf8")).toBe("new");
    await rm(drive.at("a.txt"));
    expect(await restore(moved.map((item) => item.id))).toMatchObject({ restored: [{ name: "a.txt" }], failed: [{ name: "folder" }], warnings: ["folder stays in the trash: there is an item with that name in its old place now."] });
    expect(await readFile(drive.at("a.txt"), "utf8")).toBe("old");
    expect(await trashIds()).toHaveLength(1);
  });

  it("makes a missing folder again, but not one that is in the trash itself", async () => {
    drive = await driveOnDisk({ "films/old/a.mkv": "x", "films/old/b.mkv": "x", "music/deep/c.mp3": "x" });
    await chmod(drive.at("music"), 0o750);
    const [song] = (await trash({ folder: "music/deep", names: ["c.mp3"] })).moved;
    await rm(drive.at("music/deep"), { recursive: true });
    await restore([song.id]);
    expect((await lstat(drive.at("music/deep"))).mode & 0o777).toBe(0o750);
    const [film] = (await trash({ folder: "films/old", names: ["a.mkv"] })).moved;
    const [folder] = (await trash({ names: ["films"] })).moved;
    await expect(restore([film.id])).rejects.toThrow("a.mkv: the folder it was in, films, is in the trash too. Put that back first");
    // Chosen together, the folder goes first whatever the order they are named in.
    expect(await restore([film.id, folder.id])).toMatchObject({ restored: [{ from: "films" }, { from: "films/old/a.mkv" }], failed: [] });
    expect(await names("films/old")).toEqual(["a.mkv", "b.mkv"]);
  });

  it("does not believe a record that names a place outside the drive or in BoxPilot's folders", async () => {
    drive = await driveOnDisk({ "boxpilot-local-mirror/": "" });
    const put = async (id, from, name = "evil") => { await drive.put(`.boxpilot-trash/${id}/files/${name}`); await drive.put(`.boxpilot-trash/${id}/record.json`, JSON.stringify({ from, kind: "file" })); };
    await put("20261230T100000Z-00000001", "../evil");
    await put("20261230T100000Z-00000002", "/etc/cron.d/evil");
    await put("20261230T100000Z-00000003", "boxpilot-local-mirror/evil");
    await put("20261230T100000Z-00000004", ".boxpilot-trash/evil");
    await put("20261230T100000Z-00000005", "elsewhere/other");
    await mkdir(path.join(drive.root, "outside"));
    await symlink(path.join(drive.root, "outside"), drive.at("out"));
    await put("20261230T100000Z-00000006", "out/evil");
    await expect(restore([1, 2, 3, 4, 5, 6].map((index) => `20261230T100000Z-0000000${index}`))).rejects.toThrow("Nothing was put back");
    expect(await readdir(path.join(drive.root, "outside"))).toEqual([]);
    expect(await names("boxpilot-local-mirror")).toEqual([]);
    expect(await readdir(path.join(drive.root, "mnt"))).toEqual(["media"]);
  });

  it("takes only the ids the trash gives out", async () => {
    drive = await driveOnDisk({ "a.txt": "x" });
    for (const ids of [[], ["../a.txt"], ["20261230T100000Z-0000000G"], [7], "all"]) await expect(restore(ids)).rejects.toThrow("Choose the items in the trash");
    await expect(restore(["20261230T100000Z-00000001"])).rejects.toThrow("The trash on this drive is empty");
  });
});

describe.skipIf(onWindows)("emptying the trash", () => {
  it("deletes the named items for good, and only those", async () => {
    drive = await driveOnDisk({ "films/deep/er/a": "x".repeat(20_000), "films/b": "x", "later.txt": "x", "stays.txt": "x" });
    await link(drive.at("stays.txt"), drive.at("films/second-name"));
    const { moved: [films] } = await trash({ names: ["films"] });
    const { moved: [later] } = await trash({ names: ["later.txt"] });
    const lines = [];
    const result = await empty([films.id], { log: (line) => lines.push(line) });
    expect(result).toMatchObject({ deleted: [films.id], failed: [], files: 3, finished: true });
    expect(result.bytes).toBeGreaterThanOrEqual(20_000);
    expect(lines).toContain("Deleted films from the trash");
    expect(await trashIds()).toEqual([later.id]);
    expect(await names()).toEqual([".boxpilot-trash", "stays.txt"]);
    await empty([later.id]);
    expect(await there(".boxpilot-trash")).toBe(false);
  });

  it("deletes a folder with more names than it reads at once", async () => {
    drive = await driveOnDisk({ "many/": "" });
    await Promise.all(Array.from({ length: 1_100 }, (_, index) => writeFile(drive.at(`many/${index}`), "")));
    const { moved: [many] } = await trash({ names: ["many"] });
    expect(await empty([many.id])).toMatchObject({ files: 1_100, finished: true });
    expect(await there(".boxpilot-trash")).toBe(false);
  });

  it("removes links inside an item and nothing behind them", async () => {
    drive = await driveOnDisk({ "films/a": "x", "keep/b": "x" });
    const outside = path.join(drive.root, "outside");
    await mkdir(outside); await writeFile(path.join(outside, "precious"), "x");
    await symlink(outside, drive.at("films/out")); await symlink("../keep", drive.at("films/keep")); await symlink(path.join(outside, "precious"), drive.at("films/file"));
    const { moved: [films] } = await trash({ names: ["films"] });
    await empty([films.id]);
    expect(await readdir(outside)).toEqual(["precious"]);
    expect(await names()).toEqual(["keep"]);
    expect(await names("keep")).toEqual(["b"]);
  });

  // A folder held open is used through /proc/self/fd, which only Linux has. Elsewhere its path is
  // used instead, and a swap at the right moment does lead out of it.
  it.skipIf(!onLinux)("is not led out by folders swapped for links while it deletes", async () => {
    drive = await driveOnDisk({ "films/start": "x" });
    const outside = path.join(drive.root, "outside");
    await mkdir(outside);
    for (let index = 0; index < 40; index += 1) { await writeFile(path.join(outside, `precious-${index}`), "x"); for (const name of ["one", "two", "three"]) await drive.put(`films/folder-${index}/${name}/precious-${index}`); }
    const { moved: [films] } = await trash({ names: ["films"] });
    const inTrash = drive.at(`.boxpilot-trash/${films.id}/files/films`);
    let done = false;
    const attack = (async () => {
      for (let round = 0; !done; round += 1) {
        const target = path.join(inTrash, `folder-${39 - (round % 40)}`, ["one", "two", "three"][round % 3]);
        await rename(target, `${target}-aside`).then(() => symlink(outside, target)).catch(() => {});
      }
    })();
    await empty([films.id]).catch(() => {});
    done = true;
    await attack;
    expect(await readdir(outside)).toHaveLength(40);
  });

  it("stops at its time, marks what it began, and goes on when it is run again", async () => {
    drive = await driveOnDisk(Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`films/${index}`, "x"])));
    const { moved: [films] } = await trash({ names: ["films"] });
    let time = 0;
    const result = await empty([films.id], { clock: () => (time += 10) }, { budgetMs: 400 });
    expect(result).toMatchObject({ deleted: [], finished: false, warnings: ["The time for this ran out before the trash was empty. Empty it again to go on with the rest."] });
    expect(result.files).toBeGreaterThan(0);
    await expect(restore([films.id])).rejects.toThrow("films: part of it is already deleted for good");
    expect(await empty([films.id])).toMatchObject({ deleted: [films.id], finished: true });
    expect(await there(".boxpilot-trash")).toBe(false);
  });

  it("stops when the drive is no longer mounted", async () => {
    drive = await driveOnDisk(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`films/${index}`, "x"])));
    const { moved: [films] } = await trash({ names: ["films"] });
    const [system] = drive.host.mounts;
    let looks = 0;
    const run = async (binary, args) => { if (binary.endsWith("findmnt") && (looks += 1) > 4) drive.host.mounts = [system]; return drive.run(binary, args); };
    await expect(empty([films.id], { run, checkEveryMs: 0 })).rejects.toThrow(/is no longer mounted, so this stopped\. \d+ files? (was|were) deleted .* The rest is still in the drive's trash\./);
    expect((await names(`.boxpilot-trash/${films.id}/files/films`)).length).toBeGreaterThan(0);
  });

  // Root ignores a folder's mode, so this one says nothing when the tests run as root.
  it.skipIf(process.getuid?.() === 0)("goes on past what it cannot delete, and says what stayed", async () => {
    drive = await driveOnDisk({ "films/locked/a": "x", "films/open/b": "x", "other.txt": "x" });
    const { moved } = await trash({ names: ["films", "other.txt"] });
    const locked = drive.at(`.boxpilot-trash/${moved[0].id}/files/films/locked`);
    await chmod(locked, 0o500);
    const result = await empty(moved.map((item) => item.id));
    await chmod(locked, 0o700);
    expect(result).toMatchObject({ deleted: [moved[1].id], files: 2, finished: false, failed: [{ name: "films" }] });
    expect(result.warnings.join("\n")).toMatch(/films is still in the trash: 1 of its files or folders could not be deleted\.\n.*locked\/a: the drive refused it/);
    expect(await there(`.boxpilot-trash/${moved[0].id}/files/films/open`)).toBe(false);
  });
});
