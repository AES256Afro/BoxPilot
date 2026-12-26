import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeNodeServer } from "../../test/fake-node.mjs";
import { onWindows } from "../../test/platform.mjs";
import { composerInstall, composerRemove, npmUpdate, pipxUpdate } from "./tools.mjs";

const ok = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
const no = (stderr, code = 1) => ({ ok: false, code, stdout: "", stderr });

// Links, modes and /bin/cp as Ubuntu has them.
describe.skipIf(onWindows)("updating a global npm package", () => {
  let server; let calls; let world;
  beforeEach(async () => {
    server = await fakeNodeServer({ version: "24.24.0", globals: { typescript: { version: "5.9.2", command: "tsc" }, quiet: { version: "1.0.0", command: "quiet" } } });
    calls = [];
    world = { npm: null, answers: (command) => (command.endsWith("quiet") ? no("unknown option") : ok("Version")), busy: false };
  });
  afterEach(async () => { await server.remove(); });
  const placeOf = (name) => path.join(server.folder, "lib", "node_modules", name);
  const versionOf = async (name) => JSON.parse(await readFile(path.join(placeOf(name), "package.json"), "utf8")).version;
  const run = vi.fn(async (binary, args = [], options = {}) => {
    calls.push([binary, ...args]);
    if (binary.endsWith("flock")) return world.busy ? no("") : ok();
    if (binary === "/bin/cp") { await cp(args[1], args[2], { recursive: true, verbatimSymlinks: true }); return ok(); }
    if (binary.endsWith("setpriv")) return world.answers(args.at(-2), await versionOf("typescript").catch(() => null));
    if (args.includes("install")) return world.npm ? world.npm(args.at(-1), options) : (async () => { const [name, version] = args.at(-1).split("@"); await writeFile(path.join(placeOf(name), "package.json"), JSON.stringify({ name, version })); return ok("changed 1 package"); })();
    throw new Error(`unexpected ${binary}`);
  });
  const update = (parameters = {}, more = {}) => npmUpdate({ target: "boxpilot", name: "typescript", version: "5.9.3", ...parameters }, { run, root: server.root, linkDirectory: server.linkDirectory, switchFile: server.switchFile, lockPath: "/nowhere", now: () => new Date("2026-12-23T14:10:00.000Z"), ...more });
  const leftovers = async () => (await readdir(server.folder)).filter((name) => name.startsWith("."));

  it("installs that release with no install scripts and a registry of its own choosing, and tries the command as nobody", async () => {
    expect(await update()).toMatchObject({ version: "5.9.3", from: "5.9.2", node: "24.24.0", tried: ["tsc"] });
    const npm = calls.find((call) => call.includes("install"));
    expect(npm).toEqual(expect.arrayContaining(["--ignore-scripts", "--engine-strict", "--registry=https://registry.npmjs.org/", `--prefix=${server.folder}`, "typescript@5.9.3"]));
    const options = /** @type {any} */ (run.mock.calls.find((call) => /** @type {any} */ (call[1])?.includes("install")))[2];
    expect(options.env.npm_config_userconfig).not.toBe(options.env.npm_config_globalconfig);
    expect(calls.filter(([binary]) => binary.endsWith("setpriv")).every((call) => call.includes("--reuid=65534") && call.includes("--no-new-privs"))).toBe(true);
    expect(await leftovers()).toEqual([]);
  });

  it("puts the old release and its command back when the new one does not answer", async () => {
    world.answers = (_command, version) => (version === "5.9.3" ? no("/opt/node/lib/x.js:1\nthrow\n\nSyntaxError: Unexpected token\n    at compile (node:internal/x:319:16)\n\nNode.js v24.24.0\n") : ok("Version"));
    world.npm = async () => {
      await writeFile(path.join(placeOf("typescript"), "package.json"), JSON.stringify({ name: "typescript", version: "5.9.3" }));
      await rm(path.join(server.folder, "bin", "tsc"));
      await symlink("../lib/node_modules/typescript/other.js", path.join(server.folder, "bin", "tsc"));
      return ok();
    };
    await expect(update()).rejects.toThrow("tsc answered before the update and does not on 5.9.3: SyntaxError: Unexpected token. typescript is back on 5.9.2.");
    expect(await versionOf("typescript")).toBe("5.9.2");
    expect(await readlink(path.join(server.folder, "bin", "tsc"))).toBe("../lib/node_modules/typescript/cli.js");
    expect(await leftovers()).toEqual([]);
  });

  it("puts it back when npm fails halfway, and gives npm's reason rather than its log file", async () => {
    world.npm = async () => { await rm(placeOf("typescript"), { recursive: true }); return no("npm error code ETARGET\nnpm error notarget No matching version found for typescript@5.9.3.\nnpm error A complete log of this run can be found in: /tmp/x.log"); };
    await expect(update()).rejects.toThrow("npm could not install typescript 5.9.3: No matching version found for typescript@5.9.3. typescript is back on 5.9.2.");
    expect(await versionOf("typescript")).toBe("5.9.2");
  });

  it("does not hold it against an update that a command never answered --version", async () => {
    expect(await update({ name: "quiet", version: "1.0.1" })).toMatchObject({ version: "1.0.1", tried: [] });
  });

  it("puts back what an earlier run that was cut off left aside", async () => {
    const keep = path.join(server.folder, ".boxpilot-keep-abc123");
    await mkdir(keep);
    await rename(placeOf("quiet"), path.join(keep, "package"));
    await writeFile(path.join(keep, "record.json"), JSON.stringify({ name: "quiet", links: [{ command: "quiet", target: "../lib/node_modules/quiet/cli.js" }] }));
    await update();
    expect(await versionOf("quiet")).toBe("1.0.0");
    expect(await leftovers()).toEqual([]);
  });

  it("changes nothing for an older release, a stranger, another Node.js or a linked package", async () => {
    await expect(update({ version: "5.9.2" })).rejects.toThrow(/not newer/);
    await expect(update({ name: "left-pad" })).rejects.toThrow(/not a global package/);
    await expect(update({ target: "22" })).rejects.toThrow(/Node\.js 22 is not on this server/);
    await expect(update({ name: "../../etc" })).rejects.toThrow(/Choose a global npm package/);
    await expect(update({ version: "latest" })).rejects.toThrow(/must look like/);
    await rename(placeOf("typescript"), path.join(server.directory, "work"));
    await symlink(path.join(server.directory, "work"), placeOf("typescript"));
    await expect(update()).rejects.toThrow(/linked to a folder of its own/);
    expect(calls.some((call) => call.includes("install"))).toBe(false);
  });

  it("waits for a BoxPilot update or a Node.js switch that is under way", async () => {
    world.busy = true;
    await expect(update()).rejects.toThrow(/A BoxPilot update is running/);
    world.busy = false;
    await writeFile(server.switchFile, JSON.stringify({ state: "staged", stagedAt: "2026-12-23T14:05:00.000Z" }));
    await expect(update()).rejects.toThrow(/about to move to a new Node\.js/);
    // One from this morning is not coming any more.
    await writeFile(server.switchFile, JSON.stringify({ state: "staged", stagedAt: "2026-12-23T04:30:00.000Z" }));
    expect(await update()).toMatchObject({ version: "5.9.3" });
  });
});

