import { describe, expect, it, vi } from "vitest";
import { copyRecordName, exclusionFor, parseItemized, parseRsyncErrors, parseTransferStats, planDriveSwap, setAsideName, storageCopyDrive, storageSwapDrive, unreadableListName } from "./drive-copy.mjs";

const oldUuid = "1A2B-3C4D";
const newUuid = "5e6f7a8b-0000-4000-8000-000000000001";
const fstab = [
  "# /etc/fstab: static file system information.",
  "UUID=0f1e2d3c-0000-4000-8000-00000000000a / ext4 errors=remount-ro 0 1",
  "# boxpilot:media",
  `UUID=${oldUuid} /mnt/media exfat defaults,nofail,uid=1000,gid=1000,x-systemd.before=docker.service 0 0`,
  "# boxpilot:spare",
  `UUID=${newUuid}\t/mnt/spare  ext4\tdefaults,nofail,x-systemd.before=docker.service\t0 2`,
  "",
].join("\n");
const devices = {
  [`UUID=${oldUuid}`]: { source: "/dev/sdb1", fstype: "exfat", majMin: "8:17" },
  [`UUID=${newUuid}`]: { source: "/dev/sdc1", fstype: "ext4", majMin: "8:33" },
};
const TiB = 2 ** 40;
const budgetMs = 6 * 60 * 60_000;

/**
 * A server with two drives BoxPilot manages: /mnt/media, exFAT on a failing /dev/sdb, and /mnt/spare,
 * ext4 on /dev/sdc. `run` answers findmnt, lsblk, blkid, df, docker, mount, umount, systemctl and
 * rsync; rsync's answers come from `rsync`, one handler per call. `files` keeps everything in memory.
 */
function copyHost({ mounted = ["/mnt/media", "/mnt/spare"], tree = {}, rsync = [], containers = [], used = 3 * TiB, free = 14 * TiB, rsyncInstalled = true, sameDisk = false, deadSource = false, mountAs = {}, umountBusy = [] } = {}) {
  const store = new Map([["/etc/fstab", fstab]]);
  const folders = new Set(["/mnt", "/mnt/media", "/mnt/spare"]);
  const links = new Set();
  for (const [where, what] of Object.entries(tree)) {
    if (what === "dir") folders.add(where);
    else if (what === "link") links.add(where);
    else store.set(where, what);
  }
  if (rsyncInstalled) store.set("/usr/bin/rsync", "");
  const mounts = new Map();
  const entryAt = (mountpoint) => store.get("/etc/fstab").split("\n").map((line) => line.trim().split(/\s+/)).find((fields) => fields[1] === mountpoint);
  const mountFromFstab = (mountpoint) => {
    const entry = entryAt(mountpoint);
    if (!entry) return false;
    const device = mountAs[mountpoint] ?? devices[entry[0]];
    if (!device) return false;
    mounts.set(mountpoint, { ...device, options: "rw,relatime" });
    folders.add(mountpoint);
    return true;
  };
  for (const mountpoint of mounted) mountFromFstab(mountpoint);
  const running = new Map(containers.map((container) => [container.name, { ...container, running: true }]));
  const handlers = [...rsync];
  const calls = [];
  const written = [];
  const scratch = [];
  const rsyncCalls = [];
  const ok = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
  const fail = (stderr = "", code = 1) => ({ ok: false, code, stdout: "", stderr });
  const run = vi.fn(async (binary, args, options = {}) => {
    const name = binary.split("/").pop();
    calls.push(`${name} ${args.join(" ")}`);
    if (name === "findmnt") {
      if (args.includes("--verify")) return ok("Success, no errors or warnings detected");
      if (args.includes("--mountpoint")) {
        const mount = mounts.get(args.at(-1));
        return mount ? ok(`${mount.source} ${mount.fstype} ${mount.majMin} ${mount.options}`) : fail("", 1);
      }
      return ok([...mounts].map(([target, mount]) => `${target} ${mount.fstype} ${mount.majMin} ${mount.options} ${mount.source}`).join("\n"));
    }
    if (name === "lsblk") {
      const device = args.at(-1);
      const disk = sameDisk ? "/dev/sdb" : device.replace(/\d+$/, "");
      return ok(`${device} part\n${disk} disk`);
    }
    if (name === "blkid") {
      const device = devices[`UUID=${args[1]}`];
      return device ? ok(device.source) : fail("", 2);
    }
    if (name === "df") return ok(`${args[0] === "--output=used" ? "Used" : "Avail"}\n${args[0] === "--output=used" ? used : free}`);
    if (name === "docker") {
      if (args[0] === "ps") return ok([...running.values()].filter((container) => container.running).map((container) => container.name).join("\n"));
      if (args[0] === "inspect") return ok(args.slice(3).map((id) => `/${id}\t${running.get(id).binds.join("\t")}\t`).join("\n"));
      if (args[0] === "stop") { running.get(args[1]).running = false; return ok(args[1]); }
      if (args[0] === "start") { running.get(args[1]).running = true; return ok(args[1]); }
    }
    if (name === "mount") {
      const rest = args.slice(2);
      if (rest[0] === "-o") {
        const mount = mounts.get(rest[2]);
        if (mount) mount.options = rest[1].startsWith("remount,ro") ? "ro,relatime" : "rw,relatime";
        return ok();
      }
      return mountFromFstab(rest[0]) ? ok() : fail(`mount: ${rest[0]}: special device does not exist.`, 32);
    }
    if (name === "umount") {
      const mountpoint = args.at(-1);
      if (umountBusy.includes(mountpoint)) return fail(`umount: ${mountpoint}: target is busy.`, 32);
      mounts.delete(mountpoint);
      return ok();
    }
    if (name === "systemctl") return ok();
    if (name === "rsync") {
      rsyncCalls.push(args);
      const handler = handlers.shift();
      return handler ? handler(args, options, host) : ok();
    }
    throw new Error(`unexpected ${name} ${args.join(" ")}`);
  });
  const missing = (file) => Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  const files = {
    readFile: async (file) => { if (!store.has(file)) throw missing(file); return store.get(file); },
    // The failing disk stops answering; whatever is mounted at its folder later reads.
    readable: async (folder) => !(deadSource && mounts.get(folder)?.source === "/dev/sdb1") && folders.has(folder),
    entries: async (folder) => {
      if (!folders.has(folder)) return null;
      const children = [...store.keys(), ...folders, ...links].filter((entry) => entry.startsWith(`${folder}/`) && !entry.slice(folder.length + 1).includes("/"));
      return [...new Set(children.map((entry) => entry.slice(folder.length + 1)))].sort();
    },
    lstat: async (file) => {
      if (links.has(file)) return { isSymbolicLink: () => true, isDirectory: () => false };
      if (folders.has(file)) return { isSymbolicLink: () => false, isDirectory: () => true };
      if (store.has(file)) return { isSymbolicLink: () => false, isDirectory: () => false };
      throw missing(file);
    },
    exists: async (file) => store.has(file) || folders.has(file) || links.has(file),
    read: async (file) => store.get(file) ?? null,
    write: async (file, text) => { store.set(file, text); written.push(file); },
    remove: async (file) => { store.delete(file); },
    makeFolder: async (base, relative) => { let current = base; for (const part of relative.split("/")) { current = `${current}/${part}`; folders.add(current); } },
    mountpoint: async (folder) => { folders.add(folder); },
    scratch: async (fileName, data) => { const entry = { file: `/tmp/boxpilot-copy-1/${fileName}`, data, removed: false }; scratch.push(entry); return { file: entry.file, remove: async () => { entry.removed = true; } }; },
    writeFile: async (file, data, { flag } = {}) => {
      if (flag === "wx" && store.has(file)) throw Object.assign(new Error(`EEXIST: ${file}`), { code: "EEXIST" });
      store.set(file, data); written.push(file);
    },
    rename: async (from, to) => { store.set(to, store.get(from)); store.delete(from); },
    unlink: async (file) => { store.delete(file); },
  };
  const log = vi.fn();
  const park = vi.fn(async ({ name }) => ({ removed: true, name, safeToUnplug: true }));
  const host = { run, files, log, park, calls, written, scratch, rsyncCalls, store, mounts, running, folders };
  host.options = { run, files, log, elapsed: () => 0, clock: () => 0, now: () => new Date("2026-12-19T22:00:00Z"), sleep: async () => {} };
  return host;
}

