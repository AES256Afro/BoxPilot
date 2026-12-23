/**
 * Root-side Node.js tasks (boxpilot-run@, which has the network the helper does not).
 *
 * Unpacking a new Node and switching BoxPilot to it are two steps. `runtime.node.stage` downloads the
 * release, checks it, tries BoxPilot's own code on it and puts it beside the Node in use, which goes
 * on running everything. The switch needs BoxPilot to restart, so the helper makes it once nothing
 * else is running (self-restart.mjs, node-switch.mjs).
 *
 * The download is checked against the SHASUMS256.txt nodejs.org serves beside it, over HTTPS, as
 * boxpilot-install.sh does.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, chmod, constants, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, statfs, symlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { syncDirectory, writeFileDurably } from "../durable-file.mjs";
import { fixedRun } from "../exec.mjs";
import { boxpilotNode, bundledPackages, compareNodeVersions, globalPackages, nodeFolder, nodeFolders, nodeLinkDirectory, nodeMarkerFile, nodeRoot, nodeSwitchFile, parseNodeVersion, sideLines } from "../node-runtime.mjs";
import { productVersion } from "../version.mjs";
import { runningUpgrade, upgradeLockPath } from "./update.mjs";

const distribution = "https://nodejs.org/dist";
const maxTarballBytes = 250 * 1024 * 1024;
const maxChecksumsBytes = 256 * 1024;
/** Node unpacked is about 200 MB; the download and what is carried over come on top. */
const neededBytes = 700 * 1024 * 1024;
const architectures = Object.freeze({ x64: "x64", arm64: "arm64" });
const lastLine = (result) => String(result?.stderr || result?.stdout || "").split("\n").filter(Boolean).at(-1) ?? "it gave no reason";

/** The checksum SHASUMS256.txt gives this exact file name, or null. */
export function checksumFor(text, file) {
  for (const line of String(text ?? "").split("\n")) {
    const match = line.match(/^([a-f0-9]{64}) [ *](\S+)$/);
    if (match && match[2] === file) return match[1];
  }
  return null;
}

