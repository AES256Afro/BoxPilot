import { access, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeNodeServer, fakeNodeSite, fakeNodeTree } from "../../test/fake-node.mjs";
import { onWindows } from "../../test/platform.mjs";
import { fixedRun } from "../exec.mjs";
import { nodeMarkerFile } from "../node-runtime.mjs";
import { checksumFor, nodeInstall, nodeRemove, nodeStage } from "./runtimes.mjs";

const servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((made) => made.remove())); });
const there = (file) => access(file).then(() => true, () => false);

/** A server, nodejs.org with these releases, and the options every task takes. */
async function setup({ server = {}, releases = [{ version: "24.24.0" }], site = {}, options = {} } = {}) {
  const made = await fakeNodeServer(server);
  servers.push(made);
  const web = await fakeNodeSite(releases, site);
  const upgrading = { value: false };
  const run = vi.fn(async (binary, args, runOptions) => {
    // The upgrade script's lock: free unless the test says an update holds it.
    if (binary === "/usr/bin/flock") return upgrading.value ? { ok: false, code: 1, stdout: "", stderr: "" } : { ok: true, code: 0, stdout: "", stderr: "" };
    return fixedRun(binary, args, runOptions);
  });
  const lockPath = path.join(made.directory, "upgrade.lock");
  await writeFile(lockPath, "pid=1 ref=v1.271.0\n");
  await mkdir(path.join(made.directory, "proc"), { recursive: true });
  return { ...made, ...web, run, upgrading, context: { run, log: vi.fn(), fetchImpl: web.fetchImpl, root: made.root, linkDirectory: made.linkDirectory, switchFile: made.switchFile, lockPath, arch: "x64", appRoot: path.join(made.directory, "boxpilot"), proc: path.join(made.directory, "proc"), freeBytes: async () => 10 * 1024 ** 3, now: () => new Date("2026-12-23T14:00:00.000Z"), ...options } };
}
/** Nothing half-made is left: no work folder, and only the folders named. */
const expectFolders = async (root, names) => expect((await readdir(root)).sort()).toEqual([...names].sort());

it("takes the checksum of the exact file, not of one that only begins the same", () => {
  const sums = `${"a".repeat(64)}  node-v24.24.0-linux-x64.tar.xz.asc\n${"b".repeat(64)}  node-v24.24.0-linux-x64.tar.xz\n`;
  expect(checksumFor(sums, "node-v24.24.0-linux-x64.tar.xz")).toBe("b".repeat(64));
  expect(checksumFor(sums, "node-v24.24.0-linux-arm64.tar.xz")).toBeNull();
});

