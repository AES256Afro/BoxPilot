/**
 * What this server runs its programs on: Node.js (BoxPilot's own and any line beside it), PHP,
 * Python and Docker Engine, with the packages Ubuntu has updates for, read by the helper from the files and from Ubuntu's package lists. Nothing here asks the
 * internet: the newest releases are the web side's to read (runtime-releases.mjs).
 *
 * PHP and Python come from Ubuntu, which puts the security fixes into the version it shipped: what an
 * update is, for them, is what Ubuntu's own lists offer, not the number on php.net.
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { boxpilotNode, bundledPackages, globalPackages, nodeFolders, nodeLinkDirectory, nodeRoot, nodeSwitchFile, parseNodeVersion, readNodeSwitch, sideLines } from "./node-runtime.mjs";
import { parseDpkgQuery, parseSourceMap, parseUpgradable } from "./ops/apt.mjs";

const dpkgQuery = "/usr/bin/dpkg-query";
const aptCache = "/usr/bin/apt-cache";

/** `apt-cache policy <name>...`: what is installed and what Ubuntu offers, per package. */
export function parseAptPolicy(stdout) {
  const packages = {};
  let name = null;
  for (const line of String(stdout ?? "").split("\n")) {
    const heading = line.match(/^([a-z0-9][a-z0-9+.-]*):$/);
    if (heading) { name = heading[1]; packages[name] = { installed: null, candidate: null }; continue; }
    const field = name ? line.match(/^\s+(Installed|Candidate):\s+(\S+)/) : null;
    if (field) packages[name][field[1].toLowerCase()] = field[2] === "(none)" ? null : field[2];
  }
  return packages;
}

/** The upstream part of an Ubuntu version: `2:8.5.4-0ubuntu1.9` is 8.5.4. */
export function upstreamVersion(version) {
  const match = String(version ?? "").replace(/^\d+:/, "").match(/^(\d+(?:\.\d+)*)/);
  return match ? match[1] : null;
}

/**
 * When Ubuntu's lists were last read: the stamp update-notifier leaves after a read that worked, and
 * the lists' own folder for a server without it. The folder alone is too old after a read that found
 * nothing new, so the newer of the two is taken.
 */
const aptListsStamps = ["/var/lib/apt/periodic/update-success-stamp", "/var/lib/apt/lists"];
async function newestOf(files) {
  const times = await Promise.all(files.map((file) => stat(file).then((info) => info.mtime.getTime(), () => null)));
  const known = times.filter((time) => time !== null);
  return known.length ? new Date(Math.max(...known)).toISOString() : null;
}

/** Docker's own packages, from Docker's repository or from Ubuntu's: they move together. */
const enginePackages = ["docker-ce", "docker.io"];
const dockerPackages = new Set([...enginePackages, "docker-ce-cli", "docker-ce-rootless-extras", "docker-buildx-plugin", "docker-compose-plugin", "containerd.io", "docker-buildx", "docker-compose-v2", "containerd", "runc"]);

const lineOf = (version) => String(version ?? "").split(".").slice(0, 2).join(".");

/** Which interpreter packages are installed, one entry a line (php8.5, python3.14). */
export function interpreterLines(installed, pattern) {
  const lines = [];
  for (const [name, version] of Object.entries(installed)) {
    const match = name.match(pattern);
    if (match) lines.push({ line: match[1], package: name, version });
  }
  return lines.sort((left, right) => right.line.localeCompare(left.line, "en", { numeric: true }));
}

/**
 * @param {{ run: (binary: string, args?: string[], options?: any) => Promise<any>, selfRestart?: any, root?: string, linkDirectory?: string, switchFile?: string, listsStamps?: string[], architecture?: string }} options
 */
