import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeNodeServer, fakeNodeTree } from "../test/fake-node.mjs";
import { onWindows } from "../test/platform.mjs";
import { boxpilotNode, compareNodeVersions, globalPackages, nodeFolders, nodeMarkerFile, parseNodeVersion, readNodeSwitch, sideLines, versionOfNodePath } from "./node-runtime.mjs";

const servers = [];
const server = async (options) => { const made = await fakeNodeServer(options); servers.push(made); return made; };
afterEach(async () => { await Promise.all(servers.splice(0).map((made) => made.remove())); });

describe("Node.js versions", () => {
  it("compares releases as numbers, and never calls what it cannot read equal", () => {
    expect(compareNodeVersions("24.9.0", "24.19.0")).toBe(-1);
    expect(compareNodeVersions("v24.24.0", "24.24.0")).toBe(0);
    expect(compareNodeVersions("26.0.0", "24.24.0")).toBe(1);
    expect(compareNodeVersions("27.0.0-alpha.0.5.0", "26.0.0")).toBeNull();
    expect(compareNodeVersions(null, "26.0.0")).toBeNull();
    expect(parseNodeVersion("24.19")).toBeNull();
  });

  it("reads the version from a path only when the folder is the installer's", () => {
    expect(versionOfNodePath("/opt/node-v24.19.0/bin/node", "/opt")).toBe("24.19.0");
    expect(versionOfNodePath("/usr/bin/node", "/opt")).toBeNull();
    expect(versionOfNodePath("/opt/node-v24.19.0-old/bin/node", "/opt")).toBeNull();
  });
});

// Real links and folders: a POSIX filesystem.
describe.skipIf(onWindows)("Node.js on the server", () => {
  it("finds the Node BoxPilot runs on, its global packages and the lines beside it", async () => {
    const made = await server({ globals: { "@scope/tool": { version: "1.2.3", command: "tool" }, pnpm: { version: "11.2.0", command: "pnpm" } } });
    await fakeNodeTree(path.join(made.root, "node-v26.15.1"), { version: "26.15.1" });
    await writeFile(path.join(made.root, "node-v26.15.1", nodeMarkerFile), JSON.stringify({ version: "26.15.1", installedAt: "2026-12-23T10:00:00.000Z" }));
    await symlink("node-v26.15.1", path.join(made.root, "node26"));
    // A link that says one line and leads to another is somebody's own, and is not listed.
    await symlink("node-v26.15.1", path.join(made.root, "node22"));
    expect(await boxpilotNode(made)).toMatchObject({ version: "24.19.0", folder: made.folder, managed: true, problem: null });
    expect(await globalPackages(made.folder)).toEqual([{ name: "@scope/tool", version: "1.2.3" }, { name: "npm", version: "11.17.0" }, { name: "pnpm", version: "11.2.0" }]);
    expect(await sideLines(made)).toEqual([{ line: 26, version: "26.15.1", folder: path.join(made.root, "node-v26.15.1") }]);
    expect((await nodeFolders(made)).map(({ version, byBoxPilot }) => [version, byBoxPilot])).toEqual([["26.15.1", true], ["24.19.0", false]]);
  });

  it("does not claim a Node that was installed another way, or a link that leads nowhere", async () => {
    const made = await server();
    const own = path.join(made.directory, "usr");
    await mkdir(own);
    await writeFile(path.join(own, "node"), "");
    await rm(path.join(made.linkDirectory, "node"));
    await symlink(path.join(own, "node"), path.join(made.linkDirectory, "node"));
    expect(await boxpilotNode(made)).toMatchObject({ managed: false, version: null, problem: expect.stringContaining("did not put there") });
    await rm(path.join(own, "node"));
    expect(await boxpilotNode(made)).toMatchObject({ managed: false, path: null, problem: expect.stringContaining("does not lead to a Node.js") });
  });

  it("reads no switch from a record that is missing or damaged", async () => {
    const made = await server();
    expect(await readNodeSwitch({ file: made.switchFile })).toBeNull();
    await writeFile(made.switchFile, "{ half");
    expect(await readNodeSwitch({ file: made.switchFile })).toBeNull();
  });
});