// Real tarballs, links and modes: a POSIX filesystem with /usr/bin/tar and /bin/cp.
describe.skipIf(onWindows)("a newer Node.js for BoxPilot", () => {
  it("is put beside the one in use, with the global packages, and nothing is switched yet", async () => {
    const { context, root, linkDirectory, folder, switchFile } = await setup({ server: { globals: { "@scope/tool": { version: "1.2.3", command: "tool" }, pnpm: { version: "11.2.0", command: "pnpm" } } } });
    const result = await nodeStage({ version: "24.24.0" }, context);
    const fresh = path.join(root, "node-v24.24.0");
    expect(result).toMatchObject({ version: "24.24.0", from: "24.19.0", folder: fresh, node: path.join(folder, "bin", "node"), carried: [{ name: "@scope/tool", version: "1.2.3" }, { name: "pnpm", version: "11.2.0" }] });
    expect(await readlink(path.join(fresh, "bin", "pnpm"))).toBe("../lib/node_modules/pnpm/cli.js");
    expect(JSON.parse(await readFile(path.join(fresh, "lib", "node_modules", "@scope", "tool", "package.json"), "utf8")).version).toBe("1.2.3");
    // npm is the new Node's own.
    expect(JSON.parse(await readFile(path.join(fresh, "lib", "node_modules", "npm", "package.json"), "utf8")).version).toBe("11.21.3");
    expect(await readlink(path.join(linkDirectory, "node"))).toBe(path.join(folder, "bin", "node"));
    expect(JSON.parse(await readFile(switchFile, "utf8"))).toEqual({ state: "staged", from: { version: "24.19.0", folder }, to: { version: "24.24.0", folder: fresh }, stagedAt: "2026-12-23T14:00:00.000Z" });
    await expectFolders(root, ["node-v24.19.0", "node-v24.24.0"]);
  });

  it("keeps an npm the owner updated past the new Node's", async () => {
    const { context, root } = await setup({ server: { npm: "12.0.1" } });
    expect((await nodeStage({ version: "24.24.0" }, context)).carried).toEqual([{ name: "npm", version: "12.0.1" }]);
    expect(JSON.parse(await readFile(path.join(root, "node-v24.24.0", "lib", "node_modules", "npm", "package.json"), "utf8")).version).toBe("12.0.1");
  });

  it.each([
    ["a download that does not match its checksum", { site: { tamper: true } }, "24.24.0", /does not match its checksum/],
    ["a release nodejs.org does not have", {}, "24.99.0", /no such release/],
    ["a Node BoxPilot's code does not load on", { releases: [{ version: "24.24.0", loads: false }] }, "24.24.0", /BoxPilot does not load on Node.js 24.24.0: SyntaxError/],
    ["another line", { releases: [{ version: "26.15.1" }] }, "26.15.1", /Install Node.js 26 beside it instead/],
    ["an older release", { releases: [{ version: "24.18.0" }] }, "24.18.0", /not newer than the 24.19.0/],
    ["a full disk", { options: { freeBytes: async () => 100 * 1024 ** 2 } }, "24.24.0", /100 MB free/],
    ["a processor Node.js has no build for", { options: { arch: "riscv64" } }, "24.24.0", /this one is riscv64/],
    ["something that is not a version", {}, "24.24.0; reboot", /must look like/],
  ])("refuses %s and leaves the server as it was", async (_what, settings, version, message) => {
    const { context, root, switchFile } = await setup(settings);
    await expect(nodeStage({ version }, context)).rejects.toThrow(message);
    await expectFolders(root, ["node-v24.19.0"]);
    expect(await there(switchFile)).toBe(false);
  });

  it("does not start while a BoxPilot update is running, and says which", async () => {
    const { context, upgrading, asked } = await setup();
    upgrading.value = true;
    await expect(nodeStage({ version: "24.24.0" }, context)).rejects.toThrow(/A BoxPilot update is running \(.*v1\.271\.0/);
    expect(asked).toEqual([]);
  });

  it("replaces a folder it unpacked before, never one somebody else put there", async () => {
    const { context, root } = await setup();
    const place = path.join(root, "node-v24.24.0");
    await fakeNodeTree(place, { version: "24.24.0" });
    await writeFile(path.join(place, "mine"), "keep");
    await expect(nodeStage({ version: "24.24.0" }, context)).rejects.toThrow(/BoxPilot did not put it there/);
    expect(await there(path.join(place, "mine"))).toBe(true);
    await writeFile(path.join(place, nodeMarkerFile), "{}");
    await nodeStage({ version: "24.24.0" }, context);
    expect(await there(path.join(place, "mine"))).toBe(false);
  });
});

describe.skipIf(onWindows)("a Node.js line beside BoxPilot's", () => {
  const releases = [{ version: "26.15.1" }, { version: "26.16.0" }];

  it("answers as node26, npm26 and npx26, and BoxPilot's own link does not move", async () => {
    const { context, root, linkDirectory, folder } = await setup({ releases });
    const result = await nodeInstall({ version: "26.15.1" }, context);
    expect(result).toMatchObject({ version: "26.15.1", line: 26, from: null, commands: ["node26", "npm26", "npx26"] });
    expect((await fixedRun(path.join(linkDirectory, "node26"), ["--version"])).stdout.trim()).toBe("v26.15.1");
    // npm's own first line asks for "node", which would be BoxPilot's: the wrapper puts 26 first.
    expect(await readFile(path.join(linkDirectory, "npm26"), "utf8")).toContain(`PATH="${root}/node26/bin:$PATH"`);
    expect(await readlink(path.join(linkDirectory, "node"))).toBe(path.join(folder, "bin", "node"));
  });

  it("moves to a newer release with its global packages, keeping the one before", async () => {
    const { context, root, linkDirectory } = await setup({ releases });
    await nodeInstall({ version: "26.15.1" }, context);
    const place = path.join(root, "node-v26.15.1", "lib", "node_modules", "wrangler");
    await mkdir(place);
    await writeFile(path.join(place, "package.json"), JSON.stringify({ version: "4.50.0" }));
    expect(await nodeInstall({ version: "26.16.0" }, context)).toMatchObject({ from: "26.15.1", carried: [{ name: "wrangler", version: "4.50.0" }] });
    expect((await fixedRun(path.join(linkDirectory, "node26"), ["--version"])).stdout.trim()).toBe("v26.16.0");
    await expectFolders(root, ["node-v24.19.0", "node-v26.15.1", "node-v26.16.0", "node26"]);
  });

  it("goes back to the release before when the new one does not work", async () => {
    const { context, root, linkDirectory } = await setup({ releases: [{ version: "26.15.1" }, { version: "26.16.0", npmRuns: false }] });
    await nodeInstall({ version: "26.15.1" }, context);
    await expect(nodeInstall({ version: "26.16.0" }, context)).rejects.toThrow(/npm26 does not run: npm is broken\. Node\.js 26 is back on 26\.15\.1/);
    expect((await fixedRun(path.join(linkDirectory, "node26"), ["--version"])).stdout.trim()).toBe("v26.15.1");
    await expectFolders(root, ["node-v24.19.0", "node-v26.15.1", "node26"]);
  });

  it("leaves nothing of a first install that does not work", async () => {
    const { context, root, linkDirectory } = await setup({ releases: [{ version: "26.15.1", npmRuns: false }] });
    await expect(nodeInstall({ version: "26.15.1" }, context)).rejects.toThrow(/It was removed again/);
    await expectFolders(root, ["node-v24.19.0"]);
    expect((await readdir(linkDirectory)).sort()).toEqual(["node", "npm", "npx"]);
  });

  it("refuses BoxPilot's own line and a command name that is somebody else's", async () => {
    const { context, root, linkDirectory } = await setup({ releases });
    await expect(nodeInstall({ version: "24.24.0" }, context)).rejects.toThrow(/line BoxPilot runs on/);
    await writeFile(path.join(linkDirectory, "npm26"), "#!/bin/sh\necho mine\n");
    await expect(nodeInstall({ version: "26.15.1" }, context)).rejects.toThrow(/npm26 is already there and is not BoxPilot's/);
    await expectFolders(root, ["node-v24.19.0"]);
  });

  it("is removed with its commands and every release of it, unless something runs on it", async () => {
    const { context, root, linkDirectory, directory } = await setup({ releases });
    await nodeInstall({ version: "26.15.1" }, context);
    await nodeInstall({ version: "26.16.0" }, context);
    const process = path.join(directory, "proc", "4242");
    await mkdir(process);
    const { realpath, rm } = await import("node:fs/promises");
    await symlink(path.join(await realpath(path.join(root, "node-v26.15.1")), "bin", "node"), path.join(process, "exe"));
    await expect(nodeRemove({ line: 26 }, context)).rejects.toThrow(/process 4242/);
    expect(await there(path.join(root, "node-v26.16.0"))).toBe(true);
    await rm(process, { recursive: true });
    expect(await nodeRemove({ line: 26 }, context)).toEqual({ line: 26, removed: ["26.16.0", "26.15.1"] });
    await expectFolders(root, ["node-v24.19.0"]);
    expect((await readdir(linkDirectory)).sort()).toEqual(["node", "npm", "npx"]);
    await expect(nodeRemove({ line: 24 }, context)).rejects.toThrow(/BoxPilot runs on Node.js 24/);
    await expect(nodeRemove({ line: 22 }, context)).rejects.toThrow(/not installed by BoxPilot/);
  });
});
