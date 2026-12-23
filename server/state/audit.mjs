import { randomUUID } from "node:crypto";
import { json, parseJson } from "./shared.mjs";

/** @param {import("./shared.mjs").StateContext} context */
export function createAuditStore({ database, timestamp }) {
  function recordAudit(type, { actorId = null, subjectId = null, details = {} } = {}) {
    const event = { id: randomUUID(), type, actorId, subjectId, details, createdAt: timestamp() };
    database.prepare("INSERT INTO audit_events (id, type, actor_id, subject_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(event.id, event.type, event.actorId, event.subjectId, json(event.details), event.createdAt);
    return event;
  }

  /**
   * Newest first. `actorId` limits it to what one account did (an operator's support bundle);
   * `before` and `since` page through it: older than `before` (a cursor, `<ISO time>~<seq>`, or an
   * ISO time), no older than `since` (an ISO time). `except` leaves out types by how they start, before
   * the limit counts: the agents' own entries fill 200 in a few hours. Each event carries its `seq` for the next cursor.
   * @param {number} [limit] @param {{ actorId?: string | null, before?: string | null, since?: string | null, except?: readonly string[] }} [options]
   */
  function listAudit(limit = 100, { actorId = null, before = null, since = null, except = [] } = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(String(limit), 10) || 100, 1), 200);
    const where = [];
    const values = [];
    if (actorId) { where.push("actor_id = ?"); values.push(actorId); }
    const cursor = /^(.+)~(\d{1,15})$/.exec(String(before ?? ""));
    if (cursor) { where.push("(created_at < ? OR (created_at = ? AND rowid < ?))"); values.push(cursor[1], cursor[1], Number(cursor[2])); } else if (before) { where.push("created_at < ?"); values.push(before); }
    if (since) { where.push("created_at >= ?"); values.push(since); }
    for (const start of except) { where.push("substr(type, 1, ?) <> ?"); values.push(start.length, start); }
    const rows = database.prepare(`SELECT rowid AS seq, * FROM audit_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...values, safeLimit);
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      actorId: row.actor_id,
      subjectId: row.subject_id,
      details: parseJson(row.details_json),
      createdAt: row.created_at,
      seq: Number(row.seq),
    }));
  }

  return { recordAudit, listAudit };
}
