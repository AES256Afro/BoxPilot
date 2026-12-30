import { afterEach, describe, expect, it, vi } from "vitest";
import { driveOnDisk } from "../../test/drive-on-disk.mjs";
import { onLinux, onWindows } from "../../test/platform.mjs";
import { fixedRun } from "../exec.mjs";
import { mountedDrive } from "../drive-files.mjs";
import { readDrive } from "../drive-files-read.mjs";
import { laneFor } from "../helper-lanes.mjs";
import { registry } from "./index.mjs";
import { validateParameters } from "./registry.mjs";

/* The operations over the files on a drive (ADR-027): what they take, who may run them and what each hands to its root task. */

let drive;
afterEach(async () => { await drive?.remove(); drive = null; });
const operation = (id) => registry.get(id);
const problem = (id, parameters) => validateParameters(operation(id).parameters, parameters, "t");

describe("the drive file operations", () => {
  it("are reads for operators and changes for the owner, and only emptying the trash is typed", () => {
    const tiers = Object.fromEntries(["list", "measure", "trash.list", "trash", "restore", "trash.empty"].map((name) => { const { risk, minimumRole, readOnly } = operation(`storage.files.${name}`); return [name, [risk, minimumRole, Boolean(readOnly)]]; }));
    expect(tiers).toEqual({ list: ["low", "operator", true], measure: ["low", "operator", true], "trash.list": ["low", "operator", true], trash: ["medium", "owner", false], restore: ["low", "owner", false], "trash.empty": ["high", "owner", false] });
    expect(operation("storage.files.trash.empty").confirm({ drive: "share-nas" })).toBe("nas");
  });

  it("take only a drive's name, plain folder names and ids from the trash", () => {
    const id = "20261230T102030Z-0011aabb";
    expect(problem("storage.files.trash", { drive: "share-nas", folder: "films/old ones", names: ["Ä b.mkv"] })).toBeNull();
    expect(problem("storage.files.trash.empty", { drive: "media", ids: [id] })).toBeNull();
    for (const parameters of [{ drive: "/mnt/media", names: ["a"] }, { drive: "media", names: [] }, { drive: "media", names: ["a/b"] }, { drive: "media", names: [".."] }, { drive: "media", names: ["a", "a"] }, { drive: "media", names: [{}] }, { drive: "media", folder: "../x", names: ["a"] }, { drive: "media", folder: "/etc", names: ["a"] }, { drive: "media" }, { drive: "media", names: ["a"], uses: [] }]) expect(problem("storage.files.trash", parameters), JSON.stringify(parameters)).toBeTruthy();
    for (const ids of [[], ["../x"], [id, id], [5]]) expect(problem("storage.files.trash.empty", { drive: "media", ids }), JSON.stringify(ids)).toBeTruthy();
    for (const seconds of [0, 4, 111, 7.5]) expect(problem("storage.files.measure", { drive: "media", seconds })).toBeTruthy();
  });

  it("delete nothing while Docker does not say what its containers mount", async () => {
    const runUnit = { runTask: vi.fn(async () => ({ moved: [] })) };
    const apps = { inspect: async () => ({ applications: [], problems: [] }) };
    const parameters = { drive: "media", names: ["a.txt"] };
    const silent = async (binary) => (binary.endsWith("docker") ? { ok: false, timedOut: true, stdout: "", stderr: "" } : { ok: true, stdout: "", stderr: "" });
    await expect(operation("storage.files.trash").run(parameters, /** @type {any} */ ({ apps, run: silent, runUnit }))).rejects.toThrow("Docker did not answer (it took too long), so BoxPilot cannot tell which folders the apps use");
    expect(runUnit.runTask).not.toHaveBeenCalled();
    const answers = async (binary, args) => ({ ok: true, stderr: "", stdout: !binary.endsWith("docker") ? "" : args[0] === "ps" ? "c1" : JSON.stringify([{ Id: "c1", Name: "/mine", Mounts: [{ Source: "/mnt/media/x" }] }]) });
    await operation("storage.files.trash").run(parameters, /** @type {any} */ ({ apps, run: answers, runUnit }));
    expect(runUnit.runTask).toHaveBeenCalledWith("storage.files.trash", { drive: "media", folder: "", names: ["a.txt"], uses: expect.arrayContaining([{ kind: "app", by: "mine", path: "/mnt/media/x" }]) }, expect.objectContaining({ timeoutMs: 210_000 }));
  });

  it("wait for the host's work, except the emptying, which holds only its drive", () => {
    expect(laneFor("storage.files.trash", { drive: "media" })).toEqual(["host", "drive:media"]);
    expect(laneFor("storage.files.restore", { drive: "media" })).toEqual(["host", "drive:media"]);
    expect(laneFor("storage.files.trash.empty", { drive: "media" })).toEqual(["drive:media"]);
  });
});

describe("reading a drive in a process of its own", () => {
  // Nothing in the temporary folder is a mounted drive, so Linux refuses it; macOS has no such proof at all.
  it.skipIf(onWindows)("answers with what went wrong in words, never as an empty folder", async () => {
    drive = await driveOnDisk({ "a.txt": "x" });
    const found = await mountedDrive("media", drive.dependencies);
    await expect(readDrive(fixedRun, "list", { drive: found, folder: "", uses: [] }, 20_000)).rejects.toThrow(onLinux ? "is not the mounted drive, so nothing was done" : "managed on Linux only");
  });

  it("says when the drive did not answer in time or the process ended early", async () => {
    const found = { mountpoint: "/mnt/media" };
    const run = (answer) => async () => ({ ok: false, stdout: "", stderr: "", ...answer });
    await expect(readDrive(run({ timedOut: true }), "trash", { drive: found }, 10)).rejects.toThrow("/mnt/media did not answer in time");
    await expect(readDrive(run({ stderr: "spawn ENOMEM" }), "trash", { drive: found }, 10)).rejects.toThrow("/mnt/media could not be read: spawn ENOMEM");
    expect(await readDrive(run({ ok: true, stdout: "{\"result\":{\"items\":[]}}" }), "trash", { drive: found }, 10)).toEqual({ items: [] });
  });
});