describe.skipIf(onWindows)("Composer", () => {
  let directory; let options;
  const phar = (version) => `#!/usr/bin/env php\n<?php const VERSION = '${version}';`;
  const site = (version, { sum } = /** @type {{ sum?: string }} */ ({})) => async (url) => (String(url).endsWith(".sha256sum")
    ? new Response(`${sum ?? createHash("sha256").update(phar(version)).digest("hex")}  composer.phar\n`) : new Response(phar(version)));
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-composer-"));
    await writeFile(path.join(directory, "php"), "", { mode: 0o755 });
    options = { composer: path.join(directory, "composer"), php: path.join(directory, "php"), ubuntuComposer: path.join(directory, "ubuntu-composer"), run: vi.fn(async (_binary, args) => ok(`Composer version ${(await readFile(args.at(-2), "utf8")).match(/'([\d.]+)'/)?.[1]} 2026-12-01`)), fetchImpl: site("2.11.4") };
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
  const there = () => readFile(options.composer, "utf8").catch(() => null);

  it("installs a checked release as a command everyone can run, updates it and removes it", async () => {
    expect(await composerInstall({ version: "2.11.4" }, options)).toMatchObject({ version: "2.11.4", from: null });
    expect((await lstat(options.composer)).mode & 0o777).toBe(0o755);
    await expect(composerInstall({ version: "2.11.4" }, options)).rejects.toThrow(/not newer/);
    expect(await composerInstall({ version: "2.12.0" }, { ...options, fetchImpl: site("2.12.0") })).toMatchObject({ from: "2.11.4" });
    expect(await composerRemove({}, options)).toEqual({ removed: "2.12.0" });
    expect(await readdir(directory)).toEqual(["php"]);
  });

  it("keeps the one in use when the new one is not what was promised or does not run", async () => {
    await writeFile(options.composer, phar("2.11.0"));
    await expect(composerInstall({ version: "2.11.4" }, { ...options, fetchImpl: site("2.11.4", { sum: "0".repeat(64) }) })).rejects.toThrow(/does not match its checksum/);
    await expect(composerInstall({ version: "2.11.4" }, { ...options, run: async () => no("PHP Fatal error: needs ext-phar") })).rejects.toThrow("Composer 2.11.4 does not run on this server's PHP: PHP Fatal error: needs ext-phar. Composer stays at 2.11.0.");
    await expect(composerInstall({ version: "2.11.4" }, { ...options, fetchImpl: async () => new Response("", { status: 404 }) })).rejects.toThrow(/answered 404/);
    expect(await there()).toBe(phar("2.11.0"));
    expect((await readdir(directory)).sort()).toEqual(["composer", "php"]);
  });

  it("leaves a Composer that is somebody else's, and asks for PHP first", async () => {
    await writeFile(options.composer, "#!/bin/sh\nexec something\n");
    await expect(composerInstall({ version: "2.11.4" }, options)).rejects.toThrow(/is not a released Composer/);
    await expect(composerRemove({}, options)).rejects.toThrow(/is not a released Composer/);
    await rm(options.composer);
    await writeFile(options.ubuntuComposer, "");
    await expect(composerInstall({ version: "2.11.4" }, options)).rejects.toThrow(/Ubuntu package/);
    await expect(composerInstall({ version: "2.11.4" }, { ...options, php: path.join(directory, "none") })).rejects.toThrow(/needs PHP/);
    expect(await there()).toBeNull();
  });
});

