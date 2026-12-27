/**
 * Root-side updates of the command-line tools: a global npm package, Composer, a pipx tool.
 *
 * Each is tried before and after with `--version`, as `nobody` or as the person whose tool it is. One
 * that answered before and does not afterwards is put back; one that never answered that way says
 * nothing about the update, so it is not held against it. npm runs no install scripts here: they are
 * the package's own programs, and this task is root. For the same reason pip takes only wheels for a
 * pipx tool that root owns (the whole server's, or root's own).
 */
import { createHash } from "node:crypto";
import { access, chmod, constants, lstat, mkdtemp, readFile, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncDirectory, writeFileDurably } from "../durable-file.mjs";
import { fixedRun } from "../exec.mjs";
import { boxpilotNode, globalPackages, nodeLinkDirectory, nodeRoot, nodeSwitchFile, readNodeSwitch, sideLines } from "../node-runtime.mjs";
import { npmNamePattern, pypiNamePattern } from "../tool-releases.mjs";
import { comparePython, compareSemver, plainVersionPattern } from "../tool-versions.mjs";
import { composerFile, peopleFrom, pipxFoldersOf, pipxTools, readComposerFile, serverPipx } from "../tools-inspect.mjs";
import { productVersion } from "../version.mjs";
import { runningUpgrade, upgradeLockPath } from "./update.mjs";

const maxComposerBytes = 20 * 1024 * 1024;
/** A switch of BoxPilot's Node that is still to come or under way; older than this it was cut off. */
const switchPendingMs = 45 * 60_000;
const keepPrefix = ".boxpilot-keep-";
/** The line that says what went wrong: Node.js ends a crash with its stack and version, Python with the error itself. */
const lastLine = (result) => {
  const lines = String(result?.stderr || result?.stdout || "").split("\n").map((line) => line.trim()).filter(Boolean);
  const crashed = /^Node\.js v\d/.test(lines.at(-1) ?? "") ? lines.find((line) => /^\w*Error\b/.test(line)) : null;
  return (crashed ?? lines.at(-1))?.slice(0, 300) ?? "it gave no reason";
};
/** npm ends every failure with where its log is; what went wrong is the first line after the code. */
const npmReason = (result) => {
  const lines = `${result?.stderr ?? ""}\n${result?.stdout ?? ""}`.split("\n").flatMap((line) => line.match(/^npm (?:error|ERR!) (.+)$/)?.[1] ?? []);
  const said = lines.find((line) => !/^code |^A complete log|^\s*$/.test(line));
  // "notarget No matching version found…": the word in front is npm's own name for the failure.
  return said ? said.replace(/^[a-z]+ (?=[A-Z])/, "").replace(/\.$/, "").slice(0, 300) : lastLine(result);
};
/**
 * pip builds a release that ships no wheel for this Python, and a build is the package's own code.
 * As root that is refused, the same way npm's install scripts are: only ready-made wheels. Given
 * to pip in its environment, not as `pipx --pip-args`, which pipx writes into the tool's own
 * settings and would replace what the owner keeps there (a private index, say).
 */
