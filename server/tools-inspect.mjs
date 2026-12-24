/**
 * Composer and the pipx tools on this server, read by the helper from their files: nothing here runs
 * them. The global npm packages are read with the Node.js they belong to (runtimes-inspect.mjs).
 *
 * pipx keeps its tools per person, in their home, and those of the whole server in /opt/pipx. The
 * homes are read here as root, so each file is checked to be a plain one of a sane size first: what
 * is in a home is its owner's to replace, with a pipe that never ends for instance.
 */
import { constants, lstat, open, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parseDpkgQuery } from "./ops/apt.mjs";
import { parseAptPolicy, upstreamVersion } from "./runtimes-inspect.mjs";

export const composerFile = "/usr/local/bin/composer";
export const serverPipx = "/opt/pipx";
/** Where pipx puts a person's tools: its place since 1.2, and the one before. */
const personPipx = [path.join(".local", "share", "pipx"), path.join(".local", "pipx")];
const maxComposerBytes = 20 * 1024 * 1024;
const maxMetadataBytes = 1024 * 1024;
const homeWaitMs = 8_000;

const noLogin = /(?:nologin|false|sync|halt|shutdown)$/;
/** The accounts of people, and root: who can have pipx tools of their own. */
export function peopleFrom(passwd) {
  return String(passwd ?? "").split("\n").map((line) => line.split(":")).filter((fields) => fields.length >= 7).flatMap(([name, , uid, , , home, shell]) => (
    (Number(uid) === 0 || Number(uid) >= 1000) && home?.startsWith("/") && home !== "/" && !noLogin.test(shell.trim()) ? [{ name, uid: Number(uid), home: home.replace(/\/+$/, "") }] : []));
}

/** Checked on the open file, not on its name, which could lead elsewhere a moment later. */
async function readPlain(file, limit) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    return info.isFile() && info.size <= limit ? await handle.readFile() : null;
  } finally { await handle.close(); }
}

/** Composer says its version inside its own file, so it need not be run as root to be asked. */
export async function readComposerFile(file = composerFile) {
  const info = await lstat(file).catch(() => null);
  if (!info) return null;
  if (!info.isFile()) return { path: file, version: null, problem: `${file} is a link, so something else keeps it up to date` };
  const content = await readPlain(file, maxComposerBytes);
  const version = content?.toString("latin1").match(/const VERSION = '(\d{1,5}\.\d{1,5}\.\d{1,5})'/)?.[1] ?? null;
  return { path: file, version, problem: version ? null : `${file} is not a released Composer` };
}

/** The tools in one pipx folder, by the record pipx keeps beside each. */
export async function pipxTools(folder) {
  const venvs = path.join(folder, "venvs");
  const names = (await readdir(venvs, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
  const tools = [];
  for (const venv of names) {
    let main = null; let python = null;
    try {
      const parsed = JSON.parse(String(await readPlain(path.join(venvs, venv, "pipx_metadata.json"), maxMetadataBytes)));
      main = parsed?.main_package; python = parsed?.python_version;
    } catch { /* a half-made one is still listed, as one whose version is not known */ }
    const name = typeof main?.package === "string" ? main.package.slice(0, 100) : venv;
    const from = typeof main?.package_or_url === "string" ? main.package_or_url : null;
    tools.push({
      venv, name, version: typeof main?.package_version === "string" ? main.package_version.slice(0, 64) : null, pinned: main?.pinned === true,
      python: typeof python === "string" ? python.replace(/^Python\s+/, "").slice(0, 32) : null,
      // `name`, `name==1.0` and `name[extra]` come from PyPI; a path, a URL or a git address does not.
      fromPypi: from === null ? Boolean(main) : /^[A-Za-z0-9._-]+(?:\[[^\]/]*\])?\s*(?:[=<>!~].*)?$/.test(from),
      apps: Array.isArray(main?.apps) ? main.apps.filter((app) => typeof app === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(app)).slice(0, 20) : [],
    });
  }
  return tools;
}

/** A home on a drive that does not answer must not hold up the page. */
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("it did not answer in time")), ms); })]).finally(() => clearTimeout(timer));
};

/** Every place a person's tools can be in. */
export const pipxFoldersOf = (home) => personPipx.map((place) => path.join(home, place));

/**
 * @param {{ run: (binary: string, args?: string[], options?: any) => Promise<any>, passwd?: string, composer?: string, shared?: string, waitMs?: number }} options
 */
export async function inspectTools({ run, passwd = "/etc/passwd", composer = composerFile, shared = serverPipx, waitMs = homeWaitMs }) {
  const problems = [];
  const people = peopleFrom(await readFile(passwd, "utf8").catch(() => ""));
  const [own, listed, policy, common, ...homes] = await Promise.all([
    readComposerFile(composer),
    run("/usr/bin/dpkg-query", ["-W", "-f", "${Package}\\t${Status}\\t${Version}\\n", "composer", "pipx"], { timeout: 30_000 }),
    run("/usr/bin/apt-cache", ["policy", "composer", "pipx"], { timeout: 30_000 }),
    pipxTools(shared),
    ...people.map(async ({ name, home }) => {
      try { return { owner: name, tools: (await within(Promise.all(pipxFoldersOf(home).map(pipxTools)), waitMs)).flat() }; }
      catch (error) { problems.push({ source: "pipx", owner: name, message: `The pipx tools of ${name} could not be read: ${error.message}` }); return { owner: name, tools: [] }; }
    }),
  ]);
  const installed = parseDpkgQuery(listed.stdout);
  const offered = parseAptPolicy(policy.stdout);
  const ubuntu = (name) => ({ version: installed[name] ?? null, upstream: upstreamVersion(installed[name]), candidate: offered[name]?.candidate ?? null });
  return { composer: { own, ubuntu: ubuntu("composer") }, pipx: { ubuntu: ubuntu("pipx"), owners: [{ owner: null, tools: common }, ...homes].filter((entry) => entry.tools.length > 0) }, problems };
}
