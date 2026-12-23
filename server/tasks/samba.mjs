import { access, copyFile, lchown, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { writeFileDurably as writeFile } from "../durable-file.mjs";
import { fixedRun } from "../exec.mjs";
import { cleanServedPath, homeThroughLink, readLoginHomes } from "./served-folder.mjs";
import { backupDestinationPaths } from "../backup-mount.mjs";

/**
 * Root-side Samba (SMB file server) tasks executed by scripts/boxpilot-run.mjs.
 *
 * BoxPilot owns /etc/samba/smb.conf once it applies a configuration: the file is rendered
 * from a declarative set of shares, validated with testparm, and smbd is reloaded. By default
 * Samba binds only to loopback and tailscale0, so shares are reachable from the owner's
 * tailnet and from nothing else; "lan" scope adds the LAN interface. Samba users are Linux
 * accounts without a shell in the sambashare group; passwords go to smbpasswd on stdin.
 */

export const smbConfPath = "/etc/samba/smb.conf";
export const smbConfBackupPath = "/etc/samba/smb.conf.before-boxpilot";
export const managedMarker = "# Managed by BoxPilot";
export const shareNamePattern = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,30}$/;
export const workgroupPattern = /^[A-Za-z0-9_-]{1,15}$/;
export const sambaUsernamePattern = /^[a-z_][a-z0-9_-]{0,31}$/;
export const scopes = Object.freeze(["tailscale", "lan"]);
export const reservedShareNames = Object.freeze(["global", "homes", "printers", "print$", "ipc$"]);
// M72: both backup destinations, the old /mnt/boxpilot-backup too; an operator alone must not share either.
export const sharePathDenyPrefixes = Object.freeze(["/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/run", "/var/run", "/opt", "/snap", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var/lib/libvirt", "/var/lib/docker", "/var/lib/boxpilot", "/var/lib/boxpilot-managed", "/var/lib/docker", "/var/lib/samba", ...backupDestinationPaths]);
/** Written by useradd for the accounts sambaUserSet makes (system accounts, no shell, no home). */
const sambaAccountComment = "BoxPilot Samba user";
export const maxShares = 32;

const binaries = {
  smbd: "/usr/sbin/smbd",
  testparm: "/usr/bin/testparm",
  smbpasswd: "/usr/bin/smbpasswd",
  systemctl: process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl",
  getent: "/usr/bin/getent",
  findmnt: process.env.BOXPILOT_FINDMNT_BINARY ?? "/usr/bin/findmnt",
  groupadd: "/usr/sbin/groupadd",
  useradd: "/usr/sbin/useradd",
  usermod: "/usr/sbin/usermod",
  ip: "/usr/sbin/ip",
  ss: "/usr/bin/ss",
  find: "/usr/bin/find",
  du: "/usr/bin/du",
  rm: "/usr/bin/rm",
  aptGet: "/usr/bin/apt-get",
  aptCache: "/usr/bin/apt-cache",
  ufw: "/usr/sbin/ufw",
};

/**
 * Windows finds file servers with WS-Discovery, not the NetBIOS browsing Samba's nmbd speaks:
 * Windows 10 and 11 ship with SMB1 and the Computer Browser service off, so a healthy Samba
 * server is reachable by typing \\host\share but never appears under Network. wsdd answers the
 * discovery multicast on Samba's behalf, which is the whole of the difference.
 */
export const discoveryPorts = Object.freeze([
  { port: 3702, protocol: "udp", label: "WS-Discovery" },   // the multicast probe Windows sends
  { port: 5357, protocol: "tcp", label: "WS-Discovery metadata" }, // the reply Windows then fetches
]);

function cleanPath(value) {
  return cleanServedPath(value, sharePathDenyPrefixes);
}

/** The share's folder as the kernel will find it, refused when a link leads it somewhere protected. */
async function resolvedShareFolder(files, share, homes = []) {
  const path = cleanPath(share.path);
  const real = typeof files.realpath === "function" ? await files.realpath(path) : path;
  if (cleanPath(real) !== real) throw new Error(`share "${share.name}": ${path} leads to ${real}, a system location BoxPilot does not share`);
  const linked = homeThroughLink(path, real, homes);
  if (linked) throw new Error(`share "${share.name}": ${linked}`);
  return real;
}

/** Validate the declarative configuration; returns null or a message. */
export function validateSambaConfig({ workgroup = "WORKGROUP", scope = "tailscale", shares = [] } = {}) {
  if (!workgroupPattern.test(String(workgroup))) return "workgroup may use letters, digits, underscore, hyphen (max 15)";
  if (!scopes.includes(scope)) return "scope must be tailscale or lan";
  if (!Array.isArray(shares)) return "shares must be a list";
  if (shares.length > maxShares) return `at most ${maxShares} shares`;
  const names = new Set();
  for (const share of shares) {
    if (!share || typeof share !== "object") return "each share must be an object";
    if (typeof share.name !== "string" || !shareNamePattern.test(share.name) || reservedShareNames.includes(share.name.toLowerCase())) return `share name "${share.name}" is invalid`;
    if (names.has(share.name.toLowerCase())) return `share name "${share.name}" is used twice`;
    names.add(share.name.toLowerCase());
    if (cleanPath(share.path) === null) return `share "${share.name}": path must be an absolute folder outside system locations`;
    if (share.comment !== undefined && share.comment !== null && (typeof share.comment !== "string" || share.comment.length > 80 || /[\r\n]/.test(share.comment))) return `share "${share.name}": comment is too long`;
    // In smb.conf a line ending in a backslash runs on into the next, and %h in a path is replaced.
    if (share.comment?.trim().endsWith("\\")) return `share "${share.name}": the comment cannot end in a backslash`;
    if (/%[A-Za-z$(]/.test(share.path)) return `share "${share.name}": Samba replaces a % and the letter after it in a path, so this folder cannot be shared under its own name`;
    for (const flag of ["readOnly", "guest", "recycle"]) if (share[flag] !== undefined && typeof share[flag] !== "boolean") return `share "${share.name}": ${flag} must be true or false`;
    if (share.users !== undefined && !(Array.isArray(share.users) && share.users.every((user) => typeof user === "string" && sambaUsernamePattern.test(user)))) return `share "${share.name}": users must be a list of usernames`;
    if (share.guest && share.users?.length) return `share "${share.name}": a guest share cannot also be limited to users`;
  }
  return null;
}

/**
 * Samba 4.22 added SMB3 directory leases and turns them on by default. With them on (seen on
 * 4.23.6), Windows gets "Insufficient system resources" (0x800705AA) when it makes a folder inside
 * a folder it has just made over the share: smbd cannot record the new folder's lease
 * ("leases_db_do_locked_fn: ndr_push_struct_blob_failed" in its log) and answers
 * STATUS_INSUFFICIENT_RESOURCES, so Explorer stops copying any folder tree. Turning them off costs
 * only how long Windows may cache a folder's listing. Older Samba does not know the option and logs
 * a warning about it on every start, so it is written only where smbd is 4.22 or later.
 */
const directoryLeasesSince = { major: 4, minor: 22 };

/** Whether this smbd has directory leases to turn off. An unreadable version counts as yes: older Samba only ignores the line. */
async function smbdHasDirectoryLeases(run) {
  const result = await run(binaries.smbd, ["--version"], { timeout: 10_000 }).catch(() => null);
  const version = /Version\s+(\d+)\.(\d+)/.exec(result?.ok ? result.stdout : "");
  if (!version) return true;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > directoryLeasesSince.major || (major === directoryLeasesSince.major && minor >= directoryLeasesSince.minor);
}

/** Render smb.conf. Pure, so the preview and the applied file are the same text. */
export function renderSmbConf({ workgroup = "WORKGROUP", scope = "tailscale", lanInterface = null, shares = [], forceUsers = {}, directoryLeasesOff = true } = {}) {
  const interfaces = ["lo", "tailscale0", ...(scope === "lan" && lanInterface ? [lanInterface] : [])];
  const lines = [
    managedMarker,
    "# Edit shares from the BoxPilot Storage page; manual changes here are overwritten on Apply.",
    "",
    "[global]",
    `   workgroup = ${workgroup}`,
    "   server string = %h (BoxPilot)",
    "   server role = standalone server",
    `   interfaces = ${interfaces.join(" ")}`,
    "   bind interfaces only = yes",
    "   smb ports = 445",
    `   disable netbios = ${scope === "lan" ? "no" : "yes"}`,
    "   security = user",
    // A session as root writes anywhere a share reaches, whatever the folder's owner.
    "   invalid users = root",
    "   map to guest = Bad User",
    "   guest account = nobody",
    "   server min protocol = SMB2_02",
    "   server smb encrypt = desired",
    ...(directoryLeasesOff ? ["   smb3 directory leases = no"] : []),
    "   logging = file",
    "   log file = /var/log/samba/log.%m",
    "   max log size = 1000",
    "   vfs objects = fruit streams_xattr",
    "   fruit:metadata = stream",
    "   fruit:model = MacSamba",
    "   fruit:veto_appledouble = no",
    "   fruit:nfs_aces = no",
    "   fruit:wipe_intentionally_left_blank_rfork = yes",
    "   fruit:delete_empty_adfiles = yes",
    "   fruit:posix_rename = yes",
    "   load printers = no",
    "   printing = bsd",
    "   printcap name = /dev/null",
    "   disable spoolss = yes",
  ];
  for (const share of shares) {
    lines.push("", `[${share.name}]`, `   comment = ${share.comment?.trim() || share.name}`, `   path = ${cleanPath(share.path) ?? share.path}`, "   browseable = yes", `   read only = ${share.readOnly ? "yes" : "no"}`, `   guest ok = ${share.guest ? "yes" : "no"}`);
    if (!share.guest && share.users?.length) lines.push(`   valid users = ${share.users.join(" ")}`);
    if (forceUsers[share.name]) lines.push(`   force user = ${forceUsers[share.name]}`);
    lines.push("   force group = sambashare", "   create mask = 0664", "   directory mask = 0775");
    // Recycle bin: a delete over the network moves the file into a hidden .recycle folder on the
    // share instead of erasing it, so an accidental delete from another machine is recoverable.
    // recycle is listed last so it is the module that actually performs the unlink (as a move).
    if (share.recycle) lines.push(
      "   vfs objects = fruit streams_xattr recycle",
      "   recycle:repository = .recycle",
      "   recycle:keeptree = yes",
      "   recycle:versions = yes",
      "   recycle:touch = yes",
      "   recycle:directory_mode = 0770",
      "   recycle:exclude = *.tmp|~$*",
      "   recycle:maxsize = 0",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Parse smb.conf back into the declarative shape (for the Storage page). */
export function parseSmbConf(content) {
  const text = String(content ?? "");
  const sections = new Map();
  let current = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = line.match(/^\[(.+)\]$/);
    if (header) { current = header[1]; if (!sections.has(current)) sections.set(current, {}); continue; }
    const pair = line.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (pair && current) sections.get(current)[pair[1].trim().toLowerCase()] = pair[2].trim();
  }
  const global = sections.get("global") ?? {};
  const yes = (value) => /^(yes|true|1)$/i.test(String(value ?? ""));
  const interfaces = (global.interfaces ?? "").split(/\s+/).filter(Boolean);
  const shares = [];
  for (const [name, values] of sections) {
    // Ubuntu ships [printers] and [print$]; adopting them into the draft would make every Apply fail.
    if (name === "global" || reservedShareNames.includes(name.toLowerCase()) || !values.path) continue;
    shares.push({
      name,
      path: values.path,
      comment: values.comment ?? null,
      readOnly: values["read only"] !== undefined ? yes(values["read only"]) : values.writable !== undefined ? !yes(values.writable) : true,
      guest: yes(values["guest ok"]),
      users: (values["valid users"] ?? "").split(/[\s,]+/).filter(Boolean),
      forceUser: values["force user"] ?? null,
      recycle: (values["vfs objects"] ?? "").split(/\s+/).includes("recycle"),
    });
  }
  return {
    managed: text.startsWith(managedMarker),
    workgroup: global.workgroup ?? "WORKGROUP",
    scope: interfaces.some((name) => name !== "lo" && name !== "tailscale0") || (interfaces.length === 0 && text.length > 0 && !text.startsWith(managedMarker)) ? "lan" : "tailscale",
    interfaces,
    directoryLeases: global["smb3 directory leases"] ?? null,
    shares,
  };
}

async function defaultLanInterface(run) {
  const result = await run(binaries.ip, ["-j", "-4", "route", "show", "default"], { timeout: 10_000 });
  try { return result.ok ? JSON.parse(result.stdout)[0]?.dev ?? null : null; } catch { return null; }
}

async function ownerOf(run, files, directory) {
  const info = await files.stat(directory);
  if (!info.isDirectory()) throw new Error(`${directory} is not a folder`);
  if (info.uid === 0) return null;
  const entry = await run(binaries.getent, ["passwd", String(info.uid)], { timeout: 10_000 });
  return entry.ok && entry.stdout ? entry.stdout.split(":")[0] : null;
}

const tail = (text) => String(text ?? "").split("\n").filter(Boolean).slice(-3).join(" ");

/** Render, validate, and apply the whole configuration; reload smbd; verify it listens. */
export async function sambaApply({ workgroup = "WORKGROUP", scope = "tailscale", shares = [] } = {}, { run = fixedRun, log = null, files = { readFile, writeFile, rename, copyFile, stat, access, realpath, unlink } } = {}) {
  const problem = validateSambaConfig({ workgroup, scope, shares });
  if (problem) throw new Error(`Invalid configuration: ${problem}`);
  const installed = await files.access(binaries.smbd).then(() => true, () => false);
  if (!installed) throw new Error("Samba is not installed; install it from the Storage page first");
  const forceUsers = {};
  // Every login account's home, not only /home's: a link must not reach one the path as written does not.
  const homes = await readLoginHomes(files.readFile);
  for (const share of shares) {
    const owner = await ownerOf(run, files, await resolvedShareFolder(files, share, homes));
    if (owner) forceUsers[share.name] = owner;
    else log?.(`${share.path} is owned by root: every user will be read-only there unless you change the folder's owner`, "stderr");
  }
  const lanInterface = scope === "lan" ? await defaultLanInterface(run) : null;
  if (scope === "lan" && !lanInterface) throw new Error("Could not determine the LAN interface (no default route)");
  const group = await run(binaries.getent, ["group", "sambashare"], { timeout: 10_000 });
  if (!group.ok || !group.stdout) await run(binaries.groupadd, ["--system", "sambashare"], { timeout: 10_000 });
  const previous = await files.readFile(smbConfPath, "utf8").catch(() => null);
  if (previous !== null && !previous.startsWith(managedMarker)) {
    await files.copyFile(smbConfPath, smbConfBackupPath);
    log?.(`Kept the original ${smbConfPath} as ${smbConfBackupPath}`, "stdout");
  }
  const directoryLeasesOff = await smbdHasDirectoryLeases(run);
  const rendered = renderSmbConf({ workgroup, scope, lanInterface, shares, forceUsers, directoryLeasesOff });
  await files.writeFile(`${smbConfPath}.tmp`, rendered, { mode: 0o644 });
  await files.rename(`${smbConfPath}.tmp`, smbConfPath);
  const check = await run(binaries.testparm, ["-s", "--suppress-prompt", smbConfPath], { timeout: 30_000 });
  if (!check.ok) {
    // M73: the message says what the put-back did. With no smb.conf before, there is nothing to
    // restore: the rejected file is removed, and if that fails the message says it is still there.
    let putBack;
    if (previous !== null) {
      putBack = await Promise.resolve(files.writeFile(smbConfPath, previous, { mode: 0o644 })).then(
        () => "put the previous smb.conf back",
        (error) => `could not put the previous smb.conf back (${error.message}); the rejected file is still at ${smbConfPath}`);
    } else {
      putBack = await Promise.resolve().then(() => files.unlink(smbConfPath)).then(
        () => `there was no smb.conf before, so the rejected one was removed`,
        (error) => `there was no smb.conf before, and the rejected one could not be removed (${error.message}); it is still at ${smbConfPath}`);
    }
    throw new Error(`Samba rejected the configuration (${putBack}): ${tail(check.stderr)}`);
  }
  log?.(`Wrote ${smbConfPath}: ${shares.length} share(s), interfaces ${["lo", "tailscale0", ...(lanInterface ? [lanInterface] : [])].join(" ")}`, "stdout");
  const enable = await run(binaries.systemctl, ["enable", "--now", "smbd"], { timeout: 60_000 });
  if (!enable.ok) throw new Error(`Could not start smbd: ${tail(enable.stderr)}`);
  // M73: a failed reload leaves smbd serving the shares it had, while the job would say these were applied.
  const reload = await run(binaries.systemctl, ["reload-or-restart", "smbd"], { timeout: 60_000 });
  if (!reload.ok) throw new Error(`Wrote ${smbConfPath}, but smbd did not load it: ${tail(reload.stderr)}`);
  /** @type {string[]} */
  const warnings = [];
  // nmbd answers NetBIOS names on the LAN. The shares work by address without it, so a failure here
  // is a warning the job shows rather than a failed apply (M73: it used to vanish).
  const nmbd = await run(binaries.systemctl, [scope === "lan" ? "enable" : "disable", "--now", "nmbd"], { timeout: 60_000 });
  if (!nmbd.ok) {
    const warning = scope === "lan"
      ? `The shares are applied, but nmbd did not start (${tail(nmbd.stderr) || "systemctl failed"}), so older computers may not find this server by name; it still answers at its address.`
      : `The shares are applied, but nmbd could not be stopped (${tail(nmbd.stderr) || "systemctl failed"}), so it may still announce this server's name on the LAN.`;
    warnings.push(warning);
    log?.(warning, "stderr");
  }
  let bound = await smbdListening(run);
  // A reload rereads smb.conf and keeps the sockets smbd already has. One the package started with
  // its own configuration listens on every address, and went on doing so after a tailnet-only
  // apply: the shares answered on the LAN the owner had left out. Listening anywhere at all is
  // never what this file asks for, so smbd is restarted to bind where it is told.
  if (bound.some(everyAddress)) {
    log?.("smbd was still listening on every address after the reload; restarting it so it listens only where smb.conf says", "stderr");
    const restart = await run(binaries.systemctl, ["restart", "smbd"], { timeout: 60_000 });
    if (!restart.ok) log?.(`Could not restart smbd: ${tail(restart.stderr)}`, "stderr");
    bound = await smbdListening(run);
    if (bound.some(everyAddress)) warnings.push(`smbd is still listening on every address (${bound.join(", ")}), not only where smb.conf says; restart Samba from Services.`);
  }
  return { applied: true, scope, workgroup, shares: shares.map((share) => share.name), interfaces: ["lo", "tailscale0", ...(lanInterface ? [lanInterface] : [])], listening: bound, forceUsers, ...(warnings.length ? { warnings } : {}) };
}

/** Where smbd listens on 445, as `ss` names each address. */
async function smbdListening(run) {
  const listening = await run(binaries.ss, ["-H", "-l", "-n", "-t"], { timeout: 10_000 });
  return listening.ok ? listening.stdout.split("\n").filter((line) => /:445\s/.test(line)).map((line) => line.trim().split(/\s+/)[3]).filter(Boolean) : [];
}

/** A listener on every address rather than an interface's: 0.0.0.0, [::] or *. */
const everyAddress = (address) => /^(0\.0\.0\.0|\[::\]|\*|\[::ffff:0\.0\.0\.0\]):445$/.test(address);

/** Filesystems that keep no owners: their mount decides who owns every file (see storage.writable). */
const ownerlessFilesystems = new Set(["exfat", "vfat", "ntfs", "ntfs3", "msdos"]);
/** The user apps run as and new drives are handed to (server/tasks/storage.mjs appUserId). */
const shareOwnerId = 1000;

/**
 * "Let people write to the share" (M35): Repair's fix for a read-write share served from a folder
 * root owns. Samba writes as the folder's owner (sambaApply gives each share its folder's owner as
 * the force user), so with root owning it there is nobody to write as, and every client is
 * read-only however the share is configured. This hands that one folder - not what is inside it -
 * to the user apps run as, and applies the shares again so the share writes as that user.
 *
 * A folder on an exFAT or NTFS drive cannot be handed over: those keep no owners, and the drive's
 * mount decides. That is refused with the fix that does work, before anything is changed.
 * @param {{ share?: string }} [parameters]
 */
export async function sambaShareWritable({ share } = {}, { run = fixedRun, log = null, files = { readFile, writeFile, rename, copyFile, stat, access, realpath, unlink }, chown = defaultChown } = {}) {
  if (typeof share !== "string" || !shareNamePattern.test(share)) throw new Error("Share name is invalid");
  const config = parseSmbConf(await files.readFile(smbConfPath, "utf8").catch(() => ""));
  if (!config.managed) throw new Error("BoxPilot does not manage this server's file sharing, so nothing was changed");
  const target = config.shares.find((entry) => entry.name === share);
  if (!target) throw new Error(`There is no share named ${share}`);
  if (target.readOnly) throw new Error(`${share} is shared read-only on purpose, so nothing was changed`);
  if (!cleanPath(target.path)) throw new Error(`${share}'s folder is in a system location BoxPilot does not hand over`);
  // The folder itself, with every link on the way resolved: root hands over what it finds there.
  const path = await resolvedShareFolder(files, target, await readLoginHomes(files.readFile));
  const info = await files.stat(path);
  if (!info.isDirectory()) throw new Error(`${path} is not a folder`);
  const where = await run(binaries.findmnt, ["--task", "1", "-n", "-o", "FSTYPE,TARGET", "-T", path], { timeout: 15_000 });
  const [fstype = "", mountpoint = ""] = where.ok ? where.stdout.trim().split(/\s+/) : [];
  if (ownerlessFilesystems.has(fstype.toLowerCase())) {
    throw new Error(`${path} is on ${mountpoint || "a drive"}, which is ${fstype} and keeps no owners, so the folder cannot be handed to anyone; the drive's mount decides. Use "Let apps write to the drive" for ${mountpoint || "it"} in Repair. Nothing was changed.`);
  }
  const account = await run(binaries.getent, ["passwd", String(shareOwnerId)], { timeout: 10_000 });
  const user = account.ok && account.stdout ? account.stdout.split(":")[0] : null;
  if (!user) throw new Error(`There is no user ${shareOwnerId} on this server to hand ${path} to, so nothing was changed`);
  if (info.uid === 0) {
    log?.(`$ chown ${user}:${user} ${path}`, "stdout");
    await chown(path, shareOwnerId, shareOwnerId);
    log?.(`${path} now belongs to ${user}; folders inside it keep their own owners`, "stdout");
  } else {
    log?.(`${path} already belongs to user ${info.uid}`, "stdout");
  }
  const applied = await sambaApply({
    workgroup: config.workgroup, scope: config.scope,
    shares: config.shares.map((entry) => ({ name: entry.name, path: entry.path, comment: entry.comment ?? null, readOnly: entry.readOnly, guest: entry.guest, users: entry.users ?? [], recycle: entry.recycle })),
  }, { run, log, files });
  const writesAs = applied.forceUsers?.[share] ?? null;
  if (!writesAs) throw new Error(`${path} was handed to ${user}, but the share still has nobody to write as; open Storage, File sharing to check it`);
  log?.(`${share} now writes as ${writesAs}`, "stdout");
  return { writable: true, share, path, owner: user, forceUser: writesAs };
}

// lchown, not chown: a symlink where the folder should be is never followed as root.
const defaultChown = (target, uid, gid) => lchown(target, uid, gid);

/**
 * Create or update a Samba user (a shell-less Linux account in sambashare). Password via stdin only.
 * @param {{ username?: string, password?: string }} [parameters]
 */
export async function sambaUserSet({ username, password } = {}, { run = fixedRun, log = null } = {}) {
  if (typeof username !== "string" || !sambaUsernamePattern.test(username)) throw new Error("Username must be lower-case letters, digits, underscore, or hyphen (max 32)");
  if (typeof password !== "string" || password.length < 8 || password.length > 128 || /[\r\n]/.test(password)) throw new Error("Password must be 8 to 128 characters");
  const existing = await run(binaries.getent, ["passwd", username], { timeout: 10_000 });
  // A file-server password for root, or for a service's own account (www-data, postgres), would sign
  // a client in as that account and write wherever it may. People's accounts (uid 1000 and up) and
  // the ones this task made earlier are the ones that get one.
  if (existing.ok && existing.stdout) {
    const [, , uid = "", , comment = ""] = existing.stdout.trim().split(":");
    if (username === "root" || Number(uid) === 0 || (Number(uid) < 1000 && comment !== sambaAccountComment)) {
      throw new Error(`${username} is a system account, so it gets no file-server password; add a new user for file sharing instead`);
    }
  } else if (username === "root") {
    throw new Error("root is a system account, so it gets no file-server password; add a new user for file sharing instead");
  }
  let created = false;
  if (!existing.ok || !existing.stdout) {
    const add = await run(binaries.useradd, ["--system", "--no-create-home", "--shell", "/usr/sbin/nologin", "--groups", "sambashare", "--comment", sambaAccountComment, username], { timeout: 30_000 });
    if (!add.ok) throw new Error(`Could not create the account: ${tail(add.stderr)}`);
    created = true;
    log?.(`Created Linux account ${username} (no shell, no home) in group sambashare`, "stdout");
  }
  /** @type {string[]} */
  const warnings = [];
  if (!created) {
    // M73: sambashare is the group every share writes as. Not being in it does not stop the
    // password working, so it is a warning the job shows, not a failure.
    const join = await run(binaries.usermod, ["-a", "-G", "sambashare", username], { timeout: 30_000 });
    if (!join.ok) {
      const warning = `${username} could not be added to the sambashare group (${tail(join.stderr) || "usermod failed"}), so it may not be able to write to the shares.`;
      warnings.push(warning);
      log?.(warning, "stderr");
    }
  }
  const set = await run(binaries.smbpasswd, ["-s", "-a", username], { timeout: 30_000, input: `${password}\n${password}\n` });
  if (!set.ok) throw new Error(`smbpasswd failed: ${tail(set.stderr) || tail(set.stdout)}`);
  // M73: an account with a password but left disabled cannot sign in, and the job used to report
  // "Samba password set" anyway. Enabling it is part of what this job promises.
  const enable = await run(binaries.smbpasswd, ["-e", username], { timeout: 30_000 });
  if (!enable.ok) throw new Error(`The Samba password for ${username} was saved, but the account could not be enabled, so it cannot sign in yet: ${tail(enable.stderr) || tail(enable.stdout) || "smbpasswd -e failed"}`);
  log?.(`Samba password set for ${username}`, "stdout");
  return { username, created, updated: !created, ...(warnings.length ? { warnings } : {}) };
}

/**
 * Remove the Samba password entry; the Linux account stays (it owns no files, but removal is the owner's call).
 * @param {{ username?: string }} [parameters]
 */
export async function sambaUserRemove({ username } = {}, { run = fixedRun, log = null } = {}) {
  if (typeof username !== "string" || !sambaUsernamePattern.test(username)) throw new Error("Username is invalid");
  const result = await run(binaries.smbpasswd, ["-x", username], { timeout: 30_000 });
  if (!result.ok && !/Failed to find entry|does not exist/i.test(`${result.stderr}${result.stdout}`)) throw new Error(`smbpasswd failed: ${tail(result.stderr)}`);
  log?.(`Removed Samba access for ${username}; the Linux account was kept`, "stdout");
  return { username, removed: true, accountKept: true };
}

/** The size of a share's recycle bin in bytes, or 0 if there is nothing recycled (or it cannot be read). */
export async function recycleSizeBytes(run, sharePath) {
  const base = cleanPath(sharePath);
  if (!base) return 0;
  const result = await run(binaries.du, ["-sb", "--", `${base}/.recycle`], { timeout: 15_000 }).catch(() => null);
  return result?.ok ? (Number.parseInt(result.stdout.split(/\s+/)[0], 10) || 0) : 0;
}

/**
 * Empty a share's recycle bin. With olderThanDays > 0 only files last touched before that are
 * removed (for a scheduled auto-clean); otherwise the whole .recycle folder is cleared. The path is
 * resolved from the applied smb.conf by share name, so only a real share's own .recycle is ever
 * touched, never an arbitrary path.
 * @param {{ share?: string, olderThanDays?: number }} [parameters]
 */
export async function sambaRecycleEmpty({ share, olderThanDays = 0 } = {}, { run = fixedRun, log = null, files = { readFile } } = {}) {
  if (typeof share !== "string" || !shareNamePattern.test(share)) throw new Error("Share name is invalid");
  const days = Number.isFinite(Number(olderThanDays)) ? Math.trunc(Number(olderThanDays)) : 0;
  if (days < 0 || days > 3650) throw new Error("olderThanDays must be between 0 and 3650");
  const config = parseSmbConf(await files.readFile(smbConfPath, "utf8").catch(() => ""));
  const entry = config.shares.find((row) => row.name === share);
  if (!entry) throw new Error(`No share named ${share} is configured`);
  const base = cleanPath(entry.path);
  if (!base) throw new Error(`Share ${share} has an unusable path`);
  const recycleDir = `${base}/.recycle`;
  const freedBytes = await recycleSizeBytes(run, base);
  if (days > 0) {
    const removed = await run(binaries.find, [recycleDir, "-type", "f", "-mtime", `+${days}`, "-delete"], { timeout: 300_000 });
    if (!removed.ok && !/No such file/i.test(removed.stderr)) throw new Error(`Could not clean the recycle bin: ${tail(removed.stderr)}`);
    // Best effort (M73): empty folders left behind take no space; the files were what was asked for.
    const folders = await run(binaries.find, [recycleDir, "-mindepth", "1", "-type", "d", "-empty", "-delete"], { timeout: 120_000 });
    if (!folders.ok && !/No such file/i.test(folders.stderr)) log?.(`Could not remove the recycle bin's empty folders: ${tail(folders.stderr)}`, "stderr");
  } else {
    const removed = await run(binaries.rm, ["-rf", "--", recycleDir], { timeout: 300_000 });
    if (!removed.ok) throw new Error(`Could not empty the recycle bin: ${tail(removed.stderr)}`);
  }
  log?.(`Emptied the recycle bin for ${share}${days ? ` (files older than ${days} days)` : ""}`, "stdout");
  return { emptied: true, share, path: recycleDir, olderThanDays: days, freedBytes };
}

/**
 * The discovery service's unit. Debian 13 and Ubuntu 26.04 split wsdd 0.8 into the `wsdd` tool and a
 * `wsdd-server` package that owns the service; earlier releases ship one `wsdd` package with
 * wsdd.service. The /usr/bin/wsdd binary is in both, so it says nothing about whether the daemon
 * can run: the unit that is installed is what decides, and it is what gets started and stopped.
 */
export const discoveryUnits = Object.freeze(["wsdd-server", "wsdd"]);
const unitDirectories = ["/etc/systemd/system", "/usr/lib/systemd/system", "/lib/systemd/system"];

async function installedDiscoveryUnit(files) {
  for (const unit of discoveryUnits) {
    for (const directory of unitDirectories) {
      if (await files.access(`${directory}/${unit}.service`).then(() => true, () => false)) return unit;
    }
  }
  return null;
}

/** Is a discovery service installed, and is it running? Read-only, used by samba.inspect to describe discovery. */
export async function discoveryState(run, files = { access }) {
  const unit = await installedDiscoveryUnit(files);
  if (!unit) return { installed: false, running: false, unit: null };
  const active = await run(binaries.systemctl, ["is-active", unit], { timeout: 10_000 }).catch(() => null);
  return { installed: true, running: active ? active.stdout.trim() === "active" : false, unit };
}

/** The package that provides the service here: wsdd-server where the release split it out, wsdd before. */
async function discoveryPackage(run) {
  const policy = await run(binaries.aptCache, ["policy", "wsdd-server"], { timeout: 30_000 }).catch(() => null);
  const candidate = policy?.ok ? /Candidate:\s*(\S+)/.exec(policy.stdout ?? "")?.[1] : null;
  return candidate && candidate !== "(none)" ? "wsdd-server" : "wsdd";
}

/**
 * Turn Windows discovery on or off. On: install wsdd if the box does not have it, enable the
 * service, and allow the two discovery ports so the multicast can actually arrive. Off: stop and
 * disable the service and withdraw those rules. Shares themselves are untouched either way —
 * this only decides whether Windows lists the server without being told its name.
 * @param {{ enabled?: boolean | string }} [parameters]
 */
export async function sambaDiscoverySet({ enabled = true } = {}, { run = fixedRun, log = null, files = { access, readFile } } = {}) {
  const on = enabled === true || enabled === "true";
  if (on) {
    // Discovery is a LAN thing: the ports are LAN-facing and wsdd multicasts this server's name to
    // every device on the network. On a tailnet-only file server the shares are deliberately not
    // reachable from the LAN, so opening them and announcing the host there is the opposite of what
    // was asked for. The scope lives in smb.conf, which is the only thing that decides it — the
    // button that offers this is hidden in other scopes, but a hidden button is not a check.
    const config = parseSmbConf(await files.readFile(smbConfPath, "utf8").catch(() => ""));
    if (config.managed && config.scope !== "lan") {
      throw new Error("This server shares over Tailscale only, so there is nothing on the LAN to discover. Switch sharing to \"Tailscale + LAN\" first if you want Windows to list it.");
    }
  }
  if (!on) {
    // Whichever release this is, the service is one of these; the other is simply not there.
    // M73: the unit this release lacks fails to disable, which is expected; what counts is whether
    // discovery is still running afterwards, read below.
    for (const unit of discoveryUnits) {
      const disabled = await run(binaries.systemctl, ["disable", "--now", unit], { timeout: 60_000 });
      if (!disabled.ok) log?.(`systemctl disable ${unit}: ${tail(disabled.stderr) || "failed"}`, "stdout");
    }
    const state = await discoveryState(run, files);
    if (state.running) throw new Error(`Could not stop ${state.unit}, so Windows still lists this server`);
    /** @type {string[]} */
    const warnings = [];
    for (const entry of discoveryPorts) {
      const removed = await run(binaries.ufw, ["--force", "delete", "allow", `${entry.port}/${entry.protocol}`], { timeout: 30_000 });
      // No ufw on this server means there is no rule to withdraw.
      if (!removed.ok && !/ENOENT/.test(removed.stderr)) {
        const warning = `Discovery is off, but the firewall rule for ${entry.port}/${entry.protocol} could not be removed (${tail(removed.stderr) || "ufw failed"}); remove it on the Firewall page.`;
        warnings.push(warning);
        log?.(warning, "stderr");
      }
    }
    log?.("Windows discovery is off; shares stay reachable by typing the server name", "stdout");
    return { enabled: false, ...state, ...(warnings.length ? { warnings } : {}) };
  }
  const before = await discoveryState(run, files);
  if (!before.installed) {
    const packageName = await discoveryPackage(run);
    log?.(`Installing ${packageName} so Windows can discover this server`, "stdout");
    const install = await run(binaries.aptGet, ["install", "-y", "--no-install-recommends", packageName], {
      timeout: 300_000,
      // NEEDRESTART_SUSPEND as well as DEBIAN_FRONTEND: needrestart in automatic mode restarts
      // services running outdated libraries after any apt run, and it has killed the BoxPilot
      // process waiting on the very job that invoked it.
      env: { DEBIAN_FRONTEND: "noninteractive", NEEDRESTART_SUSPEND: "1" },
    });
    if (!install.ok) throw new Error(`Could not install ${packageName}: ${tail(install.stderr) || "apt-get failed"}. Check that updates are working, then try again.`);
  }
  const after = await discoveryState(run, files);
  if (!after.installed) throw new Error("No discovery service was installed; Windows discovery is unavailable on this server");
  const enable = await run(binaries.systemctl, ["enable", "--now", after.unit], { timeout: 60_000 });
  if (!enable.ok) throw new Error(`Could not start ${after.unit}: ${tail(enable.stderr)}`);
  // Discovery is multicast: without these two rules Windows never hears the reply, and the
  // feature looks broken in exactly the way it looked broken before wsdd was there at all.
  const allowed = [];
  for (const entry of discoveryPorts) {
    const rule = await run(binaries.ufw, ["allow", `${entry.port}/${entry.protocol}`, "comment", `BoxPilot ${entry.label}`], { timeout: 30_000 });
    if (rule.ok) allowed.push(`${entry.port}/${entry.protocol}`);
    else log?.(`Could not allow ${entry.port}/${entry.protocol} (${tail(rule.stderr)}); Windows may still not list this server`, "stderr");
  }
  log?.("Windows discovery is on; this server appears under Network in File Explorer", "stdout");
  return { enabled: true, ...(await discoveryState(run, files)), allowed };
}

/**
 * Answer "why can't my other computer open this?" in one read-only pass. Every check reports what
 * was actually observed, because the two ways this fails in practice look identical from the
 * client side: a share nobody can write to (root-owned folder, no force user) and a share nobody
 * can find (no WS-Discovery). Neither shows up as an error anywhere on the server.
 */
export async function sambaDiagnose(_parameters = {}, { run = fixedRun, files = { readFile, stat, access } } = {}) {
  const checks = [];
  const add = (id, state, title, detail, hint = null, share = null) => checks.push({ id, state, title, detail, hint, share });

  const installed = await files.access(binaries.smbd).then(() => true, () => false);
  if (!installed) {
    add("installed", "problem", "Samba is not installed", "No /usr/sbin/smbd on this server.", "Install Samba from the Storage page.");
    return { checks, ok: false };
  }
  const active = await run(binaries.systemctl, ["is-active", "smbd"], { timeout: 10_000 }).catch(() => null);
  const running = active?.stdout.trim() === "active";
  add("running", running ? "ok" : "problem", running ? "The file server is running" : "The file server is not running",
    running ? "smbd is active." : `smbd is ${active?.stdout.trim() || "not active"}.`,
    running ? null : "Apply the shares again to start it.");

  const content = await files.readFile(smbConfPath, "utf8").catch(() => "");
  const config = parseSmbConf(content);
  const check = await run(binaries.testparm, ["-s", "--suppress-prompt", smbConfPath], { timeout: 30_000 }).catch(() => null);
  add("config", check?.ok ? "ok" : "problem", check?.ok ? "The configuration is valid" : "Samba rejects the configuration",
    check?.ok ? `${config.shares.length} share(s) defined.` : tail(check?.stderr) || "testparm failed.",
    check?.ok ? null : "Apply the shares again to rewrite smb.conf.");

  // A file BoxPilot wrote before it turned directory leases off keeps them on until the next Apply.
  if (config.managed && !/^(no|false|0)$/i.test(config.directoryLeases ?? "") && await smbdHasDirectoryLeases(run)) {
    add("directory-leases", "warn", "Windows may stop copying folders here",
      "Samba's folder caching for Windows (directory leases) is on. With it, copying a folder tree from Windows can stop with \"Insufficient system resources\".",
      "Apply the shares again to turn it off.");
  }

  // Bound addresses decide who can even reach port 445; a tailnet-only server answering on
  // 100.x explains a LAN machine timing out, which otherwise looks like a password problem.
  const listening = await run(binaries.ss, ["-H", "-l", "-n", "-t"], { timeout: 10_000 }).catch(() => null);
  const bound = listening?.ok ? listening.stdout.split("\n").filter((line) => /:445\s/.test(line)).map((line) => line.trim().split(/\s+/)[3]).filter(Boolean) : [];
  add("listening", bound.length ? "ok" : "problem", bound.length ? "Listening for connections" : "Not listening on port 445",
    bound.length ? `Answering on ${bound.join(", ")}.` : "Nothing is bound to port 445.",
    bound.length ? null : "Apply the shares again.");

  const lan = config.scope === "lan";
  const firewall = await run(binaries.ufw, ["status"], { timeout: 15_000 }).catch(() => null);
  if (firewall?.ok && /Status:\s*active/i.test(firewall.stdout)) {
    const allowed = /(^|\n)\s*445\b|Samba|SMB/i.test(firewall.stdout);
    add("firewall", allowed || !lan ? "ok" : "problem", allowed ? "The firewall allows file sharing" : "The firewall may block file sharing",
      allowed ? "A rule for SMB is present." : "The firewall is on and no rule mentions 445 or Samba.",
      allowed || !lan ? null : "Allow \"Windows file sharing (SMB)\" on the Firewall page.");
  } else {
    add("firewall", "info", "The firewall is not filtering", firewall?.ok ? "ufw is inactive." : "Could not read the firewall state.");
  }

  const discovery = await discoveryState(run, files);
  add("discovery", discovery.running ? "ok" : lan ? "warn" : "info",
    discovery.running ? "Windows can find this server" : "Windows will not list this server",
    discovery.running ? "wsdd is answering discovery." : "Windows browses with WS-Discovery, which Samba does not speak.",
    discovery.running ? null : lan ? "Turn on \"Show it in Windows\", or type the address instead: it still works." : null);

  const group = await run(binaries.getent, ["group", "sambashare"], { timeout: 10_000 }).catch(() => null);
  const members = group?.ok && group.stdout ? (group.stdout.trim().split(":")[3] ?? "").split(",").filter(Boolean) : [];

  for (const share of config.shares) {
    const base = cleanPath(share.path);
    const info = base ? await files.stat(base).catch(() => null) : null;
    if (!info) {
      add(`share.${share.name}.path`, "problem", `${share.name}: the folder is missing`, `${share.path} does not exist or is unreadable.`, "Point the share at a folder that exists, or mount the drive.", share.name);
      continue;
    }
    if (!info.isDirectory()) {
      add(`share.${share.name}.path`, "problem", `${share.name}: not a folder`, `${share.path} is not a directory.`, null, share.name);
      continue;
    }
    // Root-owned with no force user is the silent one: connecting works, writing fails for all.
    if (!share.readOnly && info.uid === 0 && !share.forceUser) {
      add(`share.${share.name}.write`, "problem", `${share.name}: nobody can write to it`, `${share.path} is owned by root, so every user is read-only there however the share is set.`, "Hand the folder to a user from the Storage page, then apply again.", share.name);
    } else {
      add(`share.${share.name}.write`, "ok", `${share.name}: ${share.readOnly ? "read-only, as configured" : "writable"}`,
        share.readOnly ? `${share.path} is shared read-only.` : `Writes land as ${share.forceUser ?? "the connecting user"}.`, null, share.name);
    }
    const missing = (share.users ?? []).filter((user) => !members.includes(user));
    if (missing.length) add(`share.${share.name}.users`, "problem", `${share.name}: allowed users do not exist`, `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} listed but ${missing.length === 1 ? "is" : "are"} not a file-server user.`, "Add the user, or remove them from the share.", share.name);
    else if (!share.guest && !(share.users ?? []).length && !members.length) add(`share.${share.name}.users`, "problem", `${share.name}: no one can sign in`, "The share needs a sign-in but no file-server user exists.", "Add a file-server user.", share.name);
  }
  return { checks, ok: checks.every((entry) => entry.state !== "problem"), scope: config.scope, discovery };
}