const wheelsOnly = Object.freeze({ PIP_ONLY_BINARY: ":all:" });
/** What pip says when the only thing it could have installed was a source distribution. */
const noWheel = /No matching distribution found|Could not find a version that satisfies/;
/** pip ends the same way when it could not reach PyPI at all, after these. */
const unreachable = /Retrying \(Retry|NewConnectionError|name resolution|Connection (?:refused|reset|timed out)/i;
const nothingTried = "None of its commands answers --version, so only its files were checked";
const nobody = ["--reuid=65534", "--regid=65534", "--clear-groups", "--no-new-privs"];

const defaults = () => ({ run: fixedRun, log: null, fetchImpl: globalThis.fetch, now: () => new Date(), root: nodeRoot, linkDirectory: nodeLinkDirectory, switchFile: nodeSwitchFile, lockPath: upgradeLockPath, composer: composerFile, ubuntuComposer: "/usr/bin/composer", php: "/usr/bin/php", passwd: "/etc/passwd", shared: serverPipx, pipx: "/usr/bin/pipx" });

/** Whether a command answers `--version`, run as somebody who can change nothing. */
async function answers(run, command, { env = {} } = {}) {
  const said = await run("/usr/bin/setpriv", [...nobody, command, "--version"], { timeout: 30_000, cwd: "/", env: { HOME: "/nonexistent", ...env } });
  return { ok: said.ok, line: said.ok ? said.stdout.split("\n")[0].slice(0, 120) : lastLine(said) };
}

/** The commands of a global package: the links in bin/ that lead into it. */
async function commandsOf(folder, name) {
  const inside = `../lib/node_modules/${name}/`;
  const links = [];
  for (const entry of await readdir(path.join(folder, "bin")).catch(() => [])) {
    const target = await readlink(path.join(folder, "bin", entry)).catch(() => null);
    if (target?.startsWith(inside)) links.push({ command: entry, target });
  }
  return links;
}

async function targetFolder(target, { root, linkDirectory }) {
  if (target === "boxpilot") {
    const own = await boxpilotNode({ root, linkDirectory });
    if (!own.managed) throw new Error(`${own.problem}, so BoxPilot does not change its packages. Nothing was changed.`);
    return own;
  }
  const side = (await sideLines({ root })).find((entry) => String(entry.line) === String(target));
  if (!side) throw new Error(`Node.js ${target} is not on this server. Nothing was changed.`);
  return side;
}

/** The package as it was, with the commands that led into it. */
async function restorePackage(folder, { name, links }, from) {
  const bin = path.join(folder, "bin");
  const place = path.join(folder, "lib", "node_modules", name);
  for (const { command } of await commandsOf(folder, name)) await rm(path.join(bin, command), { force: true });
  await rm(place, { recursive: true, force: true });
  await rename(from, place);
  for (const { command, target } of links) { await rm(path.join(bin, command), { force: true }); await symlink(target, path.join(bin, command)); }
  await syncDirectory(path.dirname(place));
}

/** A run that was cut off left the old package here: put back if the package is gone, else dropped. */
async function settleKept(folder, log) {
  for (const entry of (await readdir(folder)).filter((name) => name.startsWith(keepPrefix))) {
    const keep = path.join(folder, entry);
    const record = await readFile(path.join(keep, "record.json"), "utf8").then(JSON.parse).catch(() => null);
    const broken = record && npmNamePattern.test(record.name) && (await globalPackages(folder)).every((item) => item.name !== record.name || item.version === null);
    if (broken && await lstat(path.join(keep, "package")).then(() => true, () => false)) {
      await restorePackage(folder, record, path.join(keep, "package"));
      log?.(`Put ${record.name} back: an earlier update of it was cut off`, "stdout");
    }
    await rm(keep, { recursive: true, force: true });
  }
}

/**
 * Update one global npm package of one Node.js on this server.
 * @param {{ target?: string, name?: string, version?: string }} [parameters]
 */
export async function npmUpdate({ target, name, version } = {}, context = {}) {
  const options = { ...defaults(), ...context };
  const { run, log } = options;
  if (typeof name !== "string" || !npmNamePattern.test(name)) throw new Error("Choose a global npm package");
  if (typeof version !== "string" || !plainVersionPattern.test(version)) throw new Error("The version must look like 1.2.3");
  const { folder, version: node } = await targetFolder(target, options);
  // An update of BoxPilot builds with this npm, and a new Node takes a copy of these packages with it.
  const upgrade = await runningUpgrade({ run, lockPath: options.lockPath });
  if (upgrade) throw new Error(`A BoxPilot update is running (${upgrade}). Nothing was changed; run this again once it has finished.`);
  if (target === "boxpilot") {
    const last = await readNodeSwitch({ file: options.switchFile });
    if (["staged", "switching"].includes(last?.state) && options.now().getTime() - Date.parse(last.at ?? last.stagedAt ?? "") < switchPendingMs) throw new Error("BoxPilot is about to move to a new Node.js, which already has a copy of its packages. Nothing was changed; run this again after the switch.");
  }
  await settleKept(folder, log);
  const before = (await globalPackages(folder)).find((entry) => entry.name === name);
  if (!before) throw new Error(`${name} is not a global package of Node.js ${node}. Nothing was changed.`);
  if (before.version && compareSemver(version, before.version) !== 1) throw new Error(`${name} ${version} is not newer than the ${before.version} installed. Nothing was changed.`);
  const place = path.join(folder, "lib", "node_modules", name);
  if (!(await lstat(place)).isDirectory()) throw new Error(`${name} is linked to a folder of its own, so it is updated there. Nothing was changed.`);

  const bin = path.join(folder, "bin");
  const env = { PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin` };
  const links = await commandsOf(folder, name);
  const worked = [];
  for (const { command } of links) if ((await answers(run, path.join(bin, command), { env })).ok) worked.push(command);
  const keep = await mkdtemp(path.join(folder, keepPrefix));
  const work = await mkdtemp(path.join(os.tmpdir(), "boxpilot-npm-"));
  try {
    const copied = await run("/bin/cp", ["-a", place, path.join(keep, "package")], { timeout: 5 * 60_000 });
    if (!copied.ok) throw new Error(`The installed ${name} could not be set aside: ${lastLine(copied)}. Nothing was changed.`);
    // Written last: a copy without its record is not a whole one, and is dropped.
    await writeFileDurably(path.join(keep, "record.json"), JSON.stringify({ name, links }), { mode: 0o600 });
    log?.(`Updating ${name} from ${before.version ?? "an unknown version"} to ${version} in ${folder}`, "stdout");
    try {
      const installed = await run(path.join(bin, "node"), [path.join(folder, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "install", "--global", `--prefix=${folder}`, "--ignore-scripts", "--engine-strict", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/", `${name}@${version}`], {
        // A cache and settings of its own: root's ~/.npmrc could name another registry.
        timeout: 15 * 60_000, onLine: log ?? undefined, env: { ...env, HOME: work, npm_config_cache: path.join(work, "cache"), npm_config_userconfig: path.join(work, "user"), npm_config_globalconfig: path.join(work, "global"), npm_config_update_notifier: "false" },
      });
      if (!installed.ok) throw new Error(`npm could not install ${name} ${version}: ${npmReason(installed)}`);
      const after = (await globalPackages(folder)).find((entry) => entry.name === name);
      if (after?.version !== version) throw new Error(`npm finished, but ${name} is at ${after?.version ?? "no version"}`);
      for (const command of worked) {
        const said = await answers(run, path.join(bin, command), { env });
        if (!said.ok) throw new Error(`${command} answered before the update and does not on ${version}: ${said.line}`);
      }
      log?.(worked.length ? `${worked.join(", ")} still answer${worked.length === 1 ? "s" : ""}` : nothingTried, "stdout");
    } catch (error) {
      await restorePackage(folder, { name, links }, path.join(keep, "package"));
      log?.(`Put ${name} back on ${before.version ?? "what was there"}`, "stderr");
      throw new Error(`${error.message}. ${name} is back on ${before.version ?? "what was there"}.`);
    }
    return { name, version, from: before.version, node, tried: worked };
  } finally {
    await rm(keep, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Install Composer from getcomposer.org, or replace it with a newer release. The new one is tried
 * under its final folder first; the old one is replaced in one step, only after that.
 * @param {{ version?: string }} [parameters]
 */
export async function composerInstall({ version } = {}, context = {}) {
  const options = { ...defaults(), ...context };
  const { run, log, fetchImpl, composer } = options;
  if (typeof version !== "string" || !plainVersionPattern.test(version)) throw new Error("The version must look like 2.11.4");
  await access(options.php, constants.X_OK).catch(() => { throw new Error("Composer needs PHP, which is not installed. Nothing was changed."); });
  const before = await readComposerFile(composer);
  if (before?.problem) throw new Error(`${before.problem}. Nothing was changed.`);
  if (!before && await lstat(options.ubuntuComposer).then(() => true, () => false)) throw new Error("Composer is installed as an Ubuntu package and is updated with the others under Packages. Nothing was changed.");
  if (before && compareSemver(version, before.version) !== 1) throw new Error(`Composer ${version} is not newer than the ${before.version} installed. Nothing was changed.`);
  const url = `https://getcomposer.org/download/${version}/composer.phar`;
  const get = async (address, limit) => {
    const response = await fetchImpl(address, { headers: { "User-Agent": `BoxPilot/${productVersion}` }, redirect: "error", signal: AbortSignal.timeout(5 * 60_000) });
    if (!response.ok) throw new Error(`getcomposer.org answered ${response.status} for ${address}. Nothing was changed.`);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > limit) throw new Error(`${address} is larger than expected. Nothing was changed.`);
    return body;
  };
  log?.(`Downloading ${url}`, "stdout");
  const wanted = (await get(`${url}.sha256sum`, 1024)).toString("utf8").match(/^([a-f0-9]{64})\s/)?.[1];
  if (!wanted) throw new Error(`getcomposer.org gives no checksum for Composer ${version}. Nothing was changed.`);
  const content = await get(url, maxComposerBytes);
  const actual = createHash("sha256").update(content).digest("hex");
  if (actual !== wanted) throw new Error(`The download of Composer ${version} does not match its checksum. Nothing was changed; try again.`);
  log?.(`Checksum matches: ${actual}`, "stdout");
  const fresh = `${composer}.boxpilot-new`;
  try {
    await rm(fresh, { force: true });
    await writeFileDurably(fresh, content, { mode: 0o755 });
    await chmod(fresh, 0o755);
    const said = await answers(run, fresh, { env: { COMPOSER_HOME: "/nonexistent", COMPOSER_NO_INTERACTION: "1" } });
    if (!said.ok || !said.line.includes(version)) throw new Error(`Composer ${version} does not run on this server's PHP: ${said.line}. ${before ? `Composer stays at ${before.version}.` : "Nothing was installed."}`);
    await rename(fresh, composer);
    await syncDirectory(path.dirname(composer));
  } finally {
    await rm(fresh, { force: true });
  }
  log?.(`Composer ${version} is the composer command`, "stdout");
  return { version, from: before?.version ?? null, path: composer, sha256: actual };
}

/** Remove the Composer that is one file in /usr/local/bin. People's own settings and caches stay. */
export async function composerRemove(_parameters = {}, context = {}) {
  const { composer, log } = { ...defaults(), ...context };
  const before = await readComposerFile(composer);
  if (!before) throw new Error(`There is no Composer at ${composer}. Nothing was changed.`);
  if (before.problem) throw new Error(`${before.problem}. Nothing was changed.`);
  await rm(composer);
  log?.(`Removed Composer ${before.version}`, "stdout");
  return { removed: before.version };
}

/**
 * Update one pipx tool: the whole server's (`owner` empty), or one person's, as that person. Root
 * touches nothing in a home, whose owner could put a link in the way.
 * @param {{ owner?: string, name?: string, version?: string }} [parameters]
 */
export async function pipxUpdate({ owner = "", name, version } = {}, context = {}) {
  const options = { ...defaults(), ...context };
  const { run, log } = options;
  if (typeof name !== "string" || !pypiNamePattern.test(name)) throw new Error("Choose a pipx tool");
  await access(options.pipx, constants.X_OK).catch(() => { throw new Error(`pipx is not installed at ${options.pipx}. Nothing was changed.`); });
  const person = owner === "" ? null : peopleFrom(await readFile(options.passwd, "utf8")).find((entry) => entry.name === owner);
  if (owner !== "" && !person) throw new Error(`There is no account ${owner} on this server. Nothing was changed.`);
  const folders = person ? pipxFoldersOf(person.home) : [options.shared];
  const find = async () => {
    for (const folder of folders) for (const tool of await pipxTools(folder)) if (tool.venv === name) return { folder, tool };
    return null;
  };
  const found = await find();
  if (!found) throw new Error(`pipx has no ${name}${person ? ` for ${owner}` : ""}. Nothing was changed.`);
  const { folder, tool } = found;
  if (tool.pinned) throw new Error(`${name} is pinned in pipx. Nothing was changed.`);
  if (version && tool.version && [0, -1].includes(comparePython(version, tool.version))) throw new Error(`${name} ${version} is not newer than the ${tool.version} installed. Nothing was changed.`);
  const env = person ? { HOME: person.home } : { HOME: "/root" };
  // Root's own tools too: `runuser -u root` is still root.
  const asRoot = !person || person.uid === 0;
  const as = (command, args, more = {}, extra = {}) => (person
    ? run("/usr/sbin/runuser", ["-u", person.name, "--", "/usr/bin/env", "-i", `HOME=${person.home}`, "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", ...Object.entries(extra).map(([key, value]) => `${key}=${value}`), command, ...args], { timeout: 60_000, cwd: "/", ...more })
    : run(command, args, { timeout: 60_000, cwd: "/", env: { ...env, ...extra }, ...more }));
  const venv = path.join(folder, "venvs", name);
  const keep = path.join(folder, `${keepPrefix}${name}`);
  const answersHere = (app) => (person ? as(path.join(venv, "bin", app), ["--version"], { timeout: 30_000 }) : run("/usr/bin/setpriv", [...nobody, path.join(venv, "bin", app), "--version"], { timeout: 30_000, cwd: "/", env: { HOME: "/nonexistent" } }));
  const worked = [];
  for (const app of tool.apps) if ((await answersHere(app)).ok) worked.push(app);
  const cleared = await as("/bin/rm", ["-rf", "--", keep]);
  const copied = cleared.ok ? await as("/bin/cp", ["-a", "--", venv, keep], { timeout: 10 * 60_000 }) : cleared;
  if (!copied.ok) throw new Error(`The installed ${name} could not be set aside: ${lastLine(copied)}. Nothing was changed.`);
  log?.(`Updating ${name} from ${tool.version ?? "an unknown version"}${person ? ` for ${owner}` : ""}`, "stdout");
  try {
    const upgraded = await as(options.pipx, ["upgrade", ...(person ? [] : ["--global"]), name], { timeout: 20 * 60_000, onLine: log ?? undefined }, asRoot ? wheelsOnly : {});
    const said = `${upgraded.stderr ?? ""}\n${upgraded.stdout ?? ""}`;
    if (!upgraded.ok && asRoot && noWheel.test(said) && !unreachable.test(said)) throw new Error(`${name}, or something it needs, has no prebuilt package for this server, or PyPI could not be read. A tool that root owns is not built from source, so it was left as it was`);
    if (!upgraded.ok) throw new Error(`pipx could not update ${name}: ${lastLine(upgraded)}`);
    const after = (await find())?.tool ?? null;
    if (!after?.version) throw new Error(`pipx finished, but ${name} has no version now`);
    for (const app of worked) {
      const said = await answersHere(app);
      if (!said.ok) throw new Error(`${app} answered before the update and does not on ${after.version}: ${lastLine(said)}`);
    }
    // pipx takes the newest release that fits this Python, and says "already at latest" when that is the one here.
    if (after.version === tool.version) throw Object.assign(new Error(`pipx keeps ${name} at ${tool.version}${version ? `, although PyPI has ${version}: it most likely needs a newer Python${asRoot ? `, or ${version} has no prebuilt package for this server` : ""}` : ""}. Nothing was changed.`), { unchanged: true });
    log?.(worked.length ? `${worked.join(", ")} still answer${worked.length === 1 ? "s" : ""}` : nothingTried, "stdout");
    if (version && comparePython(after.version, version) === -1) log?.(`PyPI has ${version}; pipx chose ${after.version}, the newest that fits this Python`, "stdout");
    return { name, owner: owner || null, version: after.version, from: tool.version, tried: worked };
  } catch (error) {
    if (error.unchanged) throw error;
    const removed = await as("/bin/rm", ["-rf", "--", venv]);
    const back = removed.ok ? await as("/bin/mv", ["--", keep, venv]) : removed;
    if (!back.ok) throw new Error(`${error.message}. It could not be put back either: ${lastLine(back)}. The old one is in ${keep}.`, { cause: error });
    log?.(`Put ${name} back on ${tool.version}`, "stderr");
    throw new Error(`${error.message}. ${name} is back on ${tool.version}.`, { cause: error });
  } finally {
    if (await lstat(venv).then(() => true, () => false)) await as("/bin/rm", ["-rf", "--", keep]);
  }
}
