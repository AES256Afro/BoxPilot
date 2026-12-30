import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { driveOnDisk } from "../test/drive-on-disk.mjs";
import { onLinux, onWindows } from "../test/platform.mjs";
import { eachOf, foldersInUse, keptPlaces, listFolder, listTrash, measureItems, mountedDrive, openDrive, partsOf, refusal } from "./drive-files.mjs";

/*
 * What the page reads of a drive, and what it says is not deleted from there (ADR-027). The folders
 * are real, in a temporary folder; the host's mounts and containers are made up.
 */

let drive;
afterEach(async () => { await drive?.remove(); drive = null; });
const found = () => mountedDrive("media", drive.dependencies);
const list = async (folder = "", uses = []) => listFolder(await found(), folder, { uses, files: drive.files, prove: drive.dependencies.prove });
const app = (by, relative) => ({ kind: "app", by, path: drive.at(relative) });

describe("a folder's name", () => {
  it("is the plain names that lead to it", () => {
    expect(partsOf("films/old ones")).toEqual(["films", "old ones"]);
    expect(partsOf("")).toEqual([]);
    for (const folder of ["..", "films/..", "films/../..", "/films", "films/", "films//old", ".", "films/./old", "a\0b", `${"a/".repeat(100)}a`, "x".repeat(256)]) expect(() => partsOf(folder), JSON.stringify(folder)).toThrow();
  });
});

// Holding a folder open needs O_DIRECTORY and O_NOFOLLOW, which Windows does not have.
describe.skipIf(onWindows)("a drive that is mounted", () => {
  it("is found by its entry in fstab and the host's mounts", async () => {
    drive = await driveOnDisk();
    expect(await found()).toMatchObject({ name: "media", mountpoint: drive.mountpoint, source: "/dev/sdb1", majMin: "8:17", readOnly: false });
    await expect(mountedDrive("other", drive.dependencies)).rejects.toThrow("BoxPilot does not manage a drive named other");
    await expect(mountedDrive("media", { ...drive.dependencies, isEntry: () => false })).rejects.toThrow("does not manage");
  });

  it("is refused when nothing is mounted, when it does not answer and when it is the system disk", async () => {
    drive = await driveOnDisk({ "left-behind.txt": "on the system disk" });
    const [system, mounted] = drive.host.mounts;
    drive.host.mounts = [system];
    await expect(found()).rejects.toThrow("Nothing is mounted at");
    drive.host.mounts = [system, `${drive.mountpoint} autofs 0:50 / rw systemd-1`];
    await expect(found()).rejects.toThrow("Nothing is mounted at");
    drive.host.mounts = [system, mounted];
    drive.host.stat = { ok: false, timedOut: true, stdout: "", stderr: "" };
    await expect(found()).rejects.toThrow("did not answer within 40 seconds");
    drive.host.stat = { ok: true, stdout: "1", stderr: "" };
    drive.host.mounts = [system, `${drive.mountpoint} ext4 8:2 /data rw /dev/sda2[/data]`];
    await expect(found()).rejects.toThrow("part of the system disk");
  });

  // /proc/self/mountinfo is Linux's; the temporary folder is on the system disk there.
  it.skipIf(!onLinux)("is not taken for the drive when the folder is on the disk beneath it", async () => {
    drive = await driveOnDisk({ "left-behind.txt": "on the system disk" });
    await expect(openDrive(await found())).rejects.toThrow("is not the mounted drive, so nothing was done");
  });
});

