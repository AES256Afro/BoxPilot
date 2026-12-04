import { access, mkdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { writeManagedFile as writeFile } from "../managed-files.mjs";
import { fixedRun } from "../exec.mjs";
import { cleanServedPath, homeThroughLink, readLoginHomes } from "./served-folder.mjs";
import { backupDestinationPaths } from "../backup-mount.mjs";

/**
 * Root-side NFS server tasks executed by scripts/boxpilot-run.mjs.
 *
 * Exports live in /etc/exports.d/boxpilot.exports (one file BoxPilot owns; /etc/exports is
 * left alone). NFSv4 only, so a single port (2049) is enough and the firewall's "NFS" preset
 * covers it. By default exports are offered to the Tailscale range (100.64.0.0/10) only;
 * "lan" scope adds the directly connected IPv4 subnets. Clients are squashed to the folder
 * owner so writes just work, the same rule the Samba file server uses.
 */

export const exportsPath = "/etc/exports.d/boxpilot.exports";
export const nfsConfPath = "/etc/nfs.conf.d/boxpilot.conf";
export const managedMarker = "# Managed by BoxPilot";
export const tailscaleRange = "100.64.0.0/10";
export const scopes = Object.freeze(["tailscale", "lan"]);
// M72: both backup destinations, the old /mnt/boxpilot-backup too; an operator alone must not export either.
export const exportPathDenyPrefixes = Object.freeze(["/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/run", "/var/run", "/opt", "/snap", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var/lib/libvirt", "/var/lib/docker", "/var/lib/boxpilot", "/var/lib/boxpilot-managed", "/var/lib/docker", "/var/lib/nfs", ...backupDestinationPaths]);
export const maxExports = 32;

const binaries = {
  exportfs: "/usr/sbin/exportfs",
  systemctl: process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl",
  ip: "/usr/sbin/ip",
  ss: "/usr/bin/ss",
};

function cleanPath(value) {
  // Quoted in the exports file, so no whitespace or quote inside it either.
  return cleanServedPath(value, exportPathDenyPrefixes, { forbidden: /[\0\r\n\s"]/ });
}

export function validateNfsConfig({ scope = "tailscale", exports = [] } = {}) {
  if (!scopes.includes(scope)) return "scope must be tailscale or lan";
  if (!Array.isArray(exports)) return "exports must be a list";
  if (exports.length > maxExports) return `at most ${maxExports} exports`;
  const seen = new Set();
  for (const entry of exports) {
    if (!entry || typeof entry !== "object") return "each export must be an object";
    const path = cleanPath(entry.path);
    if (path === null) return `export "${entry.path}": path must be an absolute folder outside system locations`;
    if (seen.has(path)) return `folder ${path} is exported twice`;
    seen.add(path);
    if (entry.readOnly !== undefined && typeof entry.readOnly !== "boolean") return `export ${path}: readOnly must be true or false`;
  }
  return null;
}

/** Render the exports file. Pure; `owners` maps path → { uid, gid } for squashing. */
export function renderExports({ scope = "tailscale", lanSubnets = [], exports = [], owners = {} } = {}) {
  const clients = [tailscaleRange, ...(scope === "lan" ? lanSubnets : [])];
  const lines = [managedMarker, "# Edit from the BoxPilot Storage page; manual changes here are overwritten on Apply.", ""];
  for (const entry of exports) {
    const path = cleanPath(entry.path) ?? entry.path;
    // A root-owned folder must squash to nobody: anonuid=0 would make every client root inside the export.
    const recorded = owners[path];
    const owner = recorded && recorded.uid !== 0 && recorded.gid !== 0 ? recorded : { uid: 65534, gid: 65534 };
    const options = [entry.readOnly ? "ro" : "rw", "sync", "no_subtree_check", "all_squash", `anonuid=${owner.uid}`, `anongid=${owner.gid}`].join(",");
    lines.push(`"${path}" ${clients.map((client) => `${client}(${options})`).join(" ")}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Parse an exports file back into { managed, exports: [{ path, readOnly, clients }] }. */
export function parseExports(content) {
  const text = String(content ?? "");
  const exports = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^"([^"]+)"\s+(.*)$|^(\S+)\s+(.*)$/);
    if (!match) continue;
    const path = match[1] ?? match[3];
    const rest = match[2] ?? match[4] ?? "";
    const clients = [...rest.matchAll(/(\S+?)\(([^)]*)\)/g)].map((hit) => ({ spec: hit[1], options: hit[2].split(",") }));
    exports.push({ path, readOnly: clients.length > 0 && clients.every((client) => client.options.includes("ro")), clients: clients.map((client) => client.spec) });
  }
  return { managed: text.startsWith(managedMarker), exports };
}

async function lanSubnetsFrom(run) {
  const result = await run(binaries.ip, ["-j", "-4", "route", "show"], { timeout: 10_000 });
  if (!result.ok) return [];
  try {
    return [...new Set(JSON.parse(result.stdout)
      .filter((route) => route.scope === "link" && typeof route.dst === "string" && route.dst.includes("/") && !/^(tailscale|docker|br-|virbr|veth|lo)/.test(route.dev ?? ""))
      .map((route) => route.dst))];
  } catch { return []; }
}

const tail = (text) => String(text ?? "").split("\n").filter(Boolean).slice(-3).join(" ");

/**
 * Undo a rejected apply, one step at a time, and say what each step did (M73). The message used to
 * say "restored the previous file" on a first apply, when there was no previous file: the rejected
 * one stayed, nfs.conf.d kept BoxPilot's settings, and nfs-server stayed switched on.
 * @param {{ previous: string | null, previousConf: string | null, wasEnabled: boolean }} before
 * @param {{ run: typeof fixedRun, files: any }} dependencies
 * @returns {Promise<string[]>} one sentence per step, for the job's error
 */
async function putBackNfs({ previous, previousConf, wasEnabled }, { run, files }) {
  const steps = [];
  let restoredAll = true;
  const attempt = async (done, failed, action) => {
    try { await action(); steps.push(done); } catch (error) { restoredAll = false; steps.push(`${failed} (${error.message})`); }
  };
  if (previous !== null) await attempt("Put the previous exports file back", `Could not put the previous exports file back, so the rejected one is still at ${exportsPath}`, () => files.writeFile(exportsPath, previous, { mode: 0o644 }));
  else await attempt("There was no exports file before, so the rejected one was removed", `There was no exports file before, and the rejected one could not be removed, so it is still at ${exportsPath}`, () => files.unlink(exportsPath));
  if (previousConf !== null) await attempt(`put the previous ${nfsConfPath} back`, `could not put the previous ${nfsConfPath} back`, () => files.writeFile(nfsConfPath, previousConf, { mode: 0o644 }));
  else await attempt(`removed ${nfsConfPath}`, `could not remove ${nfsConfPath}`, () => files.unlink(nfsConfPath));
  const reload = await run(binaries.exportfs, ["-ra"], { timeout: 30_000 });
  steps.push(!reload.ok ? `exportfs could not reload what is there now (${tail(reload.stderr) || "failed"})` : restoredAll ? "the NFS server exports what it did before" : "exportfs reloaded what is there now");
  if (!wasEnabled) {
    const stop = await run(binaries.systemctl, ["disable", "--now", "nfs-server"], { timeout: 60_000 });
    steps.push(stop.ok ? "the NFS server was switched off again, as it was before" : `the NFS server could not be switched off again (${tail(stop.stderr) || "systemctl failed"}), so it is still running`);
  }
  return steps;
}

/** Write exports, validate with exportfs, start the server, verify it listens. */
export async function nfsApply({ scope = "tailscale", exports = [] } = {}, { run = fixedRun, log = null, files = { readFile, writeFile, rename, mkdir, stat, access, realpath, unlink } } = {}) {
  const problem = validateNfsConfig({ scope, exports });
  if (problem) throw new Error(`Invalid configuration: ${problem}`);
  const installed = await files.access(binaries.exportfs).then(() => true, () => false);
  if (!installed) throw new Error("The NFS server is not installed; install nfs-kernel-server from the Storage page first");
  const owners = {};
  // Every login account's home, not only /home's: a link must not reach one the path as written does not.
  const homes = await readLoginHomes(files.readFile);
  for (const entry of exports) {
    const path = cleanPath(entry.path);
    // The kernel exports what the path leads to, links and all.
    const real = typeof files.realpath === "function" ? await files.realpath(path) : path;
    if (cleanPath(real) !== real) throw new Error(`export ${path} leads to ${real}, a system location BoxPilot does not export`);
    const linked = homeThroughLink(path, real, homes);
    if (linked) throw new Error(`export ${linked}`);
    const info = await files.stat(path);
    if (!info.isDirectory()) throw new Error(`${path} is not a folder`);
    if (info.uid !== 0) owners[path] = { uid: info.uid, gid: info.gid };
    else log?.(`${path} is owned by root, so clients are mapped to nobody there; give the folder to a normal user to allow writes`, "stderr");
  }
  const lanSubnets = scope === "lan" ? await lanSubnetsFrom(run) : [];
  if (scope === "lan" && !lanSubnets.length) throw new Error("Could not determine the LAN subnet (no link route)");
  const previous = await files.readFile(exportsPath, "utf8").catch(() => null);
  const previousConf = await files.readFile(nfsConfPath, "utf8").catch(() => null);
  // Whether the server was switched on before this apply: a rejected first apply turns it off again.
  const wasEnabled = (await run(binaries.systemctl, ["is-enabled", "--quiet", "nfs-server"], { timeout: 15_000 })).ok;
  await files.mkdir("/etc/exports.d", { recursive: true, mode: 0o755 });
  await files.mkdir("/etc/nfs.conf.d", { recursive: true, mode: 0o755 });
  await files.writeFile(nfsConfPath, `${managedMarker}\n[nfsd]\nvers3=n\nvers4=y\n`, { mode: 0o644 });
  const rendered = renderExports({ scope, lanSubnets, exports, owners });
  await files.writeFile(`${exportsPath}.tmp`, rendered, { mode: 0o644 });
  await files.rename(`${exportsPath}.tmp`, exportsPath);
  const enable = await run(binaries.systemctl, ["enable", "--now", "nfs-server"], { timeout: 60_000 });
  if (!enable.ok) throw new Error(`Could not start the NFS server: ${tail(enable.stderr)}`);
  const reexport = await run(binaries.exportfs, ["-ra"], { timeout: 30_000 });
  if (!reexport.ok || /exportfs:.*(error|failed|does not exist|invalid)/i.test(`${reexport.stderr}${reexport.stdout}`)) {
    const steps = await putBackNfs({ previous, previousConf, wasEnabled }, { run, files });
    throw new Error(`exportfs rejected the exports: ${tail(reexport.stderr) || tail(reexport.stdout)}. ${steps.join("; ")}.`);
  }
  log?.(`Wrote ${exportsPath}: ${exports.length} export(s) for ${[tailscaleRange, ...lanSubnets].join(", ")}`, "stdout");
  const listing = await run(binaries.exportfs, ["-v"], { timeout: 15_000 });
  const listening = await run(binaries.ss, ["-H", "-l", "-n", "-t"], { timeout: 10_000 });
  const bound = listening.ok ? listening.stdout.split("\n").filter((line) => /:2049\s/.test(line)).map((line) => line.trim().split(/\s+/)[3]).filter(Boolean) : [];
  return { applied: true, scope, exports: exports.map((entry) => cleanPath(entry.path)), clients: [tailscaleRange, ...lanSubnets], listening: bound, exported: listing.ok ? listing.stdout.split("\n").filter(Boolean) : [], owners };
}
