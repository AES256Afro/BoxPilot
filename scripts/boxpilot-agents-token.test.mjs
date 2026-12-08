import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onWindows } from "../test/platform.mjs";
import { handOverRunnerKey } from "./boxpilot-agents-token.mjs";

/*
 * The runner's key is handed over by root (M62), read from a folder the web service owns. A web
 * service taken over controls what is at that name, so every test here plants something there.
 */

const key = "k".repeat(43);
let root, state, run, source, target, asked;
const as = (uid, gid, read) => { asked.push([uid, gid]); return read(); };
const handOver = (overrides = {}) => handOverRunnerKey({ source, stateDirectory: state, target, as, ...overrides });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "bp-agents-key-"));
  state = path.join(root, "boxpilot");
  run = path.join(root, "run");
  source = path.join(state, "agents", "runner.token");
  target = path.join(run, "runner-token");
  asked = [];
  await mkdir(path.join(state, "agents"), { recursive: true });
  await mkdir(run);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

// Modes, owners, links and pipes: needs a POSIX filesystem.
describe.skipIf(onWindows)("handing the runner its key", () => {
  it("reads the key as the owner of the web service's folder and writes it 0400 for the runner's folder's owner", async () => {
    await writeFile(source, `${key}\n`, { mode: 0o600 });
    await handOver();
    const folder = await stat(state);
    expect(asked).toEqual([[folder.uid, folder.gid]]);
    expect(await readFile(target, "utf8")).toBe(`${key}\n`);
    const written = await lstat(target);
    expect(written.mode & 0o777).toBe(0o400);
    expect(written.uid).toBe((await stat(run)).uid);
  });

  it("refuses a link at the key's name, even to a file that holds a key", async () => {
    const elsewhere = path.join(root, "shadow");
    await writeFile(elsewhere, `${key}\n`);
    await symlink(elsewhere, source);
    await expect(handOver()).rejects.toMatchObject({ code: "ELOOP" });
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a pipe without waiting on it, and anything larger than a key", async () => {
    execFileSync("mkfifo", [source]);
    await expect(handOver()).rejects.toThrow(/not a regular file/);
    await rm(source);
    await writeFile(source, "a".repeat(300));
    await expect(handOver()).rejects.toThrow(/larger than a runner key/);
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses what is not in a key's shape", async () => {
    for (const text of ["short", "root:$6$salt$hash:19000:0:99999:7:::", `${key} ${key}`, "", `${"é".repeat(30)}`]) {
      await writeFile(source, text);
      await expect(handOver(), JSON.stringify(text)).rejects.toThrow(/does not hold a runner key/);
    }
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a link in place of the web service's folder or the runner's", async () => {
    await writeFile(source, `${key}\n`);
    const linkedState = path.join(root, "linked-state");
    await symlink(state, linkedState);
    await expect(handOver({ stateDirectory: linkedState })).rejects.toThrow(/is not a folder/);
    const linkedRun = path.join(root, "linked-run");
    await symlink(run, linkedRun);
    await expect(handOver({ target: path.join(linkedRun, "runner-token") })).rejects.toThrow(/is not a folder/);
    expect(asked.length).toBe(1);
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("replaces a link planted at the runner's file instead of writing through it", async () => {
    await writeFile(source, `${key}\n`);
    const victim = path.join(root, "victim");
    await writeFile(victim, "untouched\n");
    await symlink(victim, target);
    await symlink(victim, `${target}.tmp`);
    await handOver();
    expect(await readFile(victim, "utf8")).toBe("untouched\n");
    expect((await lstat(target)).isFile()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(`${key}\n`);
  });
});
