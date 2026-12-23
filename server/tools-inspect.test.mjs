import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onWindows } from "../test/platform.mjs";
import { inspectTools, peopleFrom, pipxTools, readComposerFile } from "./tools-inspect.mjs";

let directory;
beforeEach(async () => { directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-tools-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function tool(folder, name, main, python = "Python 3.14.4") {
  await mkdir(path.join(folder, "venvs", name), { recursive: true });
  if (main) await writeFile(path.join(folder, "venvs", name, "pipx_metadata.json"), JSON.stringify({ main_package: { package: name, package_or_url: name, pinned: false, apps: [name], ...main }, python_version: python }));
}
const answers = (stdout = "") => async (binary) => ({ ok: true, code: 0, stdout: binary.endsWith("dpkg-query") ? stdout : "pipx:\n  Installed: (none)\n  Candidate: 1.8.0-1\n", stderr: "" });

describe("reading Composer and the pipx tools", () => {
  it("knows people and root from the accounts of services", () => {
    const passwd = "root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1::/usr/sbin:/usr/sbin/nologin\nalex:x:1000:1000::/home/alex/:/bin/bash\npostgres:x:112:112::/var/lib/postgresql:/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\n";
    expect(peopleFrom(passwd)).toEqual([{ name: "root", uid: 0, home: "/root" }, { name: "alex", uid: 1000, home: "/home/alex" }]);
  });

  // Links and modes as Ubuntu has them.
  it.skipIf(onWindows)("reads Composer's version from its file, without running it", async () => {
    const file = path.join(directory, "composer");
    expect(await readComposerFile(file)).toBeNull();
    await writeFile(file, "#!/usr/bin/env php\n<?php ... const VERSION = '2.11.4';\u0000\u0001");
    expect(await readComposerFile(file)).toEqual({ path: file, version: "2.11.4", problem: null });
    await writeFile(file, "#!/bin/sh\nexec docker run composer\n");
    expect((await readComposerFile(file)).problem).toContain("is not a released Composer");
    await symlink(file, path.join(directory, "linked"));
    expect((await readComposerFile(path.join(directory, "linked"))).problem).toContain("is a link");
  });

  it.skipIf(onWindows)("reads each tool pipx has, and says which did not come from PyPI", async () => {
    await tool(directory, "cowsay", { package_version: "6.0", package_or_url: "cowsay==6.0" });
    await tool(directory, "mine", { package_version: "0.1", package_or_url: "git+https://git.example/mine.git" });
    await tool(directory, "black_23", { package: "black", package_version: "23.1.0", package_or_url: "black[d]", pinned: true, apps: ["black", "../../bin/sh"] });
    await tool(directory, "half-made", null);
    // A link where the record should be is not followed: this is read as root.
    await tool(directory, "linked", null);
    await writeFile(path.join(directory, "elsewhere.json"), JSON.stringify({ main_package: { package: "x", package_version: "9" } }));
    await symlink(path.join(directory, "elsewhere.json"), path.join(directory, "venvs", "linked", "pipx_metadata.json"));
    const tools = Object.fromEntries((await pipxTools(directory)).map((entry) => [entry.venv, entry]));
    expect(tools.cowsay).toMatchObject({ name: "cowsay", version: "6.0", python: "3.14.4", fromPypi: true, pinned: false, apps: ["cowsay"] });
    expect(tools.mine.fromPypi).toBe(false);
    expect(tools.black_23).toMatchObject({ name: "black", pinned: true, fromPypi: true, apps: ["black"] });
    expect(tools["half-made"]).toMatchObject({ version: null, fromPypi: false });
    expect(tools.linked.version).toBeNull();
  });

  it.skipIf(onWindows)("puts them together by owner, with what Ubuntu offers", async () => {
    const home = path.join(directory, "alex");
    await tool(path.join(home, ".local", "share", "pipx"), "cowsay", { package_version: "6.0" });
    await writeFile(path.join(directory, "passwd"), `alex:x:1000:1000::${home}:/bin/bash\n`);
    const read = await inspectTools({ run: answers("composer\tinstall ok installed\t2.9.5-1\n"), passwd: path.join(directory, "passwd"), composer: path.join(directory, "composer"), shared: path.join(directory, "shared") });
    expect(read.composer).toMatchObject({ own: null, ubuntu: { version: "2.9.5-1", upstream: "2.9.5" } });
    expect(read.pipx.ubuntu).toMatchObject({ version: null, candidate: "1.8.0-1" });
    expect(read.pipx.owners).toEqual([{ owner: "alex", tools: [expect.objectContaining({ venv: "cowsay", version: "6.0" })] }]);
    expect(read.problems).toEqual([]);
  });
});