describe.skipIf(onWindows)("listing a folder", () => {
  it("has the folders first, then the largest files, and leaves the trash out", async () => {
    drive = await driveOnDisk({ "small.txt": "x", "large.bin": "x".repeat(40_000), "films/a.mkv": "x", ".boxpilot-trash/20261230T100000Z-0011aabb/files/gone.txt": "x" });
    await symlink("/etc", drive.at("etc-link"));
    const read = await list();
    expect(read.entries.map((entry) => [entry.name, entry.kind])).toEqual([["films", "folder"], ["large.bin", "file"], ["small.txt", "file"], ["etc-link", "link"]]);
    expect(read.entries[0].bytes).toBeNull();
    expect(read.entries[1].bytes).toBeGreaterThanOrEqual(40_000);
    expect(read).toMatchObject({ folder: "", left: 0, more: false, finished: true, blocked: null, drive: { name: "media", readOnly: false } });
    expect(read.drive.freeBytes).toBeGreaterThan(0);
  });

  it("never opens a link, a file or a name the folder does not list", async () => {
    drive = await driveOnDisk({ "films/a.mkv": "x" });
    await mkdir(path.join(drive.root, "secret"));
    await symlink(path.join(drive.root, "secret"), drive.at("films/out"));
    await expect(list("films/out")).rejects.toThrow("is a link or a file, so it was not opened");
    await expect(list("films/a.mkv")).rejects.toThrow("is a link or a file, so it was not opened");
    // On a drive that ignores case (this Mac's, exFAT, most NAS boxes) FILMS would open films.
    await expect(list("FILMS")).rejects.toThrow("is not there");
    await expect(list("../secret")).rejects.toThrow("not the name of an item");
    await expect(list(".boxpilot-trash")).rejects.toThrow("BoxPilot keeps its own records");
  });

  it("says why an item stays: backups, records, apps, shares, machines and other mounts", async () => {
    drive = await driveOnDisk({ "boxpilot-local-mirror/x": "", "restic-vm/x": "", ".boxpilot-copy.json": "{}", "lost+found/": "", "media/films/a": "", "media/music/b": "", "vms/lab.qcow2": "", "shared/c": "", "usb/": "", "free/d": "" });
    drive.host.mounts.push(`${drive.at("usb")} vfat 8:33 / rw /dev/sdc1`, `${path.join(drive.root, "srv")} ext4 8:17 /free/d rw /dev/sdb1[/free/d]`);
    const uses = [app("Jellyfin", "media/films"), app("Radarr", "media/films"), { kind: "vm", by: "lab", path: drive.at("vms/lab.qcow2") }, { kind: "share", by: "Family", path: drive.at("shared") }, { kind: "app", by: "File Browser", path: path.dirname(drive.mountpoint) }];
    const words = async (folder) => Object.fromEntries((await list(folder, uses)).entries.map((entry) => [entry.name, entry.blocked?.words ?? null]));
    expect(await words("")).toEqual({
      "boxpilot-local-mirror": "BoxPilot keeps its backups here. Delete old ones on the Backups page.",
      "restic-vm": "BoxPilot keeps its backups here. Delete old ones on the Backups page.",
      ".boxpilot-copy.json": "BoxPilot keeps its own records of this drive here.",
      "lost+found": "The filesystem keeps this folder for repairs.",
      media: "It holds media/films, which Jellyfin and Radarr use.",
      vms: "It holds vms/lab.qcow2, a disk of the virtual machine lab.",
      shared: "It is shared on your network (Family). Stop sharing it first, under Storage, File sharing.",
      usb: `It is mounted at ${drive.at("usb")}.`,
      free: `It holds free/d, which is mounted at ${path.join(drive.root, "srv")}.`,
    });
    expect(await words("media")).toEqual({ films: "Jellyfin and Radarr use this.", music: null });
    expect(await words("media/films")).toEqual({ a: "It is in media/films, which Jellyfin and Radarr use." });
    expect((await list("media/films", uses)).blocked?.words).toBe("Jellyfin and Radarr use this.");
    // What is in a shared folder is what the share is for changing.
    expect(await words("shared")).toEqual({ c: null });
    expect((await list("shared", uses)).blocked).toBeNull();
    expect((await list("boxpilot-local-mirror", uses)).blocked?.by).toBe("backups");
    expect(await words("boxpilot-local-mirror")).toEqual({ x: "BoxPilot keeps its backups here. Delete old ones on the Backups page." });
  });
});

describe("what is kept, by its place on the drive", () => {
  const share = (source, target, majMin) => ({ target, fstype: "cifs", majMin, root: "/", options: ["rw"], source });
  const files = { realpath: async (target) => (target === "/srv/media" ? "/mnt/nas/library" : target) };
  const nas = { mountpoint: "/mnt/nas", majMin: "0:60", root: "/", source: "//nas/alex", table: [
    { target: "/", fstype: "ext4", majMin: "8:2", root: "/", options: ["rw"], source: "/dev/sda2" }, share("//nas/alex", "/mnt/nas", "0:60"), share("//NAS/alex/Box-Backup", "/mnt/boxpilot/backup", "0:61"), share("//nas/other", "/mnt/other", "0:62"),
  ] };

  it("follows a link on the system disk onto the drive, and a second share of the same folder", async () => {
    const places = await keptPlaces(/** @type {any} */ (nas), [{ kind: "app", by: "Plex", path: "/srv/media" }, { kind: "app", by: "Kopia", path: "/mnt/other/x" }, { kind: "app", by: "Duplicati", path: "/mnt" }], { files });
    expect(places).toEqual([{ kind: "app", by: "Plex", parts: ["library"] }, { kind: "mount", by: "/mnt/boxpilot/backup", parts: ["Box-Backup"] }]);
    expect(refusal(["Box-Backup"], places)?.words).toBe("It is mounted at /mnt/boxpilot/backup.");
    // A drive that ignores case has one folder under both spellings.
    expect(refusal(["LIBRARY"], places)?.words).toBe("Plex uses this.");
    expect(refusal(["Boxpilot-Local-Mirror", "x"], places)?.by).toBe("backups");
    expect(refusal(["librarian"], places)).toBeNull();
    expect(refusal([], places)?.words).toBe("This is the drive itself.");
  });
});

