/**
 * Which server a backup came from (U6). Two servers mirroring into one cloud folder, or onto one backup
 * drive, left records nothing could tell apart, so a rebuild of one brought back the other's newer data.
 * Every backup record now names the server that made it: a random id BoxPilot makes once and keeps in a
 * root-owned file, and the hostname at the time, which is what a person knows it by. The id is not in the
 * database or in a machine snapshot: a server rebuilt from another's snapshot is another server, and while
 * the first one still runs the two must not pass for one.
 *
 * Only Node's own modules here: the root task runner reads this too.
 */
import { randomBytes } from "node:crypto";
import { link, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFileWithoutFollowing, writeFileDurably } from "./durable-file.mjs";

export const serverIdPattern = /^[a-f0-9]{32}$/;
const defaultFile = () => process.env.BOXPILOT_SERVER_IDENTITY_FILE ?? "/var/lib/boxpilot-managed/server-identity.json";

/** A name as a record may carry it: one line, printable, short. A record can come off a drive anybody held. */
const plainName = (value) => (typeof value === "string" ? value.replace(/[^\p{L}\p{N}._ -]/gu, "").trim().slice(0, 64) : "") || null;

async function readIdentity(file) {
  let text;
  try { text = await readFileWithoutFollowing(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  let id = null;
  try { id = JSON.parse(text)?.id; } catch { id = null; }
  // Never replaced by a new one: every backup made under the old id would read as another server's.
  if (typeof id !== "string" || !serverIdPattern.test(id)) throw new Error(`${file} does not hold this server's id`);
  return id;
}

/**
 * This server's `{ id, name }`, the id made on first use. The helper and a root task can both be first, so
 * the file is linked into place, which fails when the other was quicker, and what is there is read back.
 * @param {{ file?: string, hostname?: () => string, now?: () => Date }} [options]
 */
export async function serverIdentity({ file = defaultFile(), hostname = os.hostname, now = () => new Date() } = {}) {
  const name = plainName(hostname()) ?? "server";
  const known = await readIdentity(file);
  if (known) return { id: known, name };
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFileDurably(temporary, `${JSON.stringify({ schemaVersion: 1, id: randomBytes(16).toString("hex"), createdAt: now().toISOString() }, null, 2)}\n`, { mode: 0o644, flag: "wx" });
    await link(temporary, file).catch((error) => { if (error.code !== "EEXIST") throw error; });
  } finally {
    await rm(temporary, { force: true });
  }
  return { id: /** @type {string} */ (await readIdentity(file)), name };
}

/**
 * The same for a backup being written, which is worth more than its label: null, with the reason said,
 * when the id cannot be read. Such a record reads as one from before servers were recorded.
 * @param {() => Promise<{ id: string, name: string }>} identity
 * @param {((line: string, stream: string) => void) | null} [progress]
 */
export async function serverForRecord(identity, progress = null) {
  try { return await identity(); } catch (error) {
    progress?.(`This backup's record will not say which server made it: ${error.message}`, "stderr");
    return null;
  }
}

/** The server a record names, `{ id, name }`, or null for one written before servers were recorded. */
export function recordedServer(record) {
  const server = record && typeof record === "object" ? record.server : null;
  if (!server || typeof server !== "object" || typeof server.id !== "string" || !serverIdPattern.test(server.id)) return null;
  return { id: server.id, name: plainName(server.name) };
}

/** `homebox (1a2b3c4d)`: two fresh installs are both called "ubuntu", so the id's start goes with the name. */
export function serverWords(server) {
  const short = String(server?.id ?? "").slice(0, 8);
  return server?.name ? `${server.name} (${short})` : `the server ${short}`;
}

/**
 * Whether a record is another server's as far as `self` goes, which is what pruning asks: one that names
 * no server is this server's, as it always was; with `self` unknown, one that names any is not.
 */
export function isAnotherServers(record, self) {
  const made = recordedServer(record);
  return made !== null && made.id !== self?.id;
}

/**
 * Whose data a backup is, for restoring a snapshot made by `owner` (null when the snapshot does not say)
 * on the server `self`: "owner", "unrecorded", or "other". This server's own backup counts as the owner's
 * once this server restored that app from one of the owner's snapshots, data included: it is the same data,
 * carried on. Another server that did the same does not count; the owner may still be running beside it.
 * A snapshot that names no server goes with this server's own backups, and with those that name none.
 */
export function madeBy(record, owner, self = null) {
  const made = recordedServer(record);
  if (!made) return "unrecorded";
  if (made.id === (owner ?? self)?.id) return "owner";
  const carriedOn = record.snapshotRestore && typeof record.snapshotRestore === "object" && record.snapshotRestore.dataFrom ? recordedServer(record.snapshotRestore) : null;
  return owner && made.id === self?.id && carriedOn?.id === owner.id ? "owner" : "other";
}

/**
 * Backups passed over because another server made them, gathered per server so a year of nightlies is one
 * line. `add` takes each record with its archive's name; `list` is `[{ id, name, count, newest }]`.
 */
export function otherServersSeen() {
  const seen = new Map();
  return {
    add(record, archive) {
      const made = recordedServer(record);
      if (!made) return;
      const entry = seen.get(made.id) ?? { ...made, count: 0, newest: archive };
      entry.count += 1;
      if (archive > entry.newest) entry.newest = archive;
      seen.set(made.id, entry);
    },
    list: () => [...seen.values()],
  };
}

/** "3 backups made by attic (9f8e7d6c), the newest 20261201T020000Z.tar.gz" for each server in otherServersSeen's list. */
export function otherServersWords(others) {
  return others.map((entry) => `${entry.count} backup${entry.count === 1 ? "" : "s"} made by ${serverWords(entry)}, ${entry.count === 1 ? entry.newest : `the newest ${entry.newest}`}`).join(", and ");
}

/** The cloud folder a server gets when its owner names none: its own, under the one every server used to share. */
export function ownCloudFolder(server) {
  const slug = String(server.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "server";
  return `boxpilot/${slug}-${server.id.slice(0, 8)}`;
}
/** A folder name ownCloudFolder gives, without the `boxpilot/` before it. */
export const ownCloudFolderPattern = /^[a-z0-9][a-z0-9-]{0,39}-[a-f0-9]{8}$/;
