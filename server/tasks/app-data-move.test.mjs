import { describe, expect, it, vi } from "vitest";
import { appDataMove } from "./app-data-move.mjs";
import { registry } from "../ops/index.mjs";

/*
 * Copying an app's folder onto another drive, as root (M64). Every input is hostile here: the source
 * comes from the app's saved settings, the drive and folder from the request, and the drive itself
 * may hold whatever someone put there. The filesystem and the commands are injected, so each case
 * shows what is refused before root writes anything, and that a failed copy is taken away only
 * when this task made its folder.
 */

const hour = 60 * 60_000;
const directory = { isDirectory: () => true, isSymbolicLink: () => false };
const link = { isDirectory: () => false, isSymbolicLink: () => true };
const plainFile = { isDirectory: () => false, isSymbolicLink: () => false };

/** A server with an app folder at /srv/media and a managed drive "big" at /mnt/big. */
function host({ entries = {}, links = {}, drive = { mountpoint: "/mnt/big", readWrite: true }, free = 10_000, listing = {}, copy = { ok: true }, contents = {}, nested = [], mount = "/dev/sdb1 ext4 8:17 rw,relatime" } = {}) {
  const made = [];
  const tree = { "/srv/media": directory, "/mnt/big": directory, ...entries };
  const files = {
    lstat: vi.fn(async (target) => { if (tree[target]) return tree[target]; throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }),
    realpath: vi.fn(async (target) => links[target] ?? target),
    readdir: vi.fn(async (target) => contents[target] ?? []),
    mkdir: vi.fn(async (target) => { made.push(target); tree[target] = directory; }),
    managedDrive: vi.fn(async (name) => { if (name !== "big") throw new Error(`${name} is not a drive BoxPilot manages`); return drive; }),
  };
  const commands = [];
  const run = vi.fn(async (binary, args, options) => {
    commands.push({ binary, args, options });
    if (binary.endsWith("/findmnt") && args.includes("TARGET")) return { ok: true, stdout: ["/", "/mnt/big", ...nested].join("\n"), stderr: "" };
    if (binary.endsWith("/findmnt")) return mount ? { ok: true, stdout: mount, stderr: "" } : { ok: false, stdout: "", stderr: "" };
    if (binary.endsWith("/find")) return { ok: true, stdout: listing[args[0]] ?? "f 10 a\0f 20 b/c\0d 4096 b\0", stderr: "" };
    if (binary.endsWith("/df")) return { ok: true, stdout: `Avail\n${free}\n`, stderr: "" };
    if (binary.endsWith("/cp")) return { stdout: "", stderr: "", ...copy };
    if (binary.endsWith("/rm")) return { ok: true, stdout: "", stderr: "" };
    return { ok: false, stdout: "", stderr: "unexpected" };
  });
  return { files, run, commands, made };
}

const ask = (overrides = {}) => ({ source: "/srv/media", drive: "big", folder: "apps/media", budgetMs: 2 * hour, ...overrides });
const move = (parameters, server, elapsed = () => 0) => appDataMove(parameters, { run: server.run, files: server.files, elapsed });
const copied = (server) => server.commands.filter((command) => command.binary.endsWith("/cp"));