async function fetchText(url, { fetchImpl, limit }) {
  const response = await fetchImpl(url, { headers: { "User-Agent": `BoxPilot/${productVersion}` }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) throw new Error("nodejs.org has no such release for this server");
  if (!response.ok) throw new Error(`nodejs.org answered ${response.status} for ${url}`);
  const text = await response.text();
  if (text.length > limit) throw new Error(`${url} is larger than expected`);
  return text;
}

async function download(url, file, { fetchImpl }) {
  const response = await fetchImpl(url, { headers: { "User-Agent": `BoxPilot/${productVersion}` }, redirect: "error", signal: AbortSignal.timeout(15 * 60_000) });
  if (!response.ok || !response.body) throw new Error(`nodejs.org answered ${response.status} for ${url}`);
  let bytes = 0;
  const bounded = new Transform({ transform(chunk, _encoding, done) { bytes += chunk.length; done(bytes > maxTarballBytes ? new Error("The Node.js download is larger than expected") : null, chunk); } });
  await pipeline(Readable.fromWeb(/** @type {any} */ (response.body)), bounded, createWriteStream(file, { mode: 0o600 }));
  return bytes;
}

async function sha256Of(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/**
 * The global packages of the Node being left, copied into the new one: they live inside the versioned
 * folder (npm's default prefix), so without this an update would drop every one of them. A copy, not a
 * reinstall: the same versions, and no package scripts run. Only for the same line, where native
 * modules built for the old one still load.
 */
export async function carryGlobalPackages({ from, to, run = fixedRun, log = null }) {
  const carried = [];
  const modules = path.join("lib", "node_modules");
  const [before, fresh] = await Promise.all([globalPackages(from), globalPackages(to)]);
  // An npm the owner updated since is newer than the one the new Node brings, and is kept.
  const newerNpm = (() => {
    const old = before.find((entry) => entry.name === "npm")?.version; const own = fresh.find((entry) => entry.name === "npm")?.version;
    return compareNodeVersions(old, own) === 1;
  })();
  for (const { name, version } of before) {
    if (bundledPackages.has(name) && !(name === "npm" && newerNpm)) continue;
    const target = path.join(to, modules, name);
    await rm(target, { recursive: true, force: true });
    await mkdir(path.dirname(target), { recursive: true });
    const copied = await run("/bin/cp", ["-a", path.join(from, modules, name), target], { timeout: 5 * 60_000 });
    if (!copied.ok) throw new Error(`The global package ${name} could not be copied to the new Node.js: ${lastLine(copied)}`);
    carried.push({ name, version });
  }
  // Their commands: links in bin/ into a carried package. Node's own stay the new Node's.
  const prefixes = carried.map(({ name }) => `../${modules.split(path.sep).join("/")}/${name}/`);
  for (const entry of await readdir(path.join(from, "bin"))) {
    const target = await readlink(path.join(from, "bin", entry)).catch(() => null);
    if (!target || !prefixes.some((prefix) => target.startsWith(prefix))) continue;
    const place = path.join(to, "bin", entry);
    if (await lstat(place).then(() => true, () => false)) continue;
    await symlink(target, place);
  }
  if (carried.length) log?.(`Carried over ${carried.map(({ name, version }) => (version ? `${name} ${version}` : name)).join(", ")}`, "stdout");
  return carried;
}

/**
 * Whether BoxPilot's own code loads on this Node: the server's modules, its SQLite, and the same
 * version it says it is. A Node that cannot do this never gets the link.
 */
async function tryNode(node, version, { run, appRoot }) {
  const said = await run(node, ["--version"], { timeout: 20_000 });
  if (!said.ok || said.stdout.trim() !== `v${version}`) throw new Error(`The unpacked Node.js does not run here: ${said.ok ? `it says it is ${said.stdout.trim().slice(0, 40)}` : lastLine(said)}`);
  if (!appRoot) return;
  const code = "const { DatabaseSync } = await import('node:sqlite'); new DatabaseSync(':memory:').exec('CREATE TABLE t (a)'); await import(process.argv[1]); await import(process.argv[2]); console.log('loads');";
  const loads = await run(node, ["--no-warnings", "--input-type=module", "-e", code, path.join(appRoot, "server", "ops", "index.mjs"), path.join(appRoot, "server", "tasks", "index.mjs")], { timeout: 60_000 });
  if (!loads.ok || !/loads/.test(loads.stdout)) throw new Error(`BoxPilot does not load on Node.js ${version}: ${lastLine(loads)}`);
}

/**
 * Download, check and unpack one release into /opt/node-v<version>. Unpacked aside and moved in one
 * step, so a run that is cut off leaves nothing that looks finished.
 */
async function unpackNode({ version, carryFrom = null, appRoot = null }, { run, log, fetchImpl, root, arch, now, freeBytes, proc }) {
  const nodeArch = architectures[arch];
  if (!nodeArch) throw new Error(`Node.js is installed for x64 and arm64 servers; this one is ${arch}`);
  const free = await freeBytes(root);
  if (free !== null && free < neededBytes) throw new Error(`${root} has ${Math.round(free / 1024 ** 2)} MB free and a new Node.js needs ${Math.round(neededBytes / 1024 ** 2)} MB. Nothing was changed.`);
  // One already there is replaced only when BoxPilot unpacked it (a switch that was put back leaves
  // one) and nothing runs from it: anything else in that place is somebody's.
  const there = (await nodeFolders({ root })).find((entry) => entry.version === version);
  if (there && !there.byBoxPilot) throw new Error(`${there.folder} is already there and BoxPilot did not put it there. Move it away, then run this again. Nothing was changed.`);
  if (there && (await processesIn(await realpath(there.folder).catch(() => there.folder), { proc })).length) throw new Error(`Something already runs on the Node.js in ${there.folder}. Nothing was changed.`);
  const name = `node-v${version}-linux-${nodeArch}`;
  const file = `${name}.tar.xz`;
  const work = await mkdtemp(path.join(root, ".boxpilot-node-"));
  try {
    log?.(`Downloading ${distribution}/v${version}/${file}`, "stdout");
    const wanted = checksumFor(await fetchText(`${distribution}/v${version}/SHASUMS256.txt`, { fetchImpl, limit: maxChecksumsBytes }), file);
    if (!wanted) throw new Error(`nodejs.org lists no ${file} for ${version}`);
    const tarball = path.join(work, file);
    await download(`${distribution}/v${version}/${file}`, tarball, { fetchImpl });
    const actual = await sha256Of(tarball);
    if (actual !== wanted) throw new Error(`The download of Node.js ${version} does not match its checksum. Nothing was installed; try again.`);
    log?.(`Checksum matches: ${actual}`, "stdout");
    const tree = path.join(work, "tree");
    await mkdir(tree, { mode: 0o755 });
    const unpacked = await run("/usr/bin/tar", ["-xJf", tarball, "-C", tree, "--strip-components=1", "--no-same-owner"], { timeout: 10 * 60_000 });
    if (!unpacked.ok) throw new Error(`Node.js ${version} could not be unpacked: ${lastLine(unpacked)}`);
    await access(path.join(tree, "bin", "node"), constants.X_OK).catch(() => { throw new Error("The download did not contain a complete Node.js"); });
    await access(path.join(tree, "lib", "node_modules", "npm", "package.json")).catch(() => { throw new Error("The download did not contain npm"); });
    const carried = carryFrom ? await carryGlobalPackages({ from: carryFrom, to: tree, run, log }) : [];
    await tryNode(path.join(tree, "bin", "node"), version, { run, appRoot });
    await writeFileDurably(path.join(tree, nodeMarkerFile), `${JSON.stringify({ version, sha256: actual, installedAt: now().toISOString() })}\n`, { mode: 0o644 });
    await chmod(tree, 0o755);
    // On disk before anything leads to it: a power cut just after the switch would otherwise leave
    // BoxPilot starting an empty file.
    const flushed = await run("/usr/bin/sync", ["-f", tree], { timeout: 5 * 60_000 });
    if (!flushed.ok) log?.(`The new Node.js could not be flushed to disk: ${lastLine(flushed)}`, "stderr");
    const folder = nodeFolder(version, root);
    await rm(folder, { recursive: true, force: true });
    await rename(tree, folder);
    return { folder, sha256: actual, carried };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/** The programs running from inside a folder, by /proc: a folder in use is never removed. */
export async function processesIn(folder, { proc = "/proc" } = {}) {
  const using = [];
  for (const entry of await readdir(proc).catch(() => [])) {
    if (!/^\d+$/.test(entry)) continue;
    const exe = await readlink(path.join(proc, entry, "exe")).catch(() => null);
    if (exe && (exe === folder || exe.startsWith(`${folder}/`))) using.push(Number(entry));
  }
  return using;
}

const defaults = () => ({ run: fixedRun, log: null, fetchImpl: globalThis.fetch, root: nodeRoot, linkDirectory: nodeLinkDirectory, arch: process.arch, now: () => new Date(), appRoot: process.env.BOXPILOT_INSTALL_DIR ?? "/opt/boxpilot", lockPath: upgradeLockPath, switchFile: nodeSwitchFile, proc: "/proc", freeBytes: async (folder) => statfs(folder).then((info) => info.bavail * info.bsize, () => null) });

function requireVersion(value) {
  const parsed = parseNodeVersion(value);
  if (!parsed || parsed.version !== value) throw new Error("Node.js version must look like 24.24.0");
  return parsed;
}

/**
 * Put a newer release of BoxPilot's own line beside the one it runs on, ready for the switch.
 * @param {{ version?: string }} [parameters]
 */
export async function nodeStage({ version } = {}, context = {}) {
  const options = { ...defaults(), ...context };
  const wanted = requireVersion(version);
  const current = await boxpilotNode({ root: options.root, linkDirectory: options.linkDirectory });
  if (!current.managed) throw new Error(`${current.problem}, so BoxPilot does not move it. Nothing was changed.`);
  const running = parseNodeVersion(current.version);
  if (running.major !== wanted.major) throw new Error(`BoxPilot runs on Node.js ${running.major}, and a new line for it comes with a BoxPilot release. Install Node.js ${wanted.major} beside it instead. Nothing was changed.`);
  if (compareNodeVersions(version, current.version) !== 1) throw new Error(`Node.js ${version} is not newer than the ${current.version} BoxPilot runs on. Nothing was changed.`);
  // An update of BoxPilot restarts both services and picked its Node when it started: one at a time.
  const upgrade = await runningUpgrade({ run: options.run, lockPath: options.lockPath });
  if (upgrade) throw new Error(`A BoxPilot update is running (${upgrade}). Nothing was changed; run this again once it has finished.`);
  const placed = await unpackNode({ version, carryFrom: current.folder, appRoot: options.appRoot }, options);
  const record = { state: "staged", from: { version: current.version, folder: current.folder }, to: { version, folder: placed.folder }, stagedAt: options.now().toISOString() };
  await mkdir(path.dirname(options.switchFile), { recursive: true });
  await writeFileDurably(options.switchFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  options.log?.(`Node.js ${version} is ready in ${placed.folder}. BoxPilot still runs on ${current.version}.`, "stdout");
  return { version, from: current.version, folder: placed.folder, node: path.join(current.folder, "bin", "node"), sha256: placed.sha256, carried: placed.carried };
}

const wrapper = (root, line, command) => `#!/bin/sh\n# Written by BoxPilot: ${command} of Node.js ${line}, which has to find its own node first.\nPATH="${root}/node${line}/bin:$PATH" exec "${root}/node${line}/bin/${command}" "$@"\n`;

/** Point a link at `target` in one step: what reads it finds the old one or the new one. */
export async function relink(target, place) {
  const temporary = `${place}.boxpilot-new`;
  await rm(temporary, { force: true });
  await symlink(target, temporary);
  await rename(temporary, place);
  await syncDirectory(path.dirname(place));
}

/** Whether a command name in /usr/local/bin is free, or already ours. */
async function commandIsOurs(place, root, line) {
  const info = await lstat(place).catch(() => null);
  if (!info) return true;
  if (info.isSymbolicLink()) return (await readlink(place)).startsWith(`${root}/node${line}/`);
  return info.isFile() && (await readFile(place, "utf8")).includes("# Written by BoxPilot:");
}

/**
 * Install a line beside BoxPilot's, or move one that is there to a newer release.
 * @param {{ version?: string }} [parameters]
 */
export async function nodeInstall({ version } = {}, context = {}) {
  const options = { ...defaults(), ...context };
  const { root, linkDirectory, run, log } = options;
  const wanted = requireVersion(version);
  const line = wanted.major;
  const own = await boxpilotNode({ root, linkDirectory });
  if (own.version && parseNodeVersion(own.version).major === line) throw new Error(`Node.js ${line} is the line BoxPilot runs on: update it instead. Nothing was changed.`);
  const before = (await sideLines({ root })).find((entry) => entry.line === line) ?? null;
  if (before && compareNodeVersions(version, before.version) !== 1) throw new Error(`Node.js ${version} is not newer than the ${before.version} already here. Nothing was changed.`);
  const commands = ["node", "npm", "npx"].map((command) => ({ command, place: path.join(linkDirectory, `${command}${line}`) }));
  for (const { place } of commands) if (!(await commandIsOurs(place, root, line))) throw new Error(`${place} is already there and is not BoxPilot's. Nothing was changed.`);
  const place = path.join(root, `node${line}`);
  if (!before && await lstat(place).then(() => true, () => false)) throw new Error(`${place} is already there and is not BoxPilot's. Nothing was changed.`);
  const placed = await unpackNode({ version, carryFrom: before?.folder ?? null }, options);
  await relink(path.basename(placed.folder), place);
  try {
    for (const { command, place: link } of commands) {
      if (command === "node") await relink(path.join(place, "bin", "node"), link);
      else {
        // writeFileDurably writes through a link, which here would be into the Node folder.
        if (await lstat(link).then((info) => info.isSymbolicLink(), () => false)) await rm(link);
        await writeFileDurably(link, wrapper(root, line, command), { mode: 0o755 });
      }
      if (command !== "node") await chmod(link, 0o755);
    }
    const node = await run(path.join(linkDirectory, `node${line}`), ["--version"], { timeout: 20_000 });
    if (!node.ok || node.stdout.trim() !== `v${version}`) throw new Error(`node${line} does not answer as ${version}: ${node.ok ? node.stdout.trim().slice(0, 40) : lastLine(node)}`);
    const npm = await run(path.join(linkDirectory, `npm${line}`), ["--version"], { timeout: 60_000 });
    if (!npm.ok) throw new Error(`npm${line} does not run: ${lastLine(npm)}`);
  } catch (error) {
    if (before) {
      await relink(path.basename(before.folder), place);
      log?.(`Put Node.js ${line} back on ${before.version}`, "stderr");
    } else {
      for (const { place: link } of commands) await rm(link, { force: true });
      await rm(place, { force: true });
    }
    await rm(placed.folder, { recursive: true, force: true });
    throw new Error(`${error.message}. ${before ? `Node.js ${line} is back on ${before.version}.` : "It was removed again."}`);
  }
  log?.(`Node.js ${version} answers as node${line}`, "stdout");
  return { version, line, from: before?.version ?? null, folder: placed.folder, commands: commands.map(({ place: link }) => path.basename(link)), carried: placed.carried, kept: before?.folder ?? null };
}

/**
 * Remove a line installed beside BoxPilot's: its commands, its link, and every folder of that line
 * BoxPilot unpacked. Refused while a program runs from one of them.
 * @param {{ line?: number }} [parameters]
 */
export async function nodeRemove({ line } = {}, context = {}) {
  const options = { ...defaults(), ...context };
  const { root, linkDirectory, log } = options;
  if (!Number.isInteger(line) || line < 1 || line > 999) throw new Error("Choose the Node.js line to remove, such as 26");
  const own = await boxpilotNode({ root, linkDirectory });
  if (own.version && parseNodeVersion(own.version).major === line) throw new Error(`BoxPilot runs on Node.js ${line}, so it stays. Nothing was changed.`);
  const here = (await sideLines({ root })).find((entry) => entry.line === line);
  if (!here) throw new Error(`Node.js ${line} was not installed by BoxPilot, so it is not removed here.`);
  const folders = (await nodeFolders({ root })).filter((entry) => parseNodeVersion(entry.version).major === line && entry.byBoxPilot);
  for (const { folder } of folders) {
    const real = await realpath(folder).catch(() => folder);
    const using = await processesIn(real, { proc: options.proc });
    if (using.length) throw new Error(`Something still runs on Node.js ${line} (process ${using.slice(0, 5).join(", ")}). Stop it, then remove this again. Nothing was changed.`);
  }
  for (const command of ["node", "npm", "npx"]) {
    const place = path.join(linkDirectory, `${command}${line}`);
    if (await commandIsOurs(place, root, line)) await rm(place, { force: true });
  }
  await rm(path.join(root, `node${line}`), { force: true });
  for (const { folder } of folders) await rm(folder, { recursive: true, force: true });
  log?.(`Removed Node.js ${line}: ${folders.map(({ version }) => version).join(", ") || here.version}`, "stdout");
  return { line, removed: folders.map(({ version }) => version) };
}
