/**
 * Node.js on this server: where the installer puts it, which copy BoxPilot runs on, and the record of
 * a switch to another one.
 *
 * `boxpilot-install.sh` unpacks Node into /opt/node-v<version> and links node, npm and npx from
 * /usr/local/bin; every BoxPilot unit starts /usr/local/bin/node. Nothing moved that link afterwards,
 * so a server kept the Node of its first install through every security release since. The tasks that
 * move it are in tasks/runtimes.mjs, and the switch itself, with its way back, in node-switch.mjs.
 *
 * Another line (Node 26 beside BoxPilot's 24) gets a folder of its own, a link /opt/node26 to it, and
 * the commands node26, npm26 and npx26. BoxPilot's own link is never pointed at another line: a new
 * line for BoxPilot comes with a BoxPilot release that was tested on it.
 */
import { readFile, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export const nodeRoot = process.env.BOXPILOT_NODE_ROOT ?? "/opt";
export const nodeLinkDirectory = process.env.BOXPILOT_NODE_LINK_DIRECTORY ?? "/usr/local/bin";
export const nodeSwitchFile = process.env.BOXPILOT_NODE_SWITCH_FILE ?? "/var/lib/boxpilot-managed/node-switch.json";
/** Written into a Node folder BoxPilot unpacked: only those are ever removed again. */
export const nodeMarkerFile = ".boxpilot-installed.json";
/** The units that run on it all the time; a switch restarts them and asks them how they are. */
export const nodeUnits = Object.freeze(["boxpilot-helper.service", "boxpilot.service"]);

const versionPattern = /^(\d{1,3})\.(\d{1,4})\.(\d{1,4})$/;
export const nodeVersionPattern = versionPattern;

/** `24.19.0` (or `v24.19.0`) as numbers; null for a prerelease or anything else. */
export function parseNodeVersion(value) {
  const match = String(value ?? "").trim().replace(/^v/, "").match(versionPattern);
  return match ? { version: match[0], major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
}

/** -1, 0 or 1; null when either is not a release number, so "cannot be compared" is never read as equal. */
export function compareNodeVersions(left, right) {
  const a = parseNodeVersion(left); const b = parseNodeVersion(right);
  if (!a || !b) return null;
  for (const key of ["major", "minor", "patch"]) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  return 0;
}

export const nodeFolder = (version, root = nodeRoot) => path.join(root, `node-v${version}`);

/** The version a path inside a Node folder belongs to: /opt/node-v24.19.0/bin/node is 24.19.0. */
export function versionOfNodePath(file, root = nodeRoot) {
  const relative = path.relative(root, String(file ?? ""));
  const match = relative.match(/^node-v(\d+\.\d+\.\d+)(?:[/\\]|$)/);
  return match ? match[1] : null;
}

/** Each global package of a Node folder: `lib/node_modules/<name>` and `lib/node_modules/@scope/<name>`. */
export async function globalPackages(folder, { list = readdir, read = readFile } = {}) {
  const modules = path.join(folder, "lib", "node_modules");
  const entries = await list(modules).catch(() => []);
  const names = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith(".")) continue;
    if (!entry.startsWith("@")) { names.push(entry); continue; }
    for (const scoped of (await list(path.join(modules, entry)).catch(() => [])).sort()) if (!scoped.startsWith(".")) names.push(`${entry}/${scoped}`);
  }
  const packages = [];
  for (const name of names) {
    let version = null;
    try {
      const parsed = JSON.parse(await read(path.join(modules, name, "package.json"), "utf8"));
      if (typeof parsed?.version === "string") version = parsed.version.slice(0, 64);
    } catch { /* a broken or half-removed package still counts as one that is there */ }
    packages.push({ name, version });
  }
  return packages;
}

/** Packages that come with Node itself: they are the new Node's own, not carried over from the old. */
export const bundledPackages = new Set(["npm", "corepack"]);

/** Node folders under /opt, newest first, with whether BoxPilot unpacked them. */
export async function nodeFolders({ root = nodeRoot, list = readdir, read = readFile } = {}) {
  const found = [];
  for (const entry of await list(root).catch(() => [])) {
    const version = entry.match(/^node-v(\d+\.\d+\.\d+)$/)?.[1];
    if (!version) continue;
    const folder = path.join(root, entry);
    let marker = null;
    try { marker = JSON.parse(await read(path.join(folder, nodeMarkerFile), "utf8")); } catch { /* the installer's, or the owner's */ }
    found.push({ version, folder, byBoxPilot: marker !== null, installedAt: typeof marker?.installedAt === "string" ? marker.installedAt : null });
  }
  return found.sort((left, right) => compareNodeVersions(right.version, left.version) ?? 0);
}

/**
 * The Node BoxPilot's link leads to, and whether BoxPilot may move it. It may not when
 * /usr/local/bin/node is no link into /opt/node-v<version>: somebody installed that Node another way.
 */
export async function boxpilotNode({ root = nodeRoot, linkDirectory = nodeLinkDirectory, resolve = realpath } = {}) {
  const link = path.join(linkDirectory, "node");
  let target;
  try { target = await resolve(link); } catch {
    return { link, path: null, version: null, folder: null, managed: false, problem: `${link} does not lead to a Node.js` };
  }
  const base = await resolve(root).catch(() => root);
  const version = versionOfNodePath(target, base);
  if (!version || target !== path.join(nodeFolder(version, base), "bin", "node")) {
    return { link, path: target, version: null, folder: null, managed: false, problem: `${link} leads to ${target}, which BoxPilot's installer did not put there` };
  }
  return { link, path: target, version, folder: nodeFolder(version, root), managed: true, problem: null };
}

/** Lines installed beside BoxPilot's: the links /opt/node<line>, and where each leads. */
export async function sideLines({ root = nodeRoot, list = readdir, link = readlink } = {}) {
  const lines = [];
  for (const entry of await list(root).catch(() => [])) {
    const line = entry.match(/^node(\d{1,3})$/)?.[1];
    if (!line) continue;
    const target = await link(path.join(root, entry)).catch(() => null);
    const version = target ? versionOfNodePath(path.resolve(root, target), root) : null;
    if (version && parseNodeVersion(version)?.major === Number(line)) lines.push({ line: Number(line), version, folder: nodeFolder(version, root) });
  }
  return lines.sort((left, right) => right.line - left.line);
}

/** What the last switch did, or null when there was none (or its record cannot be read). */
export async function readNodeSwitch({ file = nodeSwitchFile, read = readFile } = {}) {
  try {
    const value = JSON.parse(await read(file, "utf8"));
    if (!value || typeof value !== "object" || typeof value.state !== "string") return null;
    return value;
  } catch { return null; }
}