export async function inspectRuntimes({ run, selfRestart = null, root = nodeRoot, linkDirectory = nodeLinkDirectory, switchFile = nodeSwitchFile, listsStamps = aptListsStamps, architecture = process.arch }) {
  const [own, beside, folders, lastSwitch] = await Promise.all([
    boxpilotNode({ root, linkDirectory }), sideLines({ root }), nodeFolders({ root }), readNodeSwitch({ file: switchFile }),
  ]);
  const describe = async (folder) => {
    const packages = await globalPackages(folder);
    return { npm: packages.find((entry) => entry.name === "npm")?.version ?? null, globals: packages.filter((entry) => !bundledPackages.has(entry.name)) };
  };
  // One somebody installed another way has no folder to read its version from, so it is asked.
  if (own.path && !own.version) {
    const said = await run(own.path, ["--version"], { timeout: 15_000 });
    own.version = said.ok ? parseNodeVersion(said.stdout)?.version ?? null : null;
  }
  const node = {
    boxpilot: { ...own, line: parseNodeVersion(own.version)?.major ?? null, ...(own.folder ? await describe(own.folder) : { npm: null, globals: [] }) },
    beside: await Promise.all(beside.map(async (entry) => ({ ...entry, ...(await describe(entry.folder)) }))),
    kept: folders.filter(({ version }) => version !== own.version && !beside.some((entry) => entry.version === version)).map(({ version, folder, byBoxPilot }) => ({ version, folder, byBoxPilot })),
    // The switch waits for a quiet moment in the helper; one that is not waiting was lost to a restart.
    switch: lastSwitch ? { ...lastSwitch, waiting: lastSwitch.state === "staged" && Boolean(selfRestart?.status?.().waiting || selfRestart?.status?.().restarting) } : null,
  };

  // The interpreters Ubuntu installed. A question dpkg or apt could not answer is a problem to show,
  // never "not installed": dpkg-query exits 1 when a pattern matches nothing, and says so.
  const problems = [];
  const listed = await run(dpkgQuery, ["-W", "-f", "${Package}\\t${Status}\\t${Version}\\n", "php*-cli", "python3*", "nodejs", ...enginePackages], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
  const dpkgRead = listed.ok || (listed.code === 1 && /no packages found/i.test(listed.stderr));
  if (!dpkgRead) problems.push({ source: "dpkg", message: "Ubuntu's list of installed packages could not be read" });
  const installed = parseDpkgQuery(listed.stdout);
  const php = interpreterLines(installed, /^php(\d+\.\d+)-cli$/);
  const python = interpreterLines(installed, /^python(3\.\d+)$/);
  const engine = enginePackages.find((name) => name in installed) ?? null;
  const [upgradable, policy, stamp, phpLink, pythonLink] = await Promise.all([
    run("/usr/bin/apt", ["list", "--upgradable"], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }),
    run(aptCache, ["policy", "php-cli", ...php.map((entry) => entry.package), ...python.map((entry) => entry.package), "nodejs", ...(engine ? [engine] : [])], { timeout: 30_000 }),
    newestOf(listsStamps),
    realpath("/usr/bin/php").catch(() => null), realpath("/usr/bin/python3").catch(() => null),
  ]);
  if (!upgradable.ok || !policy.ok) problems.push({ source: "apt", message: "Ubuntu's list of updates could not be read" });
  const waiting = parseUpgradable(upgradable.stdout);
  let sources = {};
  if (waiting.length) {
    const map = await run(dpkgQuery, ["-W", "-f", "${Package}\\t${source:Package}\\n", ...waiting.map((item) => item.name)], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    sources = parseSourceMap(map.stdout);
  }
  const offered = parseAptPolicy(policy.stdout);
  const isSecurity = (item) => /security/i.test(item.suite);
  const engineUpdates = engine ? waiting.filter((item) => dockerPackages.has(item.name)) : [];
  const interpreter = (entry, source, inUse) => {
    // Every package built from the same source moves together: php8.5-cli without php8.5-common is no update.
    const packages = waiting.filter((item) => (sources[item.name] ?? item.name) === source);
    return { ...entry, upstream: upstreamVersion(entry.version), candidate: offered[entry.package]?.candidate ?? null, inUse, updates: packages.map((item) => item.name), security: packages.some(isSecurity) };
  };
  return {
    architecture, node,
    php: { lines: php.map((entry) => interpreter(entry, `php${entry.line}`, phpLink !== null && path.basename(phpLink) === `php${entry.line}`)), offered: offered["php-cli"]?.candidate ? lineOf(upstreamVersion(String(offered["php-cli"].candidate).replace(/\+.*$/, ""))) : null, offeredVersion: offered["php-cli"]?.candidate ?? null },
    python: { lines: python.map((entry) => interpreter(entry, `python${entry.line}`, pythonLink !== null && path.basename(pythonLink) === `python${entry.line}`)) },
    ubuntuNode: installed.nodejs ? { version: installed.nodejs, upstream: upstreamVersion(installed.nodejs), candidate: offered.nodejs?.candidate ?? null } : null,
    docker: engine ? { package: engine, version: installed[engine], upstream: upstreamVersion(installed[engine]), candidate: offered[engine]?.candidate ?? null, updates: engineUpdates.map((item) => item.name), security: engineUpdates.some(isSecurity) } : null,
    packages: waiting.map((item) => ({ name: item.name, version: item.candidate, security: isSecurity(item) })),
    listsReadAt: stamp, problems,
  };
}