const record = (fields = {}) => `${JSON.stringify({ copyOf: "media", source: `UUID=${oldUuid}`, startedAt: "2026-12-18T22:00:00.000Z", updatedAt: "2026-12-18T23:00:00.000Z", copied: true, verified: "sizes", differing: 0, unreadable: 0, ...fields }, null, 2)}\n`;
const recordAt = (host, folder = "/mnt/spare") => JSON.parse(host.store.get(`${folder}/${copyRecordName}`));
const say = (options, lines) => { for (const [line, stream = "stderr"] of lines) options.onLine(line, stream); };
const copy = (host, parameters = {}, extra = {}) => storageCopyDrive({ from: "media", to: "spare", budgetMs, ...parameters }, { ...host.options, ...extra });

describe("reading what rsync says", () => {
  it("names each file the sender could not read, relative to the drive, from rsync 3.1 and 3.2 alike", () => {
    const { unreadable, notWritten, noSpace } = parseRsyncErrors([
      'rsync: [sender] read errors mapping "/mnt/media/./Movies/Big Film (2019).mkv": Input/output error (5)',
      'rsync: send_files failed to open "/mnt/media/Photos/2014/IMG_0001.JPG": Input/output error (5)',
      'rsync: [sender] opendir "/mnt/media/Music/Old" failed: Input/output error (5)',
      'rsync: [sender] readlink_stat("/mnt/media/notes/today.txt") failed: Input/output error (5)',
      "WARNING: Movies/Big Film (2019).mkv failed verification -- update discarded (will try again).",
      "ERROR: Movies/Big Film (2019).mkv failed verification -- update discarded.",
      "ERROR: Shows/Pilot.mkv failed verification -- update discarded.",
      'rsync: [sender] link_stat "/mnt/media/gone.txt" failed: No such file or directory (2)',
      // Not on the drive: a folder beside it, and a name that climbs out of it.
      'rsync: [sender] read errors mapping "/mnt/media-other/x.mkv": Input/output error (5)',
      'rsync: [sender] read errors mapping "/mnt/media/../../etc/shadow": Input/output error (5)',
      "ERROR: ../outside.mkv failed verification -- update discarded.",
      "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338) [sender=3.2.7]",
    ], { sourceRoot: "/mnt/media", destinationRoot: "/mnt/spare" });
    expect([...unreadable.keys()].sort()).toEqual(["Movies/Big Film (2019).mkv", "Music/Old/", "Photos/2014/IMG_0001.JPG", "Shows/Pilot.mkv", "notes/today.txt"]);
    expect(unreadable.get("Photos/2014/IMG_0001.JPG")).toBe("Input/output error (5)");
    expect(notWritten).toEqual([]);
    expect(noSpace).toBe(false);
  });

  it("tells a destination that could not be written, and one that filled up, from an unreadable source", () => {
    const parsed = parseRsyncErrors([
      'rsync: [receiver] mkstemp "/mnt/spare/Docs/.a:b.txt.Xy12Ab" failed: Invalid argument (22)',
      'rsync: [receiver] write failed on "/mnt/spare/Movies/Long.mkv": No space left on device (28)',
    ], { sourceRoot: "/mnt/media", destinationRoot: "/mnt/spare" });
    expect(parsed.unreadable.size).toBe(0);
    expect(parsed.notWritten.map((entry) => entry.path)).toEqual(["Docs/.a:b.txt.Xy12Ab", "Movies/Long.mkv"]);
    expect(parsed.noSpace).toBe(true);
  });

  it("anchors a name to the top of the copy, escaping wildcards only where rsync reads them", () => {
    expect(exclusionFor("Movies/Big Film (2019).mkv")).toBe("/Movies/Big Film (2019).mkv");
    expect(exclusionFor("Music/Old/")).toBe("/Music/Old/");
    // With a wildcard in it a pattern is matched as one, and a backslash escapes.
    expect(exclusionFor("Shows/[2019] Pilot*.mkv")).toBe("/Shows/\\[2019] Pilot\\*.mkv");
    expect(exclusionFor("odd\\name?.txt")).toBe("/odd\\\\name\\?.txt");
    expect(exclusionFor("odd\\name.txt")).toBe("/odd\\name.txt");
  });

  it("counts what a dry run would still send, and leaves out changes of attributes only", () => {
    expect(parseItemized([
      ">f+++++++++ Movies/New.mkv",
      ">f.st...... Photos/edited.jpg",
      "cd+++++++++ Music/New Album/",
      ".d..t...... Music/",
      "cL+++++++++ latest -> Movies/New.mkv",
      "hf+++++++++ copy.mkv => Movies/New.mkv",
      "skipping non-regular file \"latest\"",
    ])).toEqual(["Movies/New.mkv", "Photos/edited.jpg", "Music/New Album/", "latest", "copy.mkv"]);
  });

  it("reads how much a run sent from --stats", () => {
    expect(parseTransferStats(["Number of files: 12,345 (reg: 12,000, dir: 345)", "Number of regular files transferred: 1,234", "Total file size: 3,100,000,000,000 bytes", "Total transferred file size: 98,765,432,100 bytes"])).toEqual({ files: 1234, bytes: 98765432100 });
    expect(parseTransferStats([])).toEqual({ files: null, bytes: null });
  });
});

