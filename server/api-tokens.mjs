import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * Read-only API tokens (M64): a key a script, a dashboard or Prometheus sends as
 * `Authorization: Bearer bp_...` to read the documented read API (read-api.mjs, docs/READ-API.md)
 * and nothing else. Every other route asks for a session, which a token is not.
 *
 * Only the owner makes or revokes one. A token is shown once, when made; only its SHA-256 digest is
 * kept, in the `apiTokens` setting, so a copy of the database or a backup holds no usable key.
 * It reads what a viewer reads, and less: no names of accounts, no job of anyone's.
 * It works for as long as whoever made it is an owner here: an account turned off or demoted keeps
 * no key behind.
 */

const settingKey = "apiTokens";
const tokenPattern = /^bp_[A-Za-z0-9_-]{43}$/;
const namePattern = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const maxTokens = 20;
// A use is written back at most this often: a scrape every fifteen seconds is not a write each time.
const usedEveryMs = 60_000;

const digestOf = (token) => createHash("sha256").update(token).digest("hex");
const isEntry = (entry) => entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.digest === "string" && /^[a-f0-9]{64}$/.test(entry.digest);

/**
 * @param {{
 *   store: { getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any, findOwnerById: (id: string) => any, recordAudit?: (type: string, entry: any) => any },
 *   now?: () => Date,
 * }} dependencies
 */
export function createApiTokens({ store, now = () => new Date() }) {
  const read = () => { const saved = store.getSetting(settingKey, []); return Array.isArray(saved) ? saved.filter(isEntry) : []; };
  const works = (entry) => typeof entry.createdBy === "string" && store.findOwnerById(entry.createdBy)?.role === "owner";
  const shown = (entry) => ({ id: entry.id, name: entry.name, createdBy: entry.createdBy ?? null, createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt ?? null, works: works(entry) });

  /** Every token, without its digest. */
  function list() { return read().map(shown); }

  /**
   * A new token. `secret` is the only time the key itself exists outside the caller's hands.
   * @param {{ name?: unknown, createdBy: string }} request
   */
  function create({ name, createdBy }) {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!namePattern.test(trimmed)) throw new Error("Name the token with up to 40 letters, digits, spaces, dots, dashes and underscores, so you can tell later what uses it");
    const saved = read();
    if (saved.length >= maxTokens) throw new Error(`There are already ${maxTokens} tokens. Revoke one you no longer use first`);
    if (saved.some((entry) => entry.name === trimmed)) throw new Error(`A token called ${trimmed} already exists`);
    const secret = `bp_${randomBytes(32).toString("base64url")}`;
    const entry = { id: randomUUID(), name: trimmed, digest: digestOf(secret), createdBy, createdAt: now().toISOString(), lastUsedAt: null };
    store.setSetting(settingKey, [...saved, entry], { updatedBy: createdBy });
    store.recordAudit?.("api-token.created", { actorId: createdBy, subjectId: entry.id, details: { name: trimmed } });
    return { token: shown(entry), secret };
  }

  /** @param {{ id?: unknown, actorId: string }} request */
  function revoke({ id, actorId }) {
    const saved = read();
    const found = saved.find((entry) => entry.id === id);
    if (!found) throw new Error("Token not found");
    store.setSetting(settingKey, saved.filter((entry) => entry.id !== id), { updatedBy: actorId });
    store.recordAudit?.("api-token.revoked", { actorId, subjectId: found.id, details: { name: found.name } });
    return { revoked: true, id: found.id };
  }

  /**
   * The token a key belongs to, or null. Every saved digest is compared, in constant time each, so
   * how long a wrong key takes says nothing about how near it was.
   * @param {unknown} secret
   */
  function verify(secret) {
    if (typeof secret !== "string" || !tokenPattern.test(secret)) return null;
    const wanted = Buffer.from(digestOf(secret), "hex");
    const saved = read();
    let found = null;
    for (const entry of saved) if (timingSafeEqual(Buffer.from(entry.digest, "hex"), wanted)) found = entry;
    if (!found || !works(found)) return null;
    const at = now();
    if (!found.lastUsedAt || at.getTime() - Date.parse(found.lastUsedAt) >= usedEveryMs) {
      store.setSetting(settingKey, saved.map((entry) => (entry.id === found.id ? { ...entry, lastUsedAt: at.toISOString() } : entry)), { updatedBy: null });
    }
    return { id: found.id, name: found.name };
  }

  return { list, create, revoke, verify };
}
