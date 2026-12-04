/**
 * An account's authenticator app (M61): the key it shares with the app, whether the owner has shown
 * it works, and the last step a code was taken for. The key has to be kept as it is, not hashed,
 * since every sign-in computes codes from it; it lives in the database like the password hashes do,
 * and goes wherever the database goes (a controller backup included).
 * @param {import("./shared.mjs").StateContext & { recordAudit: import("./shared.mjs").RecordAudit, findOwnerById: ReturnType<typeof import("./people.mjs").createPeopleStore>["findOwnerById"] }} context
 */
export function createAuthenticatorStore({ database, timestamp, recordAudit, findOwnerById }) {
  /** A key waiting for its first code. Replaces one still waiting; refused while one is in use. */
  function startAuthenticator(ownerId, secret) {
    if (!findOwnerById(ownerId)) throw new Error("Account not found");
    const current = getAuthenticator(ownerId);
    if (current?.confirmedAt) throw new Error("This account already has an authenticator app; remove it first to add another");
    database.prepare("INSERT INTO authenticators (owner_id, secret, created_at, confirmed_at, last_step) VALUES (?, ?, ?, NULL, 0) ON CONFLICT(owner_id) DO UPDATE SET secret = excluded.secret, created_at = excluded.created_at, confirmed_at = NULL, last_step = 0")
      .run(ownerId, secret, timestamp());
  }

  /** @returns {{ secret: string, createdAt: string, confirmedAt: string | null, lastStep: number } | null} */
  function getAuthenticator(ownerId) {
    const row = database.prepare("SELECT secret, created_at, confirmed_at, last_step FROM authenticators WHERE owner_id = ?").get(ownerId);
    return row ? { secret: String(row.secret), createdAt: String(row.created_at), confirmedAt: row.confirmed_at === null ? null : String(row.confirmed_at), lastStep: Number(row.last_step) } : null;
  }

  /**
   * Takes a step's code for this account: true when no later or equal step was taken before, in one
   * statement, so two requests with the same code cannot both pass. Confirms a waiting key too.
   */
  function takeAuthenticatorStep(ownerId, step, { confirm = false } = {}) {
    const statement = confirm
      ? "UPDATE authenticators SET last_step = ?, confirmed_at = ? WHERE owner_id = ? AND last_step < ? AND confirmed_at IS NULL"
      : "UPDATE authenticators SET last_step = ? WHERE owner_id = ? AND last_step < ? AND confirmed_at IS NOT NULL";
    const changes = confirm
      ? Number(database.prepare(statement).run(step, timestamp(), ownerId, step).changes)
      : Number(database.prepare(statement).run(step, ownerId, step).changes);
    if (changes > 0 && confirm) recordAudit("authenticator.added", { actorId: ownerId, subjectId: ownerId });
    return changes > 0;
  }

  /** Forgets the account's authenticator app, in use or waiting. True when there was one. */
  function removeAuthenticator(ownerId, { actorId = ownerId } = {}) {
    const removed = Number(database.prepare("DELETE FROM authenticators WHERE owner_id = ?").run(ownerId).changes) > 0;
    if (removed) recordAudit("authenticator.removed", { actorId, subjectId: ownerId });
    return removed;
  }

  return { startAuthenticator, getAuthenticator, takeAuthenticatorStep, removeAuthenticator };
}