describe.skipIf(onWindows)("which folders are in use", () => {
  const apps = { inspect: async () => ({ problems: [], applications: [{ id: "jellyfin", name: "Jellyfin", installed: true, state: { values: { volumes: { media: "/mnt/media/films/" } } } }, { id: "plex", name: "Plex", installed: false, state: { values: { volumes: { media: "/mnt/media/old" } } } }] }) };

  it("comes from the apps, every container, the shares and the virtual machines", async () => {
    drive = await driveOnDisk();
    drive.host.containers = [{ name: "jellyfin", sources: ["/mnt/media/films"] }, { name: "my-own", sources: ["/mnt/media/own", "volume-name"] }];
    drive.etc["/etc/samba/smb.conf"] = "[global]\n[Family]\npath = /mnt/media/family\n";
    drive.etc["/etc/exports.d/boxpilot.exports"] = "\"/mnt/media/nfs\" 100.64.0.0/10(ro)\n";
    drive.etc["/etc/libvirt/qemu/lab.xml"] = "<disk><source file='/mnt/media/vms/a&amp;b.qcow2'/></disk>";
    expect(await foldersInUse({ apps, run: drive.run, files: drive.files })).toEqual([
      { kind: "app", by: "Jellyfin", path: "/mnt/media/films" }, { kind: "app", by: "Jellyfin", path: "/mnt/media/films" }, { kind: "app", by: "my-own", path: "/mnt/media/own" },
      { kind: "share", by: "Family", path: "/mnt/media/family" }, { kind: "share", by: "NFS", path: "/mnt/media/nfs" }, { kind: "vm", by: "lab", path: "/mnt/media/vms/a&b.qcow2" },
    ]);
  });

  it("is an error when Docker or the apps do not answer, never an empty list", async () => {
    drive = await driveOnDisk();
    const use = (from) => foldersInUse({ apps: from, run: drive.run, files: drive.files });
    await expect(use({ inspect: async () => { throw new Error("no"); } })).rejects.toThrow("The installed apps could not be read");
    await expect(use({ inspect: async () => ({ applications: [], problems: [{ errors: ["The application directory could not be read, so installed state is unknown"] }] }) })).rejects.toThrow("could not be read");
    drive.host.docker = { ok: false, timedOut: true, stdout: "", stderr: "" };
    await expect(use({ inspect: async () => ({ applications: [] }) })).rejects.toThrow("Docker did not answer (it took too long)");
    // No Docker at all is an answer, unless BoxPilot has an app installed in it.
    drive.host.docker = { ok: false, stdout: "", stderr: "spawn docker ENOENT" };
    expect(await use({ inspect: async () => ({ applications: [] }) })).toEqual([]);
    await expect(use(apps)).rejects.toThrow("Docker did not answer");
  });
});