describe("copying an app's data onto another drive", () => {
  it("copies into a new folder, counts both sides, and says what it copied", async () => {
    const server = host();
    expect(await move(ask(), server)).toEqual({ source: "/srv/media", destination: "/mnt/big/apps/media", files: 2, bytes: 30 });
    expect(copied(server)[0].args).toEqual(["-a", "--", "/srv/media/.", "/mnt/big/apps/media"]);
    expect(server.files.mkdir).toHaveBeenCalledWith("/mnt/big/apps/media", { recursive: true, mode: 0o755 });
    // Within the budget, leaving room for the count afterwards and for taking a failed copy away.
    expect(copied(server)[0].options.timeout).toBeLessThanOrEqual(2 * hour - 10 * 60_000);
    expect(server.commands.some((command) => command.binary.endsWith("/rm"))).toBe(false);
  });

  it("copies into an empty folder that is already there, and never removes it", async () => {
    const server = host({ entries: { "/mnt/big/apps": directory, "/mnt/big/apps/media": directory }, listing: { "/mnt/big/apps/media": "f 10 a\0" } });
    await expect(move(ask(), server)).rejects.toThrow("The copy does not match: 1 files and 10 bytes against 2 and 30");
    expect(server.commands.some((command) => command.binary.endsWith("/rm"))).toBe(false);
  });

  it("takes away a copy that does not match, and only the folder it made", async () => {
    const server = host({ entries: { "/mnt/big/apps": directory }, listing: { "/mnt/big/apps/media": "f 10 a\0" } });
    await expect(move(ask(), server)).rejects.toThrow("does not match");
    const removed = server.commands.filter((command) => command.binary.endsWith("/rm"));
    expect(removed.map((command) => command.args)).toEqual([["-rf", "--one-file-system", "--", "/mnt/big/apps/media"]]);
  });

  it("takes away a copy that stopped, and says a copy that ran out of time can be tried with more", async () => {
    const stopped = host({ copy: { ok: false, stderr: "cp: No space left on device" } });
    await expect(move(ask(), stopped)).rejects.toThrow("The copy stopped: cp: No space left on device");
    expect(stopped.commands.at(-1).args).toEqual(["-rf", "--one-file-system", "--", "/mnt/big/apps"]);
    const slow = host({ copy: { ok: false, timedOut: true, stderr: "timed out" } });
    await expect(move(ask(), slow)).rejects.toThrow("Try again with more time");
    expect(slow.commands.at(-1).binary).toMatch(/\/rm$/);
  });

  it("does not start a copy the budget has no room for", async () => {
    const server = host();
    await expect(move(ask(), server, () => 2 * hour)).rejects.toThrow("Try again with more time");
    expect(copied(server)).toEqual([]);
    await expect(move(ask({ budgetMs: 60_000 }), host())).rejects.toThrow("between ten minutes and twelve hours");
    await expect(move(ask({ budgetMs: 13 * hour }), host())).rejects.toThrow("between ten minutes and twelve hours");
    await expect(move(ask({ budgetMs: "7200000" }), host())).rejects.toThrow("between ten minutes and twelve hours");
  });

  it("refuses a drive with too little room before making anything", async () => {
    const server = host({ free: 32 });
    await expect(move(ask(), server)).rejects.toThrow("/mnt/big has 32 bytes free and the folder holds 30");
    expect(server.made).toEqual([]);
  });

  it("refuses the backup drive, a drive it does not manage, and one mounted read-only", async () => {
    await expect(move(ask({ drive: "boxpilot-backup" }), host())).rejects.toThrow("never onto the backup drive");
    await expect(move(ask({ drive: "other" }), host())).rejects.toThrow("not a drive BoxPilot manages");
    const readOnly = host({ drive: { mountpoint: "/mnt/big", readWrite: false } });
    await expect(move(ask(), readOnly)).rejects.toThrow("mounted read-only");
    expect(readOnly.made).toEqual([]);
    await expect(move(ask(), host({ mount: "/dev/sdb1 ext4 8:17 ro,relatime" }))).rejects.toThrow("mounted read-only");
    await expect(move(ask({ drive: "share-nas" }), host())).rejects.toThrow("not a network share");
  });

  it("refuses a drive that is not mounted now, whose folder is on the root disk", async () => {
    const server = host({ mount: null });
    await expect(move(ask(), server)).rejects.toThrow("Nothing is mounted at /mnt/big now");
    expect(server.made).toEqual([]);
    expect(copied(server)).toEqual([]);
  });

  it("refuses a folder name that climbs out, starts with a dot, or goes too deep", async () => {
    for (const folder of ["..", "../etc", "apps/../../etc", "/etc", ".hidden", "a/./b", "a/b/c/d/e", "a b", "a\nb", "", 7]) {
      const server = host();
      await expect(move(ask({ folder }), server)).rejects.toThrow("Name the new folder");
      expect(server.files.managedDrive).not.toHaveBeenCalled();
    }
  });

  it("refuses a source that is not a plain absolute folder, goes through a link, or is protected", async () => {
    for (const source of ["srv/media", "/srv/media/../../etc", "/srv/media/", 5]) {
      await expect(move(ask({ source }), host())).rejects.toThrow("plain absolute path");
    }
    await expect(move(ask({ source: "/srv/nothing" }), host())).rejects.toThrow("is not a folder");
    await expect(move(ask(), host({ entries: { "/srv/media": link } }))).rejects.toThrow("is not a folder");
    await expect(move(ask(), host({ links: { "/srv/media": "/home/admin" } }))).rejects.toThrow("goes through a link");
    await expect(move(ask({ source: "/etc" }), host({ entries: { "/etc": directory } }))).rejects.toThrow("protected system location");
  });

  it("refuses a copy into the source, or a source inside the copy", async () => {
    const inside = host({ drive: { mountpoint: "/srv", readWrite: true }, entries: { "/srv": directory } });
    await expect(move(ask({ folder: "media/copy" }), inside)).rejects.toThrow("cannot be inside the old one");
    const around = host({ entries: { "/mnt/big/apps/media/x": directory } });
    await expect(move(ask({ source: "/mnt/big/apps/media/x", folder: "apps/media" }), around)).rejects.toThrow("cannot be inside the old one");
  });

  it("refuses a link, or a file, planted anywhere on the way to the new folder", async () => {
    const planted = host({ entries: { "/mnt/big/apps": link } });
    await expect(move(ask(), planted)).rejects.toThrow("/mnt/big/apps is not a plain folder");
    expect(planted.made).toEqual([]);
    await expect(move(ask(), host({ entries: { "/mnt/big/apps": directory, "/mnt/big/apps/media": plainFile } }))).rejects.toThrow("is not a plain folder");
    // The drive's own mount point reached through a link: root's copy would land wherever it points.
    await expect(move(ask(), host({ links: { "/mnt/big": "/root" } }))).rejects.toThrow("/mnt/big goes through a link");
  });

  it("refuses a link put in place after the walk, and takes away the folder it made", async () => {
    const server = host({ links: { "/mnt/big/apps/media": "/etc/cron.d" } });
    await expect(move(ask(), server)).rejects.toThrow("resolves somewhere else");
    expect(copied(server)).toEqual([]);
    expect(server.commands.at(-1).args).toEqual(["-rf", "--one-file-system", "--", "/mnt/big/apps"]);
  });

  it("refuses a folder with a drive mounted inside it before it copies anything, and is not put off by a neighbor's", async () => {
    const server = host({ nested: ["/srv/media/films\\x20old", "/srv/media-other"] });
    await expect(move(ask(), server)).rejects.toThrow("/srv/media/films old is a drive mounted inside /srv/media");
    expect(copied(server)).toEqual([]);
    await expect(move(ask(), host({ nested: ["/srv/media-other"] }))).resolves.toMatchObject({ files: 2 });
  });

  it("refuses a folder that already holds files, so nothing of someone else's is mixed in or removed", async () => {
    const server = host({ entries: { "/mnt/big/apps": directory, "/mnt/big/apps/media": directory }, contents: { "/mnt/big/apps/media": ["film.mkv"] } });
    await expect(move(ask(), server)).rejects.toThrow("already holds files");
    expect(server.commands.map((command) => command.binary)).toEqual(["/usr/bin/findmnt"]);
  });
});

