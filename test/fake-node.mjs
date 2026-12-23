import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Node.js folders for tests: real files, links and tarballs in a folder of the test's own, with a
 * shell script where the Node binary is. It says its version, and `loads` to anything else, which is
 * what the runtime tasks ask of one.
 */
export async function fakeNodeTree(folder, { version, npm = "11.21.3", globals = {}, loads = true, npmRuns = true }) {
  await mkdir(path.join(folder, "bin"), { recursive: true });
  await mkdir(path.join(folder, "lib", "node_modules", "npm", "bin"), { recursive: true });
  await writeFile(path.join(folder, "bin", "node"), `#!/bin/sh\nif [ "$1" = --version ]; then echo v${version}; exit 0; fi\n${loads ? "echo loads" : "echo 'SyntaxError: this Node.js is too new' >&2; exit 1"}\n`);
  await chmod(path.join(folder, "bin", "node"), 0o755);
  await writeFile(path.join(folder, "lib", "node_modules", "npm", "package.json"), JSON.stringify({ name: "npm", version: npm }));
  await writeFile(path.join(folder, "lib", "node_modules", "npm", "bin", "npm-cli.js"), `#!/bin/sh\n${npmRuns ? `echo ${npm}` : "echo 'npm is broken' >&2; exit 1"}\n`);
  await chmod(path.join(folder, "lib", "node_modules", "npm", "bin", "npm-cli.js"), 0o755);
  for (const command of ["npm", "npx"]) await symlink("../lib/node_modules/npm/bin/npm-cli.js", path.join(folder, "bin", command));
  for (const [name, { version: own, command }] of Object.entries(globals)) {
    const place = path.join(folder, "lib", "node_modules", name);
    await mkdir(place, { recursive: true });
    await writeFile(path.join(place, "package.json"), JSON.stringify({ name, version: own }));
    await writeFile(path.join(place, "cli.js"), "#!/usr/bin/env node\n");
    if (command) await symlink(`../lib/node_modules/${name}/cli.js`, path.join(folder, "bin", command));
  }
}

/** A server laid out as boxpilot-install.sh leaves it: one Node under `opt`, linked from `bin`. */
export async function fakeNodeServer({ version = "24.19.0", globals = {}, npm = "11.17.0" } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-node-"));
  const root = path.join(directory, "opt");
  const linkDirectory = path.join(directory, "bin");
  await mkdir(linkDirectory, { recursive: true });
  const folder = path.join(root, `node-v${version}`);
  await fakeNodeTree(folder, { version, npm, globals });
  for (const command of ["node", "npm", "npx"]) await symlink(path.join(folder, "bin", command), path.join(linkDirectory, command));
  return { directory, root, linkDirectory, folder, switchFile: path.join(directory, "node-switch.json"), remove: () => rm(directory, { recursive: true, force: true }) };
}

/** nodejs.org's download folder for these releases, as a fetch: the tarball and its SHASUMS256.txt. */
export async function fakeNodeSite(releases, { arch = "x64", tamper = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-node-site-"));
  const files = new Map();
  for (const release of releases) {
    const name = `node-v${release.version}-linux-${arch}`;
    await fakeNodeTree(path.join(directory, name), release);
    execFileSync("/usr/bin/tar", ["-cJf", path.join(directory, `${name}.tar.xz`), "-C", directory, name]);
    const body = await readFile(path.join(directory, `${name}.tar.xz`));
    const sum = createHash("sha256").update(tamper ? "something else" : body).digest("hex");
    files.set(`https://nodejs.org/dist/v${release.version}/SHASUMS256.txt`, `${"0".repeat(64)}  node-v${release.version}.tar.gz\n${sum}  ${name}.tar.xz\n`);
    files.set(`https://nodejs.org/dist/v${release.version}/${name}.tar.xz`, body);
  }
  await rm(directory, { recursive: true, force: true });
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    return files.has(String(url)) ? new Response(files.get(String(url))) : new Response("no", { status: 404 });
  };
  return { fetchImpl, asked };
}