describe.skipIf(onWindows)("updating a pipx tool", () => {
  let directory; let home; let calls; let world; let options;
  /** What pip was given in its environment, one entry for each `pipx upgrade`. */
  let pipEnvironments;
  let venv = () => path.join(home, ".local", "share", "pipx", "venvs", "cowsay");
  const write = async (version, more = {}) => { await mkdir(venv(), { recursive: true }); await writeFile(path.join(venv(), "pipx_metadata.json"), JSON.stringify({ main_package: { package: "cowsay", package_or_url: "cowsay", package_version: version, pinned: false, apps: ["cowsay"], ...more }, python_version: "Python 3.14.4" })); };
  const installed = async () => JSON.parse(await readFile(path.join(venv(), "pipx_metadata.json"), "utf8")).main_package.package_version;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-pipx-"));
    home = path.join(directory, "alex");
    venv = () => path.join(home, ".local", "share", "pipx", "venvs", "cowsay");
    await write("6.0");
    await writeFile(path.join(directory, "passwd"), `alex:x:1000:1000::${home}:/bin/bash\npostgres:x:112:112::/var/lib/postgresql:/bin/bash\n`);
    await writeFile(path.join(directory, "pipx"), "", { mode: 0o755 });
    calls = [];
    pipEnvironments = [];
    world = { upgrade: async () => { await write("6.1"); return ok("upgraded package cowsay from 6.0 to 6.1"); }, answers: async () => ok("6") };
    const run = async (binary, args, options = {}) => {
      calls.push([binary, ...args]);
      // As a person everything is behind runuser and env; as root the command is run as it is.
      const behind = args.includes("LANG=C.UTF-8") ? args.slice(args.indexOf("LANG=C.UTF-8") + 1) : null;
      const given = behind ? behind.filter((word) => /^[A-Z_]+=/.test(word)) : Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`);
      const command = behind ? behind.slice(given.length) : [binary, ...args];
      if (command[1] === "upgrade") pipEnvironments.push(given.filter((word) => word.startsWith("PIP_")));
      if (command[0] === "/bin/rm") { await rm(command.at(-1), { recursive: true, force: true }); return ok(); }
      if (command[0] === "/bin/cp") { await cp(command.at(-2), command.at(-1), { recursive: true }); return ok(); }
      if (command[0] === "/bin/mv") { await rename(command.at(-2), command.at(-1)); return ok(); }
      if (command[1] === "upgrade") return world.upgrade();
      if (command.at(-1) === "--version") return world.answers();
      throw new Error(`unexpected ${command.join(" ")}`);
    };
    options = { run, passwd: path.join(directory, "passwd"), pipx: path.join(directory, "pipx"), shared: path.join(directory, "shared") };
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
  const update = (parameters = {}) => pipxUpdate({ owner: "alex", name: "cowsay", version: "6.1", ...parameters }, options);
  const aside = async () => (await readdir(path.join(home, ".local", "share", "pipx"))).filter((name) => name.startsWith("."));

  it("does everything in a home as its owner", async () => {
    expect(await update()).toEqual({ name: "cowsay", owner: "alex", version: "6.1", from: "6.0", tried: ["cowsay"] });
    expect(calls.length).toBeGreaterThan(4);
    for (const call of calls) expect(call.slice(0, 4)).toEqual(["/usr/sbin/runuser", "-u", "alex", "--"]);
    expect(await aside()).toEqual([]);
  });

  it("puts the old release back when pipx fails or the command stops answering", async () => {
    world.upgrade = async () => { await rm(venv(), { recursive: true }); return no("Fatal error from pip prevented installation"); };
    await expect(update()).rejects.toThrow("pipx could not update cowsay: Fatal error from pip prevented installation. cowsay is back on 6.0.");
    expect(await installed()).toBe("6.0");
    world.upgrade = async () => { await write("6.1"); return ok(); };
    world.answers = async () => ((await installed()) === "6.1" ? no("ImportError: no module") : ok("6"));
    await expect(update()).rejects.toThrow(/does not on 6\.1: ImportError: no module\. cowsay is back on 6\.0/);
    expect(await installed()).toBe("6.0");
    expect(await aside()).toEqual([]);
  });

  it("says so when pipx keeps the release it had", async () => {
    world.upgrade = async () => ok("cowsay is already at latest version 6.0");
    await expect(update()).rejects.toThrow("pipx keeps cowsay at 6.0, although PyPI has 6.1: it most likely needs a newer Python. Nothing was changed.");
    expect(await aside()).toEqual([]);
  });

  const upgrades = () => calls.filter((call) => call.includes("upgrade")).map((call) => call.slice(call.indexOf("upgrade")));
  const wheelsOnly = "PIP_ONLY_BINARY=:all:";
  /** The same tool in the whole server's folder, or in root's own home. */
  const asRoot = async (owner) => {
    home = path.join(directory, "root");
    if (owner === "") venv = () => path.join(directory, "shared", "venvs", "cowsay");
    await write("6.0");
    await writeFile(path.join(directory, "passwd"), `root:x:0:0:root:${home}:/bin/bash\n`);
    return { owner };
  };

  it("lets pip build from source only as the person whose tool it is", async () => {
    await update();
    expect(upgrades()).toEqual([["upgrade", "cowsay"]]);
    expect(pipEnvironments).toEqual([[]]);
  });

  it("takes only ready-made wheels for the whole server's tool and for root's own", async () => {
    expect(await update(await asRoot(""))).toEqual({ name: "cowsay", owner: null, version: "6.1", from: "6.0", tried: ["cowsay"] });
    expect(upgrades()).toEqual([["upgrade", "--global", "cowsay"]]);
    expect(pipEnvironments).toEqual([[wheelsOnly]]);
    calls.length = 0;
    pipEnvironments.length = 0;
    venv = () => path.join(home, ".local", "share", "pipx", "venvs", "cowsay");
    expect(await update(await asRoot("root"))).toMatchObject({ owner: "root", version: "6.1", from: "6.0" });
    expect(upgrades()).toEqual([["upgrade", "cowsay"]]);
    expect(pipEnvironments).toEqual([[wheelsOnly]]);
    expect(calls.find((call) => call.includes("upgrade")).slice(0, 4)).toEqual(["/usr/sbin/runuser", "-u", "root", "--"]);
  });

  it("puts a root-owned tool back and says why when the new release has no wheel", async () => {
    const pip = "pip failed to build package:\n    cowsay\n\nSome possibly relevant errors from pip install:\n    ERROR: Could not find a version that satisfies the requirement wcwidth>=0.3 (from cowsay) (from versions: none)\n    ERROR: No matching distribution found for wcwidth>=0.3\n\nError upgrading cowsay.";
    const parameters = await asRoot("");
    world.upgrade = async () => { await rm(venv(), { recursive: true }); return no(pip); };
    await expect(update(parameters)).rejects.toThrow("cowsay, or something it needs, has no prebuilt package for this server, or PyPI could not be read. A tool that root owns is not built from source, so it was left as it was. cowsay is back on 6.0.");
    expect(await installed()).toBe("6.0");
    expect((await readdir(path.join(directory, "shared"))).filter((name) => name.startsWith("."))).toEqual([]);
    // pip skips a release with no wheel and keeps the newest that has one, which is the one here.
    world.upgrade = async () => ok("cowsay is already at latest version 6.0");
    await expect(update(parameters)).rejects.toThrow("pipx keeps cowsay at 6.0, although PyPI has 6.1: it most likely needs a newer Python, or 6.1 has no prebuilt package for this server. Nothing was changed.");
    // PyPI out of reach ends in the same two lines from pip, and is not a missing wheel.
    world.upgrade = async () => no(`WARNING: Retrying (Retry(total=0, connect=None)) after connection broken by 'NewConnectionError'\n${pip}`);
    await expect(update(parameters)).rejects.toThrow("pipx could not update cowsay: Error upgrading cowsay.. cowsay is back on 6.0.");
  });

  it("gives a person pip's own words when their update fails for want of a wheel", async () => {
    world.upgrade = async () => no("ERROR: No matching distribution found for wcwidth>=0.3");
    await expect(update()).rejects.toThrow("pipx could not update cowsay: ERROR: No matching distribution found for wcwidth>=0.3. cowsay is back on 6.0.");
  });

  it("changes nothing for a pinned tool, one that is not there, or an account that is no person's", async () => {
    await expect(update({ name: "other" })).rejects.toThrow(/pipx has no other for alex/);
    await expect(update({ owner: "postgres" })).rejects.toThrow(/no account postgres/);
    await expect(update({ name: "../x" })).rejects.toThrow(/Choose a pipx tool/);
    // Somebody pressed Update a moment earlier.
    await expect(update({ version: "6.0" })).rejects.toThrow("cowsay 6.0 is not newer than the 6.0 installed. Nothing was changed.");
    await write("6.0", { pinned: true });
    await expect(update()).rejects.toThrow(/is pinned in pipx/);
    expect(calls).toEqual([]);
  });
});