describe("copying a drive onto another", () => {
  it("copies onto an empty drive, writes down whose copy it is, and compares the two", async () => {
    let now = 0;
    const host = copyHost({ rsync: [
      (_args, options) => {
        for (const at of [0, 10_000, 70_000]) { now = at; options.onLine(`  1,000,000,000  ${at / 1000}%  100.00MB/s  0:00:10 (xfr#1, to-chk=10/20)`, "stdout"); }
        say(options, [["Number of regular files transferred: 20", "stdout"], ["Total transferred file size: 3,000,000 bytes", "stdout"]]);
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    ] });
    const result = await copy(host, {}, { clock: () => now });
    expect(host.rsyncCalls[0]).toEqual(["-aH", "--numeric-ids", "--chmod=D755,F644", "--modify-window=1", "--one-file-system", "-8", "--exclude=/lost+found/", `--exclude=/${copyRecordName}`, `--exclude=/${unreadableListName}`, "--no-inc-recursive", "--info=progress2,stats2", "/mnt/media/", "/mnt/spare/"]);
    expect(host.rsyncCalls[1]).toEqual(["-aH", "--numeric-ids", "--chmod=D755,F644", "--modify-window=1", "--one-file-system", "-8", "--exclude=/lost+found/", `--exclude=/${copyRecordName}`, `--exclude=/${unreadableListName}`, "--dry-run", "--itemize-changes", "/mnt/media/", "/mnt/spare/"]);
    expect(result).toMatchObject({ copied: true, continued: false, transferred: { files: 20, bytes: 3_000_000 }, unreadable: { count: 0, list: null }, compared: { mode: "sizes", finished: true, differing: 0 }, canSwap: true });
    expect(result.warnings).toBeUndefined();
    expect(recordAt(host)).toMatchObject({ copyOf: "media", source: `UUID=${oldUuid}`, copied: true, verified: "sizes", differing: 0, unreadable: 0 });
    // The running total goes into the log once a minute, not once a second.
    expect(host.log.mock.calls.filter(([line]) => /%\s+100\.00MB\/s/.test(line)).map(([line]) => line)).toEqual([
      "1,000,000,000  0%  100.00MB/s  0:00:10 (xfr#1, to-chk=10/20)",
      "1,000,000,000  70%  100.00MB/s  0:00:10 (xfr#1, to-chk=10/20)",
    ]);
  });

  it("brings along what an earlier swap set aside on the drive, which may be the only copy", async () => {
    const host = copyHost({ tree: { [`/mnt/media/${setAsideName}`]: "dir" } });
    await copy(host);
    expect(host.rsyncCalls.length).toBeGreaterThan(0);
    for (const args of host.rsyncCalls) expect(args.join(" ")).not.toContain(setAsideName);
  });

  it("lists every file it could not read and goes on, then leaves those out of the comparison", async () => {
    const host = copyHost({ rsync: [
      (_args, options) => {
        say(options, [
          ['rsync: [sender] read errors mapping "/mnt/media/Movies/Big Film (2019).mkv": Input/output error (5)'],
          ["ERROR: Movies/Big Film (2019).mkv failed verification -- update discarded."],
          ['rsync: [sender] opendir "/mnt/media/Shows/[old]" failed: Input/output error (5)'],
        ]);
        return { ok: false, code: 23, stdout: "", stderr: "rsync error: some files/attrs were not transferred (see previous errors) (code 23)" };
      },
    ] });
    const result = await copy(host);
    expect(result.unreadable).toEqual({ count: 2, names: ["Movies/Big Film (2019).mkv", "Shows/[old]/"], list: `/mnt/spare/${unreadableListName}` });
    expect(host.store.get(`/mnt/spare/${unreadableListName}`)).toBe("Movies/Big Film (2019).mkv\nShows/[old]/\n");
    expect(host.rsyncCalls[1]).toEqual(expect.arrayContaining(["--from0", "--exclude-from=/tmp/boxpilot-copy-1/exclude"]));
    expect(host.scratch).toEqual([{ file: "/tmp/boxpilot-copy-1/exclude", data: "/Movies/Big Film (2019).mkv\0/Shows/\\[old]/\0", removed: true }]);
    expect(result.warnings[0]).toBe(`2 files could not be read from /mnt/media and are not on the copy: Movies/Big Film (2019).mkv, Shows/[old]/. All are listed in /mnt/spare/${unreadableListName}. Run the copy again with "Try them again" to read them once more.`);
    expect(recordAt(host)).toMatchObject({ copied: true, verified: "sizes", unreadable: 2 });
    expect(result.canSwap).toBe(true);
  });

  it("continues its own copy, leaving out what it could not read before", async () => {
    const host = copyHost({ tree: { "/mnt/spare/Movies": "dir", [`/mnt/spare/${copyRecordName}`]: record({ copied: false, verified: null, unreadable: 1 }), [`/mnt/spare/${unreadableListName}`]: "Movies/Big Film (2019).mkv\n" } });
    const result = await copy(host);
    expect(result).toMatchObject({ continued: true, unreadable: { count: 1, names: ["Movies/Big Film (2019).mkv"] }, compared: { finished: true } });
    // No room asked for again: the copy is already there.
    expect(host.calls.filter((call) => call.startsWith("df"))).toEqual([]);
    expect(host.rsyncCalls[0]).toEqual(expect.arrayContaining(["--from0", "--exclude-from=/tmp/boxpilot-copy-1/exclude"]));
    expect(host.scratch[0].data).toBe("/Movies/Big Film (2019).mkv\0");
    expect(recordAt(host)).toMatchObject({ startedAt: "2026-12-18T22:00:00.000Z", copied: true });
    expect(host.log).toHaveBeenCalledWith('Leaving out 1 file that could not be read before; run the copy with "try them again" to read them once more', "stdout");
  });

  it("reads them once more when asked, and drops the list when they all came over", async () => {
    const host = copyHost({ tree: { [`/mnt/spare/${copyRecordName}`]: record({ unreadable: 1 }), [`/mnt/spare/${unreadableListName}`]: "Movies/Big Film (2019).mkv\n" } });
    const result = await copy(host, { retryUnreadable: true });
    expect(host.rsyncCalls[0]).not.toContain("--from0");
    expect(result.unreadable.count).toBe(0);
    expect(host.store.has(`/mnt/spare/${unreadableListName}`)).toBe(false);
  });

  it("compares contents when asked, and says which files differ", async () => {
    const host = copyHost({ rsync: [
      () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
      (_args, options) => { say(options, [[">f..t...... Photos/edited.jpg", "stdout"], [">f+++++++++ Photos/new.jpg", "stdout"]]); return { ok: true, code: 0, stdout: "", stderr: "" }; },
    ] });
    const result = await copy(host, { verify: "contents" });
    expect(host.rsyncCalls[1]).toContain("--checksum");
    expect(result.compared).toEqual({ mode: "contents", finished: true, differing: 2, names: ["Photos/edited.jpg", "Photos/new.jpg"] });
    expect(result.warnings).toEqual(["2 files on the copy differ from /mnt/media, most likely changed while it was copied: Photos/edited.jpg, Photos/new.jpg. Run the copy again to bring them over; putting the copy in place does that too, with the apps stopped."]);
    expect(recordAt(host)).toMatchObject({ verified: "contents", differing: 2 });
  });

  it("goes into a new folder on a drive that holds other things, and does not offer that one to be swapped in", async () => {
    const host = copyHost({ tree: { "/mnt/spare/Other": "dir" } });
    const result = await copy(host, { folder: "from-media/2026" });
    expect(host.folders.has("/mnt/spare/from-media/2026")).toBe(true);
    expect(host.rsyncCalls[0].at(-1)).toBe("/mnt/spare/from-media/2026/");
    expect(recordAt(host, "/mnt/spare/from-media/2026")).toMatchObject({ copyOf: "media", copied: true });
    expect(result).toMatchObject({ destination: "/mnt/spare/from-media/2026", canSwap: false });
  });

  it("says what a copy onto exFAT cannot hold: owners, permissions and links", async () => {
    const host = copyHost({ rsync: [(_args, options) => { say(options, [['skipping non-regular file "app/current.db"', "stdout"]]); return { ok: true, code: 0, stdout: "", stderr: "" }; }] });
    host.mounts.set("/mnt/media", { ...host.mounts.get("/mnt/media"), fstype: "ext4" });
    host.mounts.set("/mnt/spare", { ...host.mounts.get("/mnt/spare"), fstype: "exfat" });
    expect((await copy(host)).warnings).toEqual([expect.stringMatching(/\/mnt\/spare is exfat, which keeps no owners, permissions or links: 1 link or special file could not be copied\./)]);
  });

  it("stops at its time limit, keeps what it copied and says to run it again", async () => {
    const host = copyHost({ rsync: [() => ({ ok: false, code: 20, timedOut: true, stdout: "", stderr: "timed out after 21480000 ms" })] });
    await expect(copy(host)).rejects.toThrow("The copy stopped at its time limit. Run it again to go on. Everything copied so far is kept, and the next run continues where this one stopped.");
    expect(recordAt(host)).toMatchObject({ copied: false, verified: null });
    expect(host.rsyncCalls).toHaveLength(1);
  });

  it("gives rsync the budget less two minutes and what the checks took", async () => {
    const host = copyHost();
    await copy(host, {}, { elapsed: () => 30_000 });
    expect(host.run.mock.calls.find(([binary]) => binary.endsWith("rsync"))[2].timeout).toBe(budgetMs - 2 * 60_000 - 30_000);
  });

  it("says so when the failing drive drops off during the copy", async () => {
    const host = copyHost({ rsync: [(_args, _options, server) => { server.mounts.delete("/mnt/media"); return { ok: false, code: 23, stdout: "", stderr: "" }; }] });
    await expect(copy(host)).rejects.toThrow(/^\/mnt\/media stopped answering during the copy: its drive may have dropped off\. Mount it again under Storage, then run the copy again\. Everything copied so far is kept/);
  });

  it("says so when the destination fills up", async () => {
    const host = copyHost({ rsync: [(_args, options) => { say(options, [['rsync: [receiver] write failed on "/mnt/spare/Movies/Long.mkv": No space left on device (28)']]); return { ok: false, code: 11, stdout: "", stderr: "" }; }] });
    await expect(copy(host)).rejects.toThrow(/^\/mnt\/spare ran out of room during the copy\. Free space on it, or copy onto a larger drive\./);
  });

  it("leaves the comparison to the next run when no time is left for it", async () => {
    let spent = 0;
    const host = copyHost({ rsync: [() => { spent = budgetMs; return { ok: true, code: 0, stdout: "", stderr: "" }; }] });
    const result = await copy(host, {}, { elapsed: () => spent });
    expect(host.rsyncCalls).toHaveLength(1);
    expect(result).toMatchObject({ compared: { finished: false }, canSwap: false });
    expect(recordAt(host)).toMatchObject({ copied: true, verified: null });
    expect(result.warnings).toEqual(["The comparison did not finish in the time left. Run the copy again: it skips what is already copied and goes on to compare."]);
  });

  describe("refuses, and writes nothing", () => {
    const refusals = [
      ["the same drive twice", {}, { to: "media" }, "Choose two different drives: a drive cannot be copied onto itself"],
      ["BoxPilot's backup drive", {}, { from: "boxpilot-backup" }, /^BoxPilot's backup drive is not copied this way/],
      ["a destination that holds other files", { tree: { "/mnt/spare/Holiday": "dir", "/mnt/spare/notes.txt": "x", "/mnt/spare/lost+found": "dir" } }, {}, "/mnt/spare already holds Holiday, notes.txt, so nothing was copied: a copy goes onto an empty drive or into a new folder, so that nothing there is written over. Choose another, or empty it first."],
      ["a destination holding another drive's copy", { tree: { [`/mnt/spare/${copyRecordName}`]: record({ copyOf: "photos" }) } }, {}, `/mnt/spare holds a copy of photos, so nothing was copied over it. Choose another drive or folder.`],
      ["a destination with too little room", { used: 3 * TiB, free: 2 * TiB }, {}, "/mnt/spare has 2.0 TiB free and /mnt/media holds 3.0 TiB, so nothing was copied. Copy onto a larger drive, or free space on it first."],
      ["a destination on the same disk", { sameDisk: true }, {}, "/mnt/media and /mnt/spare are on the same disk (/dev/sdb), so the copy would go when the disk does. Copy onto a drive on another disk."],
      ["a destination an app uses", { containers: [{ name: "bp-nextcloud", binds: ["/mnt/spare/cloud"] }] }, {}, "bp-nextcloud uses /mnt/spare, so nothing was copied onto it. Copy onto a drive no app uses."],
      ["without rsync", { rsyncInstalled: false }, {}, "rsync is not installed on this server, so nothing was copied. Install the rsync package under Updates, then try again."],
      ["a source that is not mounted", { mounted: ["/mnt/spare"] }, {}, "/mnt/media is not mounted, so there is nothing to copy yet. Mount it again under Storage, then try again."],
      ["a source that no longer reads", { deadSource: true }, {}, /^\/mnt\/media is mounted but does not read/],
      ["a destination that is not mounted", { mounted: ["/mnt/media"] }, {}, "Nothing is mounted at /mnt/spare, so nothing was copied: it would have filled the system disk. Mount the drive under Storage first."],
      ["a folder that is a link", { tree: { "/mnt/spare/from-media": "link" } }, { folder: "from-media" }, "/mnt/spare/from-media is not a plain folder, so nothing was copied"],
    ];
    it.each(refusals)("%s", async (_name, setup, parameters, message) => {
      const host = copyHost(setup);
      await expect(copy(host, parameters)).rejects.toThrow(message);
      expect(host.rsyncCalls).toEqual([]);
      expect(host.written).toEqual([]);
    });

    it("but a drive with only a new filesystem's own folders is empty", async () => {
      const host = copyHost({ tree: { "/mnt/spare/lost+found": "dir" } });
      expect(await copy(host)).toMatchObject({ copied: true });
    });

    it("an app bound above the drive (File Browser on /mnt) does not stop it", async () => {
      const host = copyHost({ containers: [{ name: "bp-filebrowser", binds: ["/mnt"] }] });
      expect(await copy(host)).toMatchObject({ copied: true });
    });
  });
});

describe("putting the copy in the drive's place", () => {
  const swapReady = (setup = {}) => copyHost({ ...setup, tree: { [`/mnt/spare/${copyRecordName}`]: record(), ...setup.tree } });
  const swap = (host, parameters = {}, extra = {}) => storageSwapDrive({ from: "media", to: "spare", keepAs: "media-old", ...parameters }, { ...host.options, park: host.park, processes: { fs: { readdir: async () => [], stat: async () => ({}) } }, ...extra });

  it("plans the swap in fstab, keeping each line's spacing and options", () => {
    const swapped = planDriveSwap(fstab, { from: "media", to: "spare", keepAs: "media-old" });
    expect(swapped.split("\n").slice(2, 6)).toEqual([
      "# boxpilot:media-old",
      `UUID=${oldUuid} /mnt/media-old exfat defaults,nofail,uid=1000,gid=1000,x-systemd.before=docker.service 0 0`,
      "# boxpilot:media",
      `UUID=${newUuid}\t/mnt/media  ext4\tdefaults,nofail,x-systemd.before=docker.service\t0 2`,
    ]);
  });

  it("brings over the last changes with the apps stopped, swaps the entries, and mounts the copy where the drive was", async () => {
    const host = swapReady({ containers: [{ name: "bp-jellyfin", binds: ["/mnt/media/Movies", "/srv/jellyfin"] }, { name: "bp-homepage", binds: ["/srv/homepage"] }] });
    const result = await swap(host);
    const at = (pattern) => host.calls.findIndex((call) => pattern.test(call));
    expect(at(/^docker stop bp-jellyfin$/)).toBeGreaterThan(-1);
    expect(host.calls).not.toContain("docker stop bp-homepage");
    expect(at(/^mount -N \/proc\/1\/ns\/mnt -o remount,ro \/mnt\/media$/)).toBeGreaterThan(at(/^docker stop/));
    expect(host.rsyncCalls[0].slice(-2)).toEqual(["/mnt/media/", "/mnt/spare/"]);
    expect(host.rsyncCalls[1]).toEqual(expect.arrayContaining(["--dry-run", "--itemize-changes"]));
    expect(at(/^umount -N \/proc\/1\/ns\/mnt \/mnt\/media$/)).toBeGreaterThan(at(/^rsync/));
    expect(host.store.get("/etc/fstab.boxpilot-20261219T220000Z")).toBe(fstab);
    expect(host.store.get("/etc/fstab")).toBe(planDriveSwap(fstab, { from: "media", to: "spare", keepAs: "media-old" }));
    expect(host.mounts.get("/mnt/media")).toMatchObject({ source: "/dev/sdc1" });
    expect(host.mounts.has("/mnt/spare")).toBe(false);
    expect(host.park).toHaveBeenCalledWith({ name: "media-old" }, expect.objectContaining({ run: host.run }));
    expect(at(/^docker start bp-jellyfin$/)).toBeGreaterThan(at(/^mount -N \/proc\/1\/ns\/mnt \/mnt\/media$/));
    expect(result).toMatchObject({ swapped: true, name: "media", mountpoint: "/mnt/media", source: "/dev/sdc1", copyWas: "spare", old: { name: "media-old", mountpoint: "/mnt/media-old", state: "asleep" }, restarted: ["bp-jellyfin"], restartFailed: [] });
    expect(result.warnings).toBeUndefined();
  });

  it("mounts the old drive under its new name when asked to", async () => {
    const host = swapReady();
    const result = await swap(host, { old: "mounted" });
    expect(host.mounts.get("/mnt/media-old")).toMatchObject({ source: "/dev/sdb1" });
    expect(result.old).toEqual({ name: "media-old", mountpoint: "/mnt/media-old", state: "mounted" });
  });

  it("swaps a copy of a drive that no longer reads without a last pass, and says what that means", async () => {
    const host = swapReady({ deadSource: true });
    const result = await swap(host);
    expect(host.rsyncCalls).toEqual([]);
    expect(result.warnings).toEqual(["/mnt/media does not read, so the copy went in as it was when it was last compared (2026-12-18T23:00:00.000Z), without a last pass. Anything written to the old drive after that is only on the old drive, and a file deleted from it while it was being copied may still be on the copy."]);
    expect(host.mounts.get("/mnt/media")).toMatchObject({ source: "/dev/sdc1" });
  });

  it("takes off the copy what is no longer on the drive, keeping it aside: a database's old log must not stay beside it", async () => {
    // Audit 2026-12-23: SQLite replayed the first copy's -wal over the newer database, and the swap said "The copy matches".
    const host = swapReady({ rsync: [(_args, _options, target) => { target.folders.add(`/mnt/spare/${setAsideName}`); return { ok: true, code: 0, stdout: "", stderr: "" }; }] });
    const result = await swap(host);
    expect(host.rsyncCalls[0]).toEqual(expect.arrayContaining(["--delete", "--backup", `--backup-dir=${setAsideName}`, `--exclude=/${setAsideName}/`]));
    expect(host.rsyncCalls[1]).toEqual(expect.arrayContaining(["--delete", "--dry-run"]));
    expect(host.rsyncCalls[1]).not.toContain("--backup");
    expect(result.warnings).toEqual([expect.stringContaining(`in /mnt/media/${setAsideName}. Delete that folder once`)]);
    const left = swapReady({ rsync: [() => ({ ok: true, code: 0, stdout: "", stderr: "" }), (_args, options) => { say(options, [["*deleting   app/app.db-wal", "stdout"]]); return { ok: true, code: 0, stdout: "", stderr: "" }; }] });
    await expect(swap(left)).rejects.toThrow("1 file still differs between /mnt/media and the copy after the last pass: app/app.db-wal.");
  });

  it("makes the pass again without the files it could not read, since rsync sets nothing aside after a failed read", async () => {
    const readError = (_args, options) => { say(options, [['rsync: [sender] read errors mapping "/mnt/media/Movies/bad.mkv": Input/output error (5)']]); return { ok: false, code: 23, stdout: "", stderr: "" }; };
    const host = swapReady({ rsync: [readError] });
    const result = await swap(host);
    expect(host.rsyncCalls).toHaveLength(3);
    expect(host.rsyncCalls[1]).toEqual(expect.arrayContaining(["--delete", "--exclude-from=/tmp/boxpilot-copy-1/exclude"]));
    expect(host.scratch.map((entry) => entry.data)).toEqual(["/Movies/bad.mkv\0", "/Movies/bad.mkv\0"]);
    expect(host.scratch.every((entry) => entry.removed)).toBe(true);
    expect(result.lastPass.unreadable).toEqual(["Movies/bad.mkv"]);
    const worse = swapReady({ rsync: [() => ({ ok: true, code: 0, stdout: "", stderr: "" }), readError] });
    await expect(swap(worse)).rejects.toThrow(/1 more file stopped reading while \/mnt\/media was compared.*Nothing was swapped/);
  });

  it("puts everything back when the old drive drops off during the last pass, rather than calling the copy a match", async () => {
    const dropped = (_args, options) => { say(options, [['rsync: [sender] opendir "/mnt/media/." failed: Input/output error (5)']]); return { ok: false, code: 23, stdout: "", stderr: "" }; };
    for (const rsync of [[dropped], [() => ({ ok: true, code: 0, stdout: "", stderr: "" }), dropped]]) {
      const host = swapReady({ containers: [{ name: "bp-jellyfin", binds: ["/mnt/media/Movies"] }], rsync });
      await expect(swap(host)).rejects.toThrow(/^\/mnt\/media stopped answering during the last pass: its drive may have dropped off\. Nothing was swapped/);
      expect(host.store.get("/etc/fstab")).toBe(fstab);
      expect(host.running.get("bp-jellyfin").running).toBe(true);
    }
  });

  it("never makes a pass from the empty folder a drive that dropped off leaves behind, and starts no app on it", async () => {
    // systemd unmounts it when the device goes: the folder reads, and holds nothing.
    const drop = (host) => host.mounts.delete("/mnt/media");
    const clean = { ok: true, code: 0, stdout: "", stderr: "" };
    const containers = [{ name: "bp-jellyfin", binds: ["/mnt/media/Movies"] }];
    const whileStopping = swapReady({ containers });
    const run = whileStopping.run;
    const stopping = vi.fn(async (binary, args, options) => { const answer = await run(binary, args, options); if (args[0] === "stop") drop(whileStopping); return answer; });
    await expect(swap(whileStopping, {}, { run: stopping })).rejects.toThrow(/^\/mnt\/media stopped answering.*Nothing was swapped.*\/mnt\/media \(its drive dropped off\), so bp-jellyfin was left stopped/);
    expect(whileStopping.rsyncCalls).toEqual([]);
    for (const rsync of [[(_args, _options, host) => { drop(host); return clean; }], [() => clean, (_args, _options, host) => { drop(host); return clean; }]]) {
      const host = swapReady({ containers, rsync });
      await expect(swap(host)).rejects.toThrow(/its drive dropped off/);
      expect(host.rsyncCalls).toHaveLength(rsync.length);
      expect(host.running.get("bp-jellyfin").running).toBe(false);
      expect(host.store.get("/etc/fstab")).toBe(fstab);
    }
    // Back under another name between two passes: not the mount the pass was started for.
    const renamed = swapReady({ rsync: [(_args, _options, host) => { host.mounts.get("/mnt/media").source = "/dev/sdd1"; return clean; }] });
    await expect(swap(renamed)).rejects.toThrow(/stopped answering during the last pass/);
  });

  it("does not put in a copy whose files were all set aside, and says where an earlier pass left some", async () => {
    const emptied = swapReady({ deadSource: true, tree: { [`/mnt/spare/${setAsideName}`]: "dir", "/mnt/spare/lost+found": "dir" }, containers: [{ name: "bp-jellyfin", binds: ["/mnt/media/Movies"] }] });
    await expect(swap(emptied)).rejects.toThrow(`/mnt/spare holds nothing but what an earlier last pass set aside, in /mnt/spare/${setAsideName}`);
    expect(emptied.calls.some((call) => call.startsWith("docker stop"))).toBe(false);
    const some = swapReady({ deadSource: true, tree: { [`/mnt/spare/${setAsideName}`]: "dir", "/mnt/spare/Movies": "dir" } });
    expect((await swap(some)).warnings.at(-1)).toContain(`in /mnt/media/${setAsideName}`);
  });

  it("holds all the last passes to one time limit, so the job ends inside its own", async () => {
    let at = 0;
    const slow = (name) => (_args, options) => { at += options.timeout; say(options, [[`rsync: [sender] read errors mapping "/mnt/media/${name}": Input/output error (5)`]]); return { ok: false, code: 23, stdout: "", stderr: "" }; };
    const timeouts = [];
    const host = swapReady({ rsync: ["a", "b", "c"].map((name) => (args, options) => { timeouts.push(options.timeout); return slow(name)(args, options); }) });
    await swap(host, {}, { clock: () => at });
    expect(timeouts.map((ms) => ms / 60_000)).toEqual([60, 20, 1]);
  });

  it("names the apps that did not start again when Docker stops answering", async () => {
    const host = swapReady({ containers: [{ name: "bp-jellyfin", binds: ["/mnt/media/Movies"] }] });
    let hung = false;
    const run = vi.fn(async (binary, args, options) => {
      if (hung && binary.endsWith("docker")) return { ok: false, code: null, stdout: "", stderr: "", timedOut: true };
      const answer = await host.run(binary, args, options);
      if (args[0] === "stop") hung = true;
      return answer;
    });
    await expect(swap(host, {}, { run })).rejects.toThrow("Docker did not say whether bp-jellyfin stopped, so the drives were left as they were. bp-jellyfin did not start again: start it under Apps.");
  });

  it("says how many files differed when a copy goes in without a last pass", async () => {
    const host = swapReady({ deadSource: true, tree: { [`/mnt/spare/${copyRecordName}`]: record({ differing: 37 }) } });
    expect((await swap(host)).warnings[0]).toMatch(/That comparison found 37 files on the copy that differed from the drive\.$/);
  });

  it("puts everything back when files still differ after the last pass", async () => {
    const host = swapReady({ containers: [{ name: "bp-jellyfin", binds: ["/mnt/media/Movies"] }], rsync: [
      () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
      (_args, options) => { say(options, [[">f.st...... Movies/changed.mkv", "stdout"]]); return { ok: true, code: 0, stdout: "", stderr: "" }; },
    ] });
    await expect(swap(host)).rejects.toThrow("1 file still differs between /mnt/media and the copy after the last pass: Movies/changed.mkv. Nothing was swapped: both drives are mounted where they were and bp-jellyfin started again.");
    expect(host.store.get("/etc/fstab")).toBe(fstab);
    expect(host.mounts.get("/mnt/media")).toMatchObject({ source: "/dev/sdb1", options: "rw,relatime" });
    expect(host.running.get("bp-jellyfin").running).toBe(true);
    expect(host.park).not.toHaveBeenCalled();
  });

  it("puts fstab and both drives back when the copy does not mount in the old place", async () => {
    const host = swapReady({ mountAs: { "/mnt/media": { source: "/dev/sdd1", fstype: "ext4", majMin: "8:49" } } });
    // The fake mounts /mnt/media from /dev/sdd1 whatever fstab says: the first mount at the start is
    // the old drive's, so it is made right before the swap.
    host.mounts.set("/mnt/media", { ...devices[`UUID=${oldUuid}`], options: "rw,relatime" });
    await expect(swap(host)).rejects.toThrow(/^The copy did not mount at \/mnt\/media: \/mnt\/media is mounted from \/dev\/sdd1, not from \/dev\/sdc1\. Nothing was swapped and fstab is as it was, but not everything is mounted as it was: \/mnt\/media/);
    expect(host.store.get("/etc/fstab")).toBe(fstab);
    expect(host.mounts.get("/mnt/spare")).toMatchObject({ source: "/dev/sdc1" });
  });

  it("puts everything back when the copy will not let go", async () => {
    const host = swapReady({ umountBusy: ["/mnt/spare"] });
    await expect(swap(host)).rejects.toThrow(/^\/mnt\/spare is still in use: umount: \/mnt\/spare: target is busy\. Nothing was swapped: both drives are mounted where they were\.$/);
    expect(host.store.get("/etc/fstab")).toBe(fstab);
    expect(host.mounts.get("/mnt/media")).toMatchObject({ source: "/dev/sdb1", options: "rw,relatime" });
  });

  describe("refuses, and changes nothing", () => {
    const refusals = [
      ["a drive with no copy on the other", { tree: { [`/mnt/spare/${copyRecordName}`]: undefined } }, {}, "/mnt/spare does not hold a copy of /mnt/media made by BoxPilot, so nothing was changed. Copy the drive onto it first."],
      ["a copy of another drive", { tree: { [`/mnt/spare/${copyRecordName}`]: record({ copyOf: "photos" }) } }, {}, "/mnt/spare does not hold a copy of /mnt/media made by BoxPilot"],
      ["a copy that has not finished", { tree: { [`/mnt/spare/${copyRecordName}`]: record({ copied: false }) } }, {}, "The copy onto /mnt/spare has not finished, so nothing was changed. Run the copy again until it finishes."],
      ["a copy that was never compared", { tree: { [`/mnt/spare/${copyRecordName}`]: record({ verified: null }) } }, {}, /^The copy onto \/mnt\/spare has not been compared with \/mnt\/media yet/],
      ["a name BoxPilot already has", {}, { keepAs: "spare" }, "spare is already one of the two drives; choose another name for the old drive"],
      ["a name with files in its folder", { tree: { "/mnt/media-old": "dir", "/mnt/media-old/x": "y" } }, {}, "/mnt/media-old is a folder with files in it; choose another name for the old drive"],
      ["the backup drive", {}, { to: "boxpilot-backup" }, "BoxPilot's backup drive is not swapped this way"],
      ["a copy an app uses", { containers: [{ name: "bp-nextcloud", binds: ["/mnt/spare/cloud"] }] }, {}, "bp-nextcloud uses /mnt/spare, and would lose it, so nothing was changed. Take the folder out of it first."],
    ];
    it.each(refusals)("%s", async (_name, setup, parameters, message) => {
      const host = swapReady(setup);
      if (setup.tree && Object.values(setup.tree).includes(undefined)) host.store.delete(`/mnt/spare/${copyRecordName}`);
      await expect(swap(host, parameters)).rejects.toThrow(message);
      expect(host.store.get("/etc/fstab")).toBe(fstab);
      expect(host.calls.filter((call) => /^(docker stop|umount|mount|rsync)/.test(call))).toEqual([]);
    });
  });
});