describe("the operation that moves it (app.data.move)", () => {
  it("hands the helper a copy bounded by the job's budget, and the task the same budget", async () => {
    const operation = registry.get("app.data.move");
    expect(operation).toMatchObject({ risk: "medium", runsRootTask: true });
    const runTask = vi.fn(async () => ({ destination: "/mnt/big/media" }));
    const moveData = vi.fn(async (_parameters, { copy }) => copy({ source: "/srv/media", drive: "big", folder: "media" }));
    await operation.run({ id: "tun", volume: "media", drive: "big", folder: "media" }, { apps: { moveData }, runUnit: { runTask }, jobLog: { path: null }, progress: () => {}, timeScale: 2 });
    const [task, spec, options] = runTask.mock.calls[0];
    expect(task).toBe("app.data-move");
    expect(spec).toEqual({ source: "/srv/media", drive: "big", folder: "media", budgetMs: options.timeoutMs });
    expect(options.timeoutMs).toBe(2 * (3 * 60 - 25) * 60_000);
  });

  it("refuses a folder name the task would refuse, before any job is staged", () => {
    const fields = registry.get("app.data.move").parameters.fields;
    expect(fields.folder.pattern.test("apps/media")).toBe(true);
    for (const folder of ["../etc", "/etc", ".x", "a/b/c/d/e"]) expect(fields.folder.pattern.test(folder)).toBe(false);
    expect(fields.drive.pattern.test("Big Drive")).toBe(false);
  });
});