describe.skipIf(onWindows)("measuring", () => {
  const measured = async (request, clock) => measureItems(await found(), request, { uses: [app("Jellyfin", "films")], files: drive.files, prove: drive.dependencies.prove, ...(clock ? { clock } : {}) });

  it("adds up every folder in a folder, without following links", async () => {
    drive = await driveOnDisk({ "films/a": "x".repeat(20_000), "films/deep/er/b": "x".repeat(20_000), "music/c": "x", "top.bin": "x" });
    await writeFile(path.join(drive.root, "outside"), "x".repeat(900_000));
    await symlink(path.join(drive.root, "outside"), drive.at("music/link"));
    await symlink(drive.root, drive.at("music/up"));
    const { items, folder } = await measured({ folder: "" });
    expect(folder).toBe("");
    const by = Object.fromEntries(items.map((item) => [item.name, item]));
    expect(Object.keys(by).sort()).toEqual(["films", "music"]);
    expect(by.films).toMatchObject({ files: 2, finished: true, blocked: { words: "Jellyfin uses this." } });
    expect(by.films.bytes).toBeGreaterThanOrEqual(40_000);
    expect(by.music).toMatchObject({ files: 1, finished: true, blocked: null });
    expect(by.music.bytes).toBeLessThan(100_000);
  });

  it("says what is in the way of deleting a named item, and what is a drive's copy", async () => {
    drive = await driveOnDisk({ "nas-folder/boxpilot-local-mirror/x": "", "copy/.boxpilot-copy.json": "{\"copyOf\":\"archive\"}", "file.txt": "x" });
    const { items } = await measured({ folder: "", names: ["nas-folder", "copy", "file.txt", "gone"] });
    expect(items.map((item) => [item.name, item.kind, item.blocked?.by ?? null, item.copyOf])).toEqual([["nas-folder", "folder", "backups", null], ["copy", "folder", null, "archive"], ["file.txt", "file", null, null], ["gone", null, "gone", null]]);
  });

  it("stops at its time and says the count is not finished", async () => {
    drive = await driveOnDisk(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`films/${index}`, "x"])));
    let time = 0;
    const { items } = await measured({ folder: "", names: ["films"], seconds: 5 }, () => (time += 100));
    expect(items[0].finished).toBe(false);
    expect(items[0].files).toBeGreaterThan(0);
    expect(items[0].files).toBeLessThan(200);
  });
});

describe.skipIf(onWindows)("the trash", () => {
  it("lists each item with where it was, and doubts a record that does not fit", async () => {
    drive = await driveOnDisk();
    const put = async (id, record, name = "old.mkv", file = "record.json") => { await drive.put(`.boxpilot-trash/${id}/files/${name}`); if (record !== null) await drive.put(`.boxpilot-trash/${id}/${file}`, typeof record === "string" ? record : JSON.stringify(record)); };
    await put("20261230T100000Z-00000001", { from: "films/old.mkv", kind: "file", bytes: 4096, files: 1, finished: true });
    await put("20261230T100001Z-00000002", { from: "../../etc/old.mkv", kind: "file" });
    await put("20261230T100002Z-00000003", { from: "films/another.mkv", kind: "file", bytes: -5 });
    await put("20261230T100003Z-00000004", "not json");
    await put("20261230T100004Z-00000005", { from: "films/old.mkv", kind: "file" }, "old.mkv", "record-emptying.json");
    await drive.put(".boxpilot-trash/20261230T100005Z-00000006/record.json", "{}");
    await drive.put(".boxpilot-trash/put here by hand/x");
    const { items } = await listTrash(await found(), { prove: drive.dependencies.prove });
    expect(items.map((item) => [item.id.at(-1), item.from, item.bytes, item.partly])).toEqual([["5", "films/old.mkv", null, true], ["4", null, null, false], ["3", null, null, false], ["2", null, null, false], ["1", "films/old.mkv", 4096, false]]);
    expect(items.at(-1)).toMatchObject({ name: "old.mkv", kind: "file", files: 1, finished: true, deletedAt: "2026-12-30T10:00:00Z" });
  });

  it("is empty on a drive without one, and refused when it is a link", async () => {
    drive = await driveOnDisk({ "elsewhere/20261230T100000Z-00000001/files/a": "" });
    expect((await listTrash(await found(), { prove: drive.dependencies.prove })).items).toEqual([]);
    await symlink("elsewhere", drive.at(".boxpilot-trash"));
    await expect(listTrash(await found(), { prove: drive.dependencies.prove })).rejects.toThrow("is a link or a file");
    await rename(drive.at(".boxpilot-trash"), drive.at("moved"));
  });
});

describe("work done several at a time", () => {
  it("ends with its error only when no call is still running", async () => {
    let running = 0; let started = 0;
    await expect(eachOf([1, 2, 3, 4, 5, 6, 7, 8], async (item) => {
      started += 1; running += 1;
      await new Promise((resolve) => { setTimeout(resolve, item === 1 ? 1 : 15); });
      running -= 1;
      if (item === 1) throw new Error("first");
    }, 4)).rejects.toThrow("first");
    expect(running).toBe(0);
    expect(started).toBe(4);
  });
});
