/**
 * Where agents live (M37): their versioned specs, their runs and every step of each run, their
 * notes, the plans they proposed, the owner's documents and the golden questions. Tables in
 * BoxPilot's own database, beside the rest, so a controller backup carries them; opened on a
 * connection of their own so the state store stays as it is.
 *
 * Synchronous (node:sqlite), and every read-modify-write is one IMMEDIATE transaction, so a run is
 * claimed by one runner once. Bounded: prune() keeps each table to what the pages show.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { roleAtLeast } from "./tool-catalog.mjs";

const json = (value) => JSON.stringify(value === undefined ? null : value);
const parse = (value, fallback) => { try { return value === null || value === undefined ? fallback : JSON.parse(value); } catch { return fallback; } };
export const digestToken = (token) => createHash("sha256").update(String(token)).digest("hex");

export const finishedStates = new Set(["completed", "degraded", "failed", "cancelled", "killed", "interrupted", "refused", "timeout"]);

export function createAgentStore({ databasePath, now = () => new Date(), random = randomBytes }) {
  const database = new DatabaseSync(databasePath);
  const compiled = new Map();
  const prepare = (sql) => { let statement = compiled.get(sql); if (!statement) { statement = database.prepare(sql); compiled.set(sql, statement); } return statement; };
  // secure_delete: what the owner tells an agent to forget is overwritten, not just unlinked.
  // synchronous NORMAL under WAL (M48.5): durable at every checkpoint, no fsync per step written; a power
  // cut can lose only the last moments' steps, never leave the file inconsistent.
  database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
  database.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template TEXT,
      version INTEGER NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      paused_until TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      next_run_at TEXT,
      last_run_at TEXT,
      events_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS agent_versions (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      spec_json TEXT NOT NULL,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, version)
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      trigger_json TEXT NOT NULL DEFAULT '{}',
      question TEXT,
      requested_by TEXT,
      read_role TEXT NOT NULL,
      read_as TEXT,
      state TEXT NOT NULL,
      reason TEXT,
      queued_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      lease_hash TEXT,
      lease_expires_at TEXT,
      runner_id TEXT,
      answer TEXT,
      output_kind TEXT,
      usage_json TEXT NOT NULL DEFAULT '{}',
      flags_json TEXT NOT NULL DEFAULT '{}',
      eval_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, queued_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_state ON agent_runs(state, queued_at);
    CREATE TABLE IF NOT EXISTS agent_run_steps (
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      name TEXT,
      state TEXT NOT NULL,
      input_json TEXT,
      output TEXT,
      flags_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL,
      duration_ms INTEGER,
      tokens_in INTEGER,
      tokens_out INTEGER,
      PRIMARY KEY (run_id, seq)
    );
    CREATE TABLE IF NOT EXISTS agent_notes (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      source_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      fresh_until TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_notes_agent ON agent_notes(agent_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS agent_proposals (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      run_id TEXT,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      reason TEXT,
      steps_json TEXT NOT NULL,
      dropped_json TEXT NOT NULL DEFAULT '[]',
      flags_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL,
      for_role TEXT NOT NULL,
      requested_by TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      job_ids_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_agent_proposals_state ON agent_proposals(state, created_at DESC);
    CREATE TABLE IF NOT EXISTS agent_documents (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_evals (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      questions_json TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_eval_runs (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      state TEXT NOT NULL,
      results_json TEXT NOT NULL,
      score REAL,
      created_by TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS agent_threads (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      person_id TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      turns_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      UNIQUE (agent_id, person_id)
    );
    CREATE TABLE IF NOT EXISTS agent_episodes (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      run_id TEXT,
      text TEXT NOT NULL,
      read_role TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_episodes_agent ON agent_episodes(agent_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS agent_vectors (
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      text_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, item_id)
    );
    CREATE TABLE IF NOT EXISTS agent_feedback (
      run_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      model TEXT,
      verdict TEXT NOT NULL,
      note TEXT,
      given_by TEXT,
      given_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_feedback_agent ON agent_feedback(agent_id, given_at DESC);
    -- M38: what the agents post to Zulip, queued by the service and sent by a root task.
    CREATE TABLE IF NOT EXISTS agent_chat_posts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      agent_id TEXT,
      run_id TEXT,
      channel TEXT NOT NULL,
      topic TEXT NOT NULL,
      content TEXT NOT NULL,
      attachment_json TEXT,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      message_id INTEGER,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_chat_posts_state ON agent_chat_posts(state, created_at);
    -- M45.6: a plan an agent carries out over hours, one step at a time, with a checkpoint after each.
    CREATE TABLE IF NOT EXISTS agent_plans (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      title TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      cursor INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deadline_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_plans_state ON agent_plans(state, agent_id);
    -- M46: the example book. Work a person approved (a card staged, a thumbs up, an answer kept as a
    -- finding, an evaluation question answered right) kept as a request and the plan that served it,
    -- and the examples each template ships with. Shown to the planner as demonstrations, exported
    -- as training data. 'source' is the run's id, or seed:<id> for a template's own.
    CREATE TABLE IF NOT EXISTS agent_examples (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      signal TEXT NOT NULL,
      request TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      answer TEXT,
      route TEXT,
      model TEXT,
      read_role TEXT NOT NULL DEFAULT 'owner',
      created_at TEXT NOT NULL,
      UNIQUE (agent_id, source)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_examples_agent ON agent_examples(agent_id, created_at DESC);
    -- M69: the template as an agent took it, filled in with the parameters it was made with. The
    -- next start compares the template as it ships with this and with the agent: what the maker
    -- left alone follows the template, what both changed waits for the maker.
    CREATE TABLE IF NOT EXISTS agent_template_bases (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      template TEXT NOT NULL,
      params_json TEXT NOT NULL DEFAULT '{}',
      spec_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  // Columns added after the first M37 tables: added in place where an older database lacks them.
  const ensureColumn = (table, column, definition) => {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
    if (!columns.includes(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  ensureColumn("agents", "webhook_hash", "TEXT");
  ensureColumn("agent_runs", "parent_run_id", "TEXT");
  ensureColumn("agent_runs", "root_run_id", "TEXT");
  ensureColumn("agent_runs", "depth", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("agent_runs", "thread_id", "TEXT");
  ensureColumn("agent_notes", "pinned", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("agent_notes", "shared", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("agent_notes", "read_role", "TEXT NOT NULL DEFAULT 'owner'");
  // M44: a finding is a shared note of its own kind ("routine" or "answer"), one per agent and kind.
  ensureColumn("agent_notes", "finding", "TEXT");
  ensureColumn("agent_proposals", "kind", "TEXT NOT NULL DEFAULT 'plan'");
  // M45.7: an evaluation held to one route, and the pair a comparison of the routes makes.
  ensureColumn("agent_eval_runs", "route", "TEXT");
  ensureColumn("agent_eval_runs", "pair_id", "TEXT");
  ensureColumn("agent_proposals", "question", "TEXT");
  ensureColumn("agent_documents", "source", "TEXT NOT NULL DEFAULT 'upload'");
  ensureColumn("agent_documents", "external_id", "TEXT");
  ensureColumn("agent_documents", "pinned", "INTEGER NOT NULL DEFAULT 0");
  // M38: an image dropped in #agent-files is kept as it came, for the model to describe in quiet hours.
  ensureColumn("agent_documents", "media_type", "TEXT");
  // M40.5: a reply to a direct message goes to the people in it, by their Zulip ids.
  ensureColumn("agent_chat_posts", "recipients_json", "TEXT");
  ensureColumn("agent_documents", "media", "BLOB");
  ensureColumn("agent_documents", "described_at", "TEXT");
  ensureColumn("agent_documents", "describe_attempts", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("agent_eval_runs", "model", "TEXT");
  // M46.3: what the planner understood (goal, subject, constraints, confidence) beside the plan, so an export is the model's own answer.
  ensureColumn("agent_examples", "intent_json", "TEXT");
  database.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_parent ON agent_runs(parent_run_id)");
  // M48.5: the queries the tick and the pages run most scanned whole tables - a run's tree on every
  // open, every agent's day of usage on every overview, the staged jobs every minute.
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_agent_runs_root ON agent_runs(root_run_id);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_started ON agent_runs(started_at);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_started ON agent_runs(agent_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_agent_run_steps_action ON agent_run_steps(started_at) WHERE kind = 'action';
    CREATE INDEX IF NOT EXISTS idx_agent_run_steps_job ON agent_run_steps(json_extract(flags_json, '$.jobId')) WHERE kind = 'action';
    CREATE INDEX IF NOT EXISTS idx_agent_eval_runs_agent ON agent_eval_runs(agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_proposals_run ON agent_proposals(run_id);
  `);

  const iso = () => now().toISOString();
  function transaction(fn) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* nothing of ours was open */ }
      throw error;
    }
  }

  // ---- agents and their versions ----

  const agentOf = (row) => row && {
    id: row.id, name: row.name, template: row.template, version: row.version,
    paused: Boolean(row.paused), pausedUntil: row.paused_until ?? null,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at ?? null,
    nextRunAt: row.next_run_at ?? null, lastRunAt: row.last_run_at ?? null, events: parse(row.events_json, {}),
    webhookHash: row.webhook_hash ?? null,
  };

  function createAgent({ spec, template = null, createdBy = null, nextRunAt = null }) {
    const id = randomUUID();
    const at = iso();
    transaction(() => {
      prepare("INSERT INTO agents (id, name, template, version, created_by, created_at, updated_at, next_run_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)").run(id, spec.name, template, createdBy, at, at, nextRunAt);
      prepare("INSERT INTO agent_versions (agent_id, version, spec_json, note, created_by, created_at) VALUES (?, 1, ?, ?, ?, ?)").run(id, json(spec), template ? `Created from ${template}` : "Created", createdBy, at);
    });
    return getAgent(id);
  }

  function getAgent(id, { includeDeleted = false } = {}) {
    const row = prepare("SELECT * FROM agents WHERE id = ?").get(String(id ?? ""));
    if (!row || (row.deleted_at && !includeDeleted)) return null;
    return { ...agentOf(row), spec: getVersion(row.id, row.version)?.spec ?? null };
  }

  function listAgents() {
    return prepare("SELECT * FROM agents WHERE deleted_at IS NULL ORDER BY created_at").all().map((row) => ({ ...agentOf(row), spec: getVersion(row.id, row.version)?.spec ?? null }));
  }

  function getVersion(agentId, version) {
    const row = prepare("SELECT * FROM agent_versions WHERE agent_id = ? AND version = ?").get(agentId, version);
    return row ? { version: row.version, spec: parse(row.spec_json, null), note: row.note, createdBy: row.created_by, createdAt: row.created_at } : null;
  }

  function listVersions(agentId) {
    return prepare("SELECT version, note, created_by, created_at FROM agent_versions WHERE agent_id = ? ORDER BY version DESC LIMIT 100").all(agentId)
      .map((row) => ({ version: row.version, note: row.note, createdBy: row.created_by, createdAt: row.created_at }));
  }

  /** A new version with this spec, when it differs from the current one. Returns the version number. */
  function addVersion(agentId, { spec, note = null, createdBy = null, nextRunAt }) {
    return transaction(() => {
      const row = prepare("SELECT version FROM agents WHERE id = ? AND deleted_at IS NULL").get(agentId);
      if (!row) return null;
      const version = row.version + 1;
      const at = iso();
      prepare("INSERT INTO agent_versions (agent_id, version, spec_json, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(agentId, version, json(spec), note, createdBy, at);
      prepare("UPDATE agents SET version = ?, name = ?, updated_at = ?, next_run_at = ? WHERE id = ?").run(version, spec.name, at, nextRunAt ?? null, agentId);
      return version;
    });
  }

  /** The template as `agentId` took it, with its parameters; null for an agent made before M69 or from scratch. */
  function templateBaseOf(agentId) {
    const row = prepare("SELECT * FROM agent_template_bases WHERE agent_id = ?").get(String(agentId ?? ""));
    return row ? { template: row.template, params: parse(row.params_json, {}), spec: parse(row.spec_json, null), updatedAt: row.updated_at } : null;
  }

  function setTemplateBase(agentId, { template, params = {}, spec }) {
    prepare("INSERT INTO agent_template_bases (agent_id, template, params_json, spec_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent_id) DO UPDATE SET template = excluded.template, params_json = excluded.params_json, spec_json = excluded.spec_json, updated_at = excluded.updated_at")
      .run(agentId, template, json(params ?? {}), json(spec), iso());
  }

  function setPaused(agentId, paused, { until = null } = {}) {
    return Number(prepare("UPDATE agents SET paused = ?, paused_until = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(paused ? 1 : 0, paused ? until : null, iso(), agentId).changes) > 0;
  }

  function setNextRun(agentId, nextRunAt) {
    prepare("UPDATE agents SET next_run_at = ? WHERE id = ?").run(nextRunAt, agentId);
  }

  function noteEvent(agentId, family, at) {
    transaction(() => {
      const row = prepare("SELECT events_json FROM agents WHERE id = ?").get(agentId);
      if (!row) return;
      const events = { ...parse(row.events_json, {}), [family]: at };
      prepare("UPDATE agents SET events_json = ? WHERE id = ?").run(json(events), agentId);
    });
  }

  function deleteAgent(agentId) {
    return Number(prepare("UPDATE agents SET deleted_at = ?, next_run_at = NULL, webhook_hash = NULL WHERE id = ? AND deleted_at IS NULL").run(iso(), agentId).changes) > 0;
  }

  /**
   * A run that follows `origin` in its tree - a hand-off, a supervisor's follow-up, a plan's report
   * or check - with origin's lineage copied once: whose it is and what it reads (`requestedBy`,
   * `readRole`, `readAs`, which decide who sees it and what it may read), and where it sits
   * (`parentRunId`, `rootRunId`, `depth`). `depth` is origin's unless the follow-up goes deeper.
   * @param {any} origin
   * @param {any} run
   */
  function enqueueFollowUp(origin, { depth = origin.depth ?? 0, ...run }) {
    return enqueueRun({ ...run, requestedBy: origin.requestedBy, readRole: origin.readRole, readAs: origin.readAs, parentRunId: origin.id, rootRunId: origin.rootRunId ?? origin.id, depth });
  }

  /** The webhook's digest (never the token), or null to take the webhook away. */
  function setWebhook(agentId, hash) {
    return Number(prepare("UPDATE agents SET webhook_hash = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(hash, iso(), agentId).changes) > 0;
  }

  // ---- runs ----

  const runOf = (row) => row && {
    id: row.id, agentId: row.agent_id, version: row.version, kind: row.kind, trigger: parse(row.trigger_json, {}), question: row.question ?? null,
    requestedBy: row.requested_by ?? null, readRole: row.read_role, readAs: row.read_as ?? null, state: row.state, reason: row.reason ?? null,
    queuedAt: row.queued_at, startedAt: row.started_at ?? null, finishedAt: row.finished_at ?? null, leaseExpiresAt: row.lease_expires_at ?? null,
    runnerId: row.runner_id ?? null, answer: row.answer ?? null, outputKind: row.output_kind ?? null,
    usage: parse(row.usage_json, {}), flags: parse(row.flags_json, {}), eval: parse(row.eval_json, null),
    parentRunId: row.parent_run_id ?? null, rootRunId: row.root_run_id ?? null, depth: row.depth ?? 0, threadId: row.thread_id ?? null,
  };

  function enqueueRun({ agentId, version, kind, trigger = {}, question = null, requestedBy = null, readRole, readAs = null, state = "queued", reason = null, evalInfo = null, parentRunId = null, rootRunId = null, depth = 0, threadId = null }) {
    // An agent whose notes are for everyone reads, for anyone, only what a viewer may (spec.mjs).
    if (getAgent(agentId, { includeDeleted: true })?.spec?.memory?.forEveryone) readRole = "viewer";
    const id = randomUUID();
    const at = iso();
    prepare(`INSERT INTO agent_runs (id, agent_id, version, kind, trigger_json, question, requested_by, read_role, read_as, state, reason, queued_at, finished_at, eval_json, parent_run_id, root_run_id, depth, thread_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, agentId, version, kind, json(trigger), question, requestedBy, readRole, readAs, state, reason, at, finishedStates.has(state) ? at : null, evalInfo ? json(evalInfo) : null, parentRunId, rootRunId ?? (parentRunId ? null : id), depth, threadId);
    if (!rootRunId && parentRunId) prepare("UPDATE agent_runs SET root_run_id = COALESCE((SELECT root_run_id FROM agent_runs WHERE id = ?), ?) WHERE id = ?").run(parentRunId, parentRunId, id);
    return getRun(id);
  }

  /** The runs a run handed work to, in the order they were made. */
  const listChildren = (runId) => prepare("SELECT * FROM agent_runs WHERE parent_run_id = ? ORDER BY queued_at, rowid LIMIT 20").all(runId).map(runOf);
  /** Every run under one root: an orchestrated request's whole tree, flat. */
  const listTree = (rootRunId) => prepare("SELECT * FROM agent_runs WHERE root_run_id = ? ORDER BY queued_at, rowid LIMIT 50").all(rootRunId).map(runOf);

  function getRun(id) {
    return runOf(prepare("SELECT * FROM agent_runs WHERE id = ?").get(String(id ?? "")));
  }

  /**
   * Runs, newest first. `before` pages back: runs queued before that run (M107: the list stopped at
   * thirty, and a night's evaluation filled it); `kinds` keeps some kinds; `text` keeps runs whose
   * question holds those words, as typed (a LIKE pattern's own characters are matched as themselves).
   */
  function listRuns({ agentId = null, limit = 50, states = null, kind = null, kinds = null, requestedBy = undefined, before = null, text = null } = {}) {
    const safe = Math.min(Math.max(Number.parseInt(String(limit), 10) || 50, 1), 200);
    const clauses = [];
    const values = [];
    if (agentId) { clauses.push("agent_id = ?"); values.push(agentId); }
    if (states?.length) { clauses.push(`state IN (${states.map(() => "?").join(", ")})`); values.push(...states); }
    if (kind) { clauses.push("kind = ?"); values.push(kind); }
    if (kinds?.length) { clauses.push(`kind IN (${kinds.map(() => "?").join(", ")})`); values.push(...kinds); }
    if (requestedBy !== undefined) { clauses.push("requested_by IS ?"); values.push(requestedBy); }
    const cursor = before ? prepare("SELECT queued_at, rowid FROM agent_runs WHERE id = ?").get(String(before)) : null;
    if (cursor) { clauses.push("(queued_at < ? OR (queued_at = ? AND rowid < ?))"); values.push(cursor.queued_at, cursor.queued_at, cursor.rowid); }
    if (text) { clauses.push("question LIKE ? ESCAPE '\\'"); values.push(`%${String(text).replace(/[\\%_]/g, (character) => `\\${character}`)}%`); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return prepare(`SELECT * FROM agent_runs ${where} ORDER BY queued_at DESC, rowid DESC LIMIT ?`).all(...values, safe).map(runOf);
  }

  const activeRuns = () => prepare("SELECT * FROM agent_runs WHERE state IN ('queued', 'running') ORDER BY queued_at, rowid").all().map(runOf);

  /**
   * The next run to hand to the runner, or null. One at a time across the whole server: while any
   * run holds a live lease nothing else is handed out. `choose(queued)` picks among the queued
   * runs (the service's rules: paused agents, quiet hours, budgets); the lease is the runner's
   * proof that the run is still its own.
   */
  function claimNext({ runnerId, leaseMs, choose }) {
    return transaction(() => {
      const at = now();
      const busy = prepare("SELECT id FROM agent_runs WHERE state = 'running' AND lease_expires_at > ?").get(at.toISOString());
      if (busy) return null;
      const queued = prepare("SELECT * FROM agent_runs WHERE state = 'queued' ORDER BY queued_at, rowid LIMIT 100").all().map(runOf);
      const picked = choose(queued);
      if (!picked) return null;
      const lease = random(24).toString("base64url");
      const changed = prepare("UPDATE agent_runs SET state = 'running', started_at = ?, lease_hash = ?, lease_expires_at = ?, runner_id = ? WHERE id = ? AND state = 'queued'")
        .run(at.toISOString(), digestToken(lease), new Date(at.getTime() + leaseMs).toISOString(), runnerId, picked.id).changes;
      if (!Number(changed)) return null;
      return { run: getRun(picked.id), lease };
    });
  }

  /** Whether `lease` is the live lease of this running run. */
  function holdsLease(runId, lease) {
    const row = prepare("SELECT lease_hash, state FROM agent_runs WHERE id = ?").get(String(runId ?? ""));
    return Boolean(row && typeof lease === "string" && row.lease_hash === digestToken(lease));
  }

  function extendLease(runId, leaseMs) {
    prepare("UPDATE agent_runs SET lease_expires_at = ? WHERE id = ? AND state = 'running'").run(new Date(now().getTime() + leaseMs).toISOString(), runId);
  }

  /** A run claimed for a runner that never received it, back in the queue as it was before the claim. */
  function releaseRun(runId) {
    return Number(prepare("UPDATE agent_runs SET state = 'queued', started_at = NULL, lease_hash = NULL, lease_expires_at = NULL, runner_id = NULL WHERE id = ? AND state = 'running'").run(runId).changes) > 0;
  }

  /** Move a run to a finished state, once: a run that already finished stays as it ended. */
  function finishRun(runId, { state, reason = null, answer = null, outputKind = null, usage = null, flags = null, evalInfo = undefined }) {
    const row = prepare("SELECT usage_json, flags_json, eval_json FROM agent_runs WHERE id = ?").get(runId);
    if (!row) return null;
    const changed = prepare(`UPDATE agent_runs SET state = ?, reason = COALESCE(?, reason), answer = COALESCE(?, answer), output_kind = COALESCE(?, output_kind),
      usage_json = ?, flags_json = ?, eval_json = ?, finished_at = ?, lease_expires_at = NULL WHERE id = ? AND state IN ('queued', 'running')`)
      .run(state, reason, answer, outputKind, json({ ...parse(row.usage_json, {}), ...(usage ?? {}) }), json({ ...parse(row.flags_json, {}), ...(flags ?? {}) }), evalInfo === undefined ? row.eval_json : json(evalInfo), iso(), runId).changes;
    return Number(changed) ? getRun(runId) : null;
  }

  function mergeRunFlags(runId, flags) {
    const row = prepare("SELECT flags_json FROM agent_runs WHERE id = ?").get(runId);
    if (row) prepare("UPDATE agent_runs SET flags_json = ? WHERE id = ?").run(json({ ...parse(row.flags_json, {}), ...flags }), runId);
  }

  function setEvalInfo(runId, evalInfo) {
    prepare("UPDATE agent_runs SET eval_json = ? WHERE id = ?").run(json(evalInfo), runId);
  }

  function markAgentRan(agentId, at) {
    prepare("UPDATE agents SET last_run_at = ? WHERE id = ?").run(at, agentId);
  }

  /**
   * Runs started today (since `since`) and the model time they used: what a budget counts. Of the
   * runs, `nightlyEvals` are the nightly evaluation's questions (an eval nobody asked for). A
   * follow-up (`continue`) finishes the question its first run was counted for: its model time
   * counts, the run does not (audit 2026-12-03 bugs 2.1: a hand-off cost a supervisor two of its
   * day's runs, and the row could read 5 of 4).
   */
  function usageSince(agentId, since) {
    const rows = agentId === null
      ? prepare("SELECT usage_json, kind, requested_by FROM agent_runs WHERE started_at >= ?").all(since)
      : prepare("SELECT usage_json, kind, requested_by FROM agent_runs WHERE agent_id = ? AND started_at >= ?").all(agentId, since);
    let modelMs = 0; let tokens = 0; let nightlyEvals = 0; let followUps = 0;
    for (const row of rows) {
      const usage = parse(row.usage_json, {});
      modelMs += (Number(usage.modelMs) || 0) + (Number(usage.loadMs) || 0);
      tokens += (Number(usage.promptTokens) || 0) + (Number(usage.completionTokens) || 0);
      if (row.kind === "eval" && !row.requested_by) nightlyEvals += 1;
      if (row.kind === "continue") followUps += 1;
    }
    return { runs: rows.length - followUps, nightlyEvals, modelMs, tokens };
  }

  /** An agent's runs since `since` that people asked, and their model time, by the person who asked (M113). */
  function usageByAskerSince(agentId, since) {
    const byAsker = new Map();
    for (const row of prepare("SELECT usage_json, kind, requested_by FROM agent_runs WHERE agent_id = ? AND started_at >= ? AND requested_by IS NOT NULL").all(agentId, since)) {
      const usage = parse(row.usage_json, {});
      const used = byAsker.get(row.requested_by) ?? { runs: 0, modelMs: 0 };
      // A follow-up is the same question, as usageSince counts it.
      if (row.kind !== "continue") used.runs += 1;
      used.modelMs += (Number(usage.modelMs) || 0) + (Number(usage.loadMs) || 0);
      byAsker.set(row.requested_by, used);
    }
    return byAsker;
  }

  /**
   * What other agents' findings did since `since` (M44): the hand-offs answered from a specialist's
   * finding instead of a run, and the answers that cited a finding.
   */
  function findingsUseSince(since) {
    let runsSaved = 0; let answers = 0;
    for (const row of prepare("SELECT usage_json FROM agent_runs WHERE started_at >= ?").all(since)) {
      const usage = parse(row.usage_json, {});
      runsSaved += Number(usage.runsSaved) || 0;
      if (Number(usage.findingsCited) > 0) answers += 1;
    }
    return { runsSaved, answers };
  }

  // ---- steps ----

  const stepOf = (row) => ({
    seq: row.seq, kind: row.kind, name: row.name ?? null, state: row.state, input: parse(row.input_json, null), output: row.output ?? null,
    flags: parse(row.flags_json, {}), startedAt: row.started_at, durationMs: row.duration_ms ?? null, tokensIn: row.tokens_in ?? null, tokensOut: row.tokens_out ?? null,
  });

  function addStep(runId, { kind, name = null, state = "done", input = null, output = null, flags = {}, startedAt = null, durationMs = null, tokensIn = null, tokensOut = null }) {
    return transaction(() => {
      const seq = Number(prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM agent_run_steps WHERE run_id = ?").get(runId).next);
      if (seq > 200) return null;
      prepare(`INSERT INTO agent_run_steps (run_id, seq, kind, name, state, input_json, output, flags_json, started_at, duration_ms, tokens_in, tokens_out)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, seq, kind, name, state, input === null ? null : json(input), output, json(flags), startedAt ?? iso(), durationMs, tokensIn, tokensOut);
      return stepOf(prepare("SELECT * FROM agent_run_steps WHERE run_id = ? AND seq = ?").get(runId, seq));
    });
  }

  const listSteps = (runId) => prepare("SELECT * FROM agent_run_steps WHERE run_id = ? ORDER BY seq").all(runId).map(stepOf);
  const countSteps = (runId, kind, state = null) => Number((state === null
    ? prepare("SELECT COUNT(*) AS count FROM agent_run_steps WHERE run_id = ? AND kind = ?").get(runId, kind)
    : prepare("SELECT COUNT(*) AS count FROM agent_run_steps WHERE run_id = ? AND kind = ? AND state = ?").get(runId, kind, state)).count);

  // ---- plans (M45.6) ----

  const planOf = (row) => row && {
    id: row.id, agentId: row.agent_id, runId: row.run_id, title: row.title, steps: parse(row.steps_json, []), cursor: row.cursor,
    state: row.state, reason: row.reason ?? null, createdAt: row.created_at, updatedAt: row.updated_at, deadlineAt: row.deadline_at,
  };
  /** Plans still going: carrying out a step, or waiting on a job, a check or a person. */
  const openPlanStates = ["running", "waiting"];

  function createPlan({ agentId, runId, title, steps, deadlineAt }) {
    const id = randomUUID();
    const at = iso();
    prepare("INSERT INTO agent_plans (id, agent_id, run_id, title, steps_json, cursor, state, created_at, updated_at, deadline_at) VALUES (?, ?, ?, ?, ?, 0, 'running', ?, ?, ?)")
      .run(id, agentId, runId, title, json(steps), at, at, deadlineAt);
    return getPlan(id);
  }
  const getPlan = (id) => planOf(prepare("SELECT * FROM agent_plans WHERE id = ?").get(String(id ?? "")));
  const openPlans = (agentId = null) => (agentId
    ? prepare(`SELECT * FROM agent_plans WHERE agent_id = ? AND state IN ('running', 'waiting') ORDER BY created_at`).all(agentId)
    : prepare(`SELECT * FROM agent_plans WHERE state IN ('running', 'waiting') ORDER BY created_at`).all()).map(planOf);
  /**
   * A checkpoint: the plan's steps, where it is and its state, written together, only while the plan
   * is still the one that was read (`expectedUpdatedAt`) and still open. Null when it moved meanwhile.
   */
  function savePlan(id, { steps, cursor, state, reason = null }, expectedUpdatedAt) {
    const changed = prepare(`UPDATE agent_plans SET steps_json = ?, cursor = ?, state = ?, reason = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND state IN (${openPlanStates.map(() => "?").join(", ")})`)
      .run(json(steps), cursor, state, reason, iso(), id, expectedUpdatedAt, ...openPlanStates).changes;
    return Number(changed) ? getPlan(id) : null;
  }

  // ---- acting (M45.5) ----

  /** The steps where a run staged a job itself: each names the job in its flags. A plan's steps (M45.6) are the plan's. */
  const actionSteps = (runId) => prepare("SELECT * FROM agent_run_steps WHERE run_id = ? AND kind = 'action' AND json_extract(flags_json, '$.jobId') IS NOT NULL AND json_extract(flags_json, '$.planId') IS NULL ORDER BY seq").all(runId).map(stepOf);
  /** The run that staged a job, and the plan it was a step of, when an agent's did: `{ runId, planId }`. */
  const runForJob = (jobId) => {
    const row = prepare("SELECT run_id, json_extract(flags_json, '$.planId') AS plan_id FROM agent_run_steps WHERE kind = 'action' AND json_extract(flags_json, '$.jobId') = ? LIMIT 1").get(String(jobId ?? ""));
    return row ? { runId: row.run_id, planId: row.plan_id ?? null } : null;
  };
  /** How many jobs an agent staged since `since`: its day's limit. */
  const countActionsSince = (agentId, since) => Number(prepare(`SELECT COUNT(*) AS count FROM agent_run_steps s JOIN agent_runs r ON r.id = s.run_id
    WHERE r.agent_id = ? AND s.kind = 'action' AND json_extract(s.flags_json, '$.jobId') IS NOT NULL AND s.started_at >= ?`).get(agentId, since).count);
  /** The jobs agents staged since `since`, with their runs: whatever still waits on a person is among them. */
  const actionsSince = (since) => prepare("SELECT run_id AS runId, json_extract(flags_json, '$.jobId') AS jobId, json_extract(flags_json, '$.planId') AS planId, started_at AS startedAt FROM agent_run_steps WHERE kind = 'action' AND json_extract(flags_json, '$.jobId') IS NOT NULL AND started_at >= ? ORDER BY started_at")
    .all(since).map((row) => ({ runId: row.runId, jobId: row.jobId, planId: row.planId ?? null, startedAt: row.startedAt }));

  // ---- notes ----

  const noteOf = (row) => ({
    id: row.id, agentId: row.agent_id, title: row.title, body: row.body, source: parse(row.source_json, {}), createdAt: row.created_at, updatedAt: row.updated_at, freshUntil: row.fresh_until ?? null,
    pinned: Boolean(row.pinned), shared: Boolean(row.shared), readRole: row.read_role ?? "owner", finding: row.finding ?? null,
  });

  /**
   * Keep a note: one with the same title, learned at the same role, is replaced, and the oldest
   * unpinned ones go past `maxNotes`. `readRole` is what the run that learned it could read: another
   * agent sees a shared note only if its own run may read as much. A same-title note learned at
   * another role is kept apart (2026-10 sweep 4: an owner's run took over an operator's note, id and
   * all, and the operator read the owner's words back through it). Findings (M44) are kept apart
   * too: never replaced by a note of the same title, never counted against `maxNotes`.
   */
  function writeNote(agentId, { title, body, source = {}, freshUntil = null, maxNotes = 50, readRole = "owner", shared = false }) {
    return transaction(() => {
      const at = iso();
      const existing = prepare("SELECT id FROM agent_notes WHERE agent_id = ? AND finding IS NULL AND lower(title) = lower(?) AND read_role = ?").get(agentId, title, readRole);
      const id = existing?.id ?? randomUUID();
      if (existing) prepare("UPDATE agent_notes SET body = ?, source_json = ?, updated_at = ?, fresh_until = ?, shared = ? WHERE id = ?").run(body, json(source), at, freshUntil, shared ? 1 : 0, id);
      else prepare("INSERT INTO agent_notes (id, agent_id, title, body, source_json, created_at, updated_at, fresh_until, read_role, shared) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, agentId, title, body, json(source), at, at, freshUntil, readRole, shared ? 1 : 0);
      // Never the note just written: with as many pinned as it keeps, that one was dropped, and
      // every note an agent wrote failed (2026-10 sweep 5).
      const dropped = prepare("SELECT id FROM agent_notes WHERE agent_id = ? AND pinned = 0 AND finding IS NULL AND id != ? AND id NOT IN (SELECT id FROM agent_notes WHERE agent_id = ? AND finding IS NULL ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ?)").all(agentId, id, agentId, maxNotes).map((entry) => entry.id);
      for (const gone of dropped) { prepare("DELETE FROM agent_notes WHERE id = ?").run(gone); prepare("DELETE FROM agent_vectors WHERE kind = 'note' AND item_id = ?").run(gone); }
      return noteOf(prepare("SELECT * FROM agent_notes WHERE id = ?").get(id));
    });
  }

  const listNotes = (agentId, { limit = 100 } = {}) => prepare("SELECT * FROM agent_notes WHERE agent_id = ? AND finding IS NULL ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ?").all(agentId, Math.min(Math.max(limit, 1), 200)).map(noteOf);
  const getNote = (agentId, noteId) => { const row = prepare("SELECT * FROM agent_notes WHERE agent_id = ? AND id = ?").get(agentId, noteId); return row ? noteOf(row) : null; };
  /** Notes other agents shared, from agents that still exist. Findings are offered on their own (M44). */
  const listSharedNotes = ({ exceptAgentId = null, limit = 200 } = {}) => prepare("SELECT n.* FROM agent_notes n JOIN agents a ON a.id = n.agent_id WHERE n.shared = 1 AND n.finding IS NULL AND a.deleted_at IS NULL AND n.agent_id IS NOT ? ORDER BY n.updated_at DESC LIMIT ?").all(exceptAgentId, limit).map(noteOf);

  /**
   * An agent's finding (M44): one per agent and kind ("routine" or "answer"), replaced each time,
   * shared, never pinned. `readRole` is what the run that found it could read.
   */
  function writeFinding(agentId, { kind, title, body, source = {}, freshUntil, readRole = "owner" }) {
    return transaction(() => {
      const at = iso();
      const existing = prepare("SELECT id FROM agent_notes WHERE agent_id = ? AND finding = ?").get(agentId, kind);
      const id = existing?.id ?? randomUUID();
      if (existing) prepare("UPDATE agent_notes SET title = ?, body = ?, source_json = ?, updated_at = ?, fresh_until = ?, read_role = ?, shared = 1, pinned = 0 WHERE id = ?").run(title, body, json(source), at, freshUntil, readRole, id);
      else prepare("INSERT INTO agent_notes (id, agent_id, title, body, source_json, created_at, updated_at, fresh_until, read_role, shared, finding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)").run(id, agentId, title, body, json(source), at, at, freshUntil, readRole, kind);
      prepare("DELETE FROM agent_vectors WHERE kind = 'note' AND item_id = ?").run(id);
      return noteOf(prepare("SELECT * FROM agent_notes WHERE id = ?").get(id));
    });
  }
  /** Findings, newest first: one agent's (`agentId`), or every other agent's that still exists (`exceptAgentId`). */
  const listFindings = ({ agentId = null, exceptAgentId = null, limit = 100 } = {}) => (agentId
    ? prepare("SELECT * FROM agent_notes WHERE agent_id = ? AND finding IS NOT NULL ORDER BY updated_at DESC, rowid DESC LIMIT ?").all(agentId, limit)
    : prepare("SELECT n.* FROM agent_notes n JOIN agents a ON a.id = n.agent_id WHERE n.finding IS NOT NULL AND a.deleted_at IS NULL AND n.agent_id IS NOT ? ORDER BY n.updated_at DESC, n.rowid DESC LIMIT ?").all(exceptAgentId, limit)).map(noteOf);
  /** What an agent shared, forgotten: the owner turned its sharing off. */
  const deleteFindings = (agentId) => Number(prepare("DELETE FROM agent_notes WHERE agent_id = ? AND finding IS NOT NULL").run(agentId).changes);
  /** Forget: the note and its embedding go, overwritten on disk (secure_delete). */
  const deleteNote = (agentId, noteId) => transaction(() => {
    const changed = Number(prepare("DELETE FROM agent_notes WHERE agent_id = ? AND id = ?").run(agentId, noteId).changes) > 0;
    if (changed) prepare("DELETE FROM agent_vectors WHERE kind = 'note' AND item_id = ?").run(noteId);
    return changed;
  });
  /**
   * A person's edit of a note: its words, how long it stays fresh, pinned, shared. A finding is
   * forgotten, not edited. New words, and `trusted` - the person's word that it is fine as it is -
   * are that person's: the owner's no longer carry the flag of the run that kept it (2026-10 sweep
   * 3); anyone else's (`by`, the person, as { id, role }) clear it only for runs that read no more
   * than they may (`trustedBy`), and their words are theirs (`wordsBy`), held to them by a run that
   * reads more (sweep 4: an operator's Trust, or their rewrite, cleared a note for the owner's runs).
   * Only new words count: the same words sent back with a new freshness or title are still the
   * run's (sweep 4: the edit sheet sent them every time, and so trusted the fact). A new title alone
   * never vouches for the words under it (sweep 5: the owner renaming an operator's note trusted
   * it); it makes them the editor's only when an earlier word outranked theirs - their title is
   * theirs, and never the owner's.
   */
  function updateNote(agentId, noteId, { title, body, freshUntil, pinned, shared, trusted = false, by = null }) {
    return transaction(() => {
      const current = prepare("SELECT * FROM agent_notes WHERE agent_id = ? AND id = ? AND finding IS NULL").get(agentId, noteId);
      if (!current) return null;
      const source = parse(current.source_json, {});
      const newWords = body !== undefined && body !== current.body;
      const newTitle = title !== undefined && title !== current.title;
      const person = by?.role ? { id: by.id ?? null, role: by.role } : null;
      const outranks = (earlier) => !earlier?.role || roleAtLeast(person.role, earlier.role);
      let next = source;
      if (newWords || trusted) {
        if (!person || person.role === "owner") { const { injectionHop: _hop, injectionFrom: _from, ...rest } = source; next = { ...rest, injection: false }; }
        // New words are vouched for by whoever wrote them; a Trust never lowers an earlier one's word.
        if (person && (newWords || outranks(source.trustedBy))) next = { ...next, trustedBy: person };
      }
      const lowersWord = newTitle && Boolean(source.wordsBy?.role) && !roleAtLeast(person?.role ?? "viewer", source.wordsBy.role);
      if (person && (newWords || (trusted && outranks(source.wordsBy)) || lowersWord)) next = { ...next, wordsBy: person };
      // A run's own `wordsBy` says whom it learned for; `editedBy` says a person rewrote it, and
      // the agent's next run leaves it as they wrote it (M115).
      if (person && newWords) next = { ...next, editedBy: { ...person, at: iso() } };
      const cleared = next === source ? current.source_json : json(next);
      prepare("UPDATE agent_notes SET title = ?, body = ?, fresh_until = ?, pinned = ?, shared = ?, source_json = ?, updated_at = ? WHERE id = ?")
        .run(title ?? current.title, body ?? current.body, freshUntil === undefined ? current.fresh_until : freshUntil, pinned === undefined ? current.pinned : pinned ? 1 : 0, shared === undefined ? current.shared : shared ? 1 : 0, cleared, iso(), noteId);
      if (body !== undefined || title !== undefined) prepare("DELETE FROM agent_vectors WHERE kind = 'note' AND item_id = ?").run(noteId);
      return noteOf(prepare("SELECT * FROM agent_notes WHERE id = ?").get(noteId));
    });
  }

  // ---- conversations ----

  const threadOf = (row) => row && { id: row.id, agentId: row.agent_id, personId: row.person_id, summary: row.summary, turns: parse(row.turns_json, []), updatedAt: row.updated_at };
  const getThread = (agentId, personId) => threadOf(prepare("SELECT * FROM agent_threads WHERE agent_id = ? AND person_id = ?").get(agentId, personId));
  function saveThread(agentId, personId, { summary, turns }) {
    const at = iso();
    prepare(`INSERT INTO agent_threads (id, agent_id, person_id, summary, turns_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, person_id) DO UPDATE SET summary = excluded.summary, turns_json = excluded.turns_json, updated_at = excluded.updated_at`).run(randomUUID(), agentId, personId, summary, json(turns), at);
    return getThread(agentId, personId);
  }
  const deleteThread = (agentId, personId) => Number(prepare("DELETE FROM agent_threads WHERE agent_id = ? AND person_id = ?").run(agentId, personId).changes) > 0;

  // ---- episodes: what past runs found ----

  const episodeOf = (row) => ({ id: row.id, agentId: row.agent_id, runId: row.run_id ?? null, text: row.text, readRole: row.read_role, createdAt: row.created_at });
  function addEpisode({ agentId, runId, text, readRole, keep = 200 }) {
    return transaction(() => {
      const id = randomUUID();
      prepare("INSERT INTO agent_episodes (id, agent_id, run_id, text, read_role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, agentId, runId, text, readRole, iso());
      const dropped = prepare("SELECT id FROM agent_episodes WHERE agent_id = ? AND id NOT IN (SELECT id FROM agent_episodes WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)").all(agentId, agentId, keep).map((entry) => entry.id);
      for (const gone of dropped) { prepare("DELETE FROM agent_episodes WHERE id = ?").run(gone); prepare("DELETE FROM agent_vectors WHERE kind = 'episode' AND item_id = ?").run(gone); }
      return episodeOf(prepare("SELECT * FROM agent_episodes WHERE id = ?").get(id));
    });
  }
  const listEpisodes = (agentId, { limit = 100 } = {}) => prepare("SELECT * FROM agent_episodes WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(agentId, Math.min(Math.max(limit, 1), 200)).map(episodeOf);
  const deleteEpisode = (agentId, episodeId) => transaction(() => {
    const changed = Number(prepare("DELETE FROM agent_episodes WHERE agent_id = ? AND id = ?").run(agentId, episodeId).changes) > 0;
    if (changed) prepare("DELETE FROM agent_vectors WHERE kind = 'episode' AND item_id = ?").run(episodeId);
    return changed;
  });

  // ---- embeddings ----

  function setVector(kind, itemId, { model, vector, textHash }) {
    prepare(`INSERT INTO agent_vectors (kind, item_id, model, dims, vector, text_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, item_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, vector = excluded.vector, text_hash = excluded.text_hash, updated_at = excluded.updated_at`)
      .run(kind, itemId, model, vector.byteLength / 4, vector, textHash, iso());
  }
  /** What is stored about these kinds' vectors without the vectors themselves (M48.5): `${kind}:${id}` to { model, textHash }. */
  function vectorKeys(kinds) {
    const rows = prepare(`SELECT kind, item_id, model, text_hash FROM agent_vectors WHERE kind IN (${kinds.map(() => "?").join(", ")})`).all(...kinds);
    return new Map(rows.map((row) => [`${row.kind}:${row.item_id}`, { model: row.model, textHash: row.text_hash }]));
  }
  /** How many of a run's steps answered a call so far (M48.5): the T number the next output gets, without the trace. */
  /** A follow-up's steps carried from its first run (audit 2026-12-03 function 3.2): outputs it was given, not calls it made. */
  const countCarried = (runId) => Number(prepare("SELECT COUNT(*) AS count FROM agent_run_steps WHERE run_id = ? AND json_extract(flags_json, '$.carried') = 1").get(runId).count);
  const countOutputs = (runId, kinds) => Number(prepare(`SELECT COUNT(*) AS count FROM agent_run_steps WHERE run_id = ? AND state = 'done' AND kind IN (${kinds.map(() => "?").join(", ")})`).get(runId, ...kinds).count);
  /** How many runs since `since` ended at this limit (M48.6): what the Usage tab says about the context. */
  const countRunsWithLimit = (limit, since) => Number(prepare("SELECT COUNT(*) AS count FROM agent_runs WHERE started_at >= ? AND json_extract(flags_json, '$.limit') = ?").get(since, limit).count);
  /** How an agent's runs ended since `since`, evaluations left out (audit 2026-12-03 Q3.1): { state: count }. */
  /**
   * An agent's work since a time (M58): its runs by state (the agent's own housekeeping and its
   * evaluations left out), how many stopped at a limit or answered with the tools' lines, its plans
   * by what people did with them, and the feedback on its answers.
   */
  function trackRecord(agentId, since) {
    const runs = prepare(`SELECT state, COUNT(*) AS count,
        SUM(CASE WHEN json_extract(flags_json, '$.limitReached') THEN 1 ELSE 0 END) AS limited,
        SUM(CASE WHEN json_extract(flags_json, '$.fallback') THEN 1 ELSE 0 END) AS pasted
      FROM agent_runs WHERE agent_id = ? AND finished_at >= ? AND kind NOT IN ('eval', 'learn', 'index', 'describe', 'check', 'plan') GROUP BY state`).all(agentId, since);
    const cards = prepare("SELECT CASE WHEN json_extract(flags_json, '$.closed') IS NULL THEN state ELSE 'closed' END AS state, COUNT(*) AS count FROM agent_proposals WHERE agent_id = ? AND kind = 'plan' AND created_at >= ? GROUP BY 1").all(agentId, since);
    const feedback = prepare("SELECT verdict, COUNT(*) AS count FROM agent_feedback WHERE agent_id = ? AND given_at >= ? GROUP BY verdict").all(agentId, since);
    return {
      runs: Object.fromEntries(runs.map((row) => [row.state, { count: Number(row.count), limited: Number(row.limited ?? 0), pasted: Number(row.pasted ?? 0) }])),
      cards: Object.fromEntries(cards.map((row) => [row.state, Number(row.count)])),
      feedback: Object.fromEntries(feedback.map((row) => [row.verdict, Number(row.count)])),
    };
  }
  const runStatesSince = (agentId, since) => Object.fromEntries(prepare("SELECT state, COUNT(*) AS count FROM agent_runs WHERE agent_id = ? AND finished_at >= ? AND kind != 'eval' GROUP BY state").all(agentId, since).map((row) => [row.state, Number(row.count)]));
  /** A stamp that changes when the book or the thumbs change (M48.5): what a cached count is keyed on. */
  const trainingStamp = (agentId) => {
    const examples = prepare("SELECT COUNT(*) AS count, COALESCE(MAX(rowid), 0) AS last FROM agent_examples WHERE agent_id = ?").get(agentId);
    const feedback = prepare("SELECT COUNT(*) AS count, COALESCE(MAX(given_at), '') AS last FROM agent_feedback WHERE agent_id = ?").get(agentId);
    return `${examples.count}:${examples.last}|${feedback.count}:${feedback.last}`;
  };
  /** Every stored vector of these kinds: `${kind}:${id}` to { model, vector, textHash }. */
  function vectorsOf(kinds) {
    const rows = prepare(`SELECT kind, item_id, model, vector, text_hash FROM agent_vectors WHERE kind IN (${kinds.map(() => "?").join(", ")})`).all(...kinds);
    return new Map(rows.map((row) => [`${row.kind}:${row.item_id}`, { model: row.model, vector: row.vector, textHash: row.text_hash }]));
  }
  /**
   * The stored vectors of these items alone, by their own keys (`${kind}:${id}`, the table's primary key): a search
   * over one agent's notes reads those notes' vectors, not every agent's. Asked a fixed number at a time, the last
   * lot padded with its own last id, so one compiled statement serves every size.
   */
  const vectorLot = 200;
  function vectorsFor(keys) {
    const byKind = new Map();
    for (const key of new Set(keys)) {
      const cut = String(key).indexOf(":");
      if (cut < 1) continue;
      const kind = key.slice(0, cut);
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind).push(key.slice(cut + 1));
    }
    const found = new Map();
    const select = prepare(`SELECT kind, item_id, model, vector, text_hash FROM agent_vectors WHERE kind = ? AND item_id IN (${Array.from({ length: vectorLot }, () => "?").join(", ")})`);
    for (const [kind, ids] of byKind) {
      for (let start = 0; start < ids.length; start += vectorLot) {
        const lot = ids.slice(start, start + vectorLot);
        while (lot.length < vectorLot) lot.push(lot[lot.length - 1]);
        for (const row of select.all(kind, ...lot)) found.set(`${row.kind}:${row.item_id}`, { model: row.model, vector: row.vector, textHash: row.text_hash });
      }
    }
    return found;
  }
  const deleteVector = (kind, itemId) => prepare("DELETE FROM agent_vectors WHERE kind = ? AND item_id = ?").run(kind, itemId);
  const deleteVectorsLike = (kind, prefix) => prepare("DELETE FROM agent_vectors WHERE kind = ? AND item_id LIKE ?").run(kind, `${prefix}%`);
  const countVectors = () => Number(prepare("SELECT COUNT(*) AS count FROM agent_vectors").get().count);

  // ---- examples: the work a person approved (M46) ----

  const exampleOf = (row) => row && ({
    id: row.id, agentId: row.agent_id, source: row.source, signal: row.signal, request: row.request, plan: parse(row.plan_json, []),
    answer: row.answer ?? null, route: row.route ?? null, model: row.model ?? null, readRole: row.read_role, createdAt: row.created_at,
    intent: parse(row.intent_json, null), seed: row.source.startsWith("seed:"),
  });
  /**
   * Keep an example: one per agent and source (a run, or a template's seed). A source already kept is
   * left as it was, so the first approval's record stands; `keep` is the most an agent keeps besides
   * its seeds, oldest dropped first with their vectors.
   */
  function addExample({ agentId, source, signal, request, plan, intent = null, answer = null, route = null, model = null, readRole = "owner", keep = 300 }) {
    return transaction(() => {
      const existing = prepare("SELECT * FROM agent_examples WHERE agent_id = ? AND source = ?").get(agentId, source);
      if (existing) return { ...exampleOf(existing), added: false };
      const id = randomUUID();
      prepare("INSERT INTO agent_examples (id, agent_id, source, signal, request, plan_json, intent_json, answer, route, model, read_role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, agentId, source, signal, request, json(plan), intent ? json(intent) : null, answer, route, model, readRole, iso());
      const dropped = prepare("SELECT id FROM agent_examples WHERE agent_id = ? AND source NOT LIKE 'seed:%' AND id NOT IN (SELECT id FROM agent_examples WHERE agent_id = ? AND source NOT LIKE 'seed:%' ORDER BY created_at DESC, rowid DESC LIMIT ?)").all(agentId, agentId, keep).map((entry) => entry.id);
      for (const gone of dropped) { prepare("DELETE FROM agent_examples WHERE id = ?").run(gone); prepare("DELETE FROM agent_vectors WHERE kind = 'example' AND item_id = ?").run(gone); }
      return { ...exampleOf(prepare("SELECT * FROM agent_examples WHERE id = ?").get(id)), added: true };
    });
  }
  const listExamples = (agentId, { limit = 400 } = {}) => prepare("SELECT * FROM agent_examples WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(agentId, Math.min(Math.max(limit, 1), 1_000)).map(exampleOf);
  const listAllExamples = ({ limit = 5_000 } = {}) => prepare("SELECT * FROM agent_examples ORDER BY created_at DESC, rowid DESC LIMIT ?").all(Math.min(Math.max(limit, 1), 20_000)).map(exampleOf);
  const countExamples = (agentId) => prepare("SELECT COUNT(*) AS count, SUM(CASE WHEN source LIKE 'seed:%' THEN 1 ELSE 0 END) AS seeds FROM agent_examples WHERE agent_id = ?").get(agentId);
  const getExample = (agentId, exampleId) => exampleOf(prepare("SELECT * FROM agent_examples WHERE agent_id = ? AND id = ?").get(agentId, String(exampleId ?? "")));
  const deleteExample = (agentId, exampleId) => transaction(() => {
    const changed = Number(prepare("DELETE FROM agent_examples WHERE agent_id = ? AND id = ?").run(agentId, exampleId).changes) > 0;
    if (changed) prepare("DELETE FROM agent_vectors WHERE kind = 'example' AND item_id = ?").run(exampleId);
    return changed;
  });
  /** The example a run left, if any, taken back: a thumbs down after a thumbs up. */
  const deleteExampleOfRun = (agentId, runId) => transaction(() => {
    const row = prepare("SELECT id FROM agent_examples WHERE agent_id = ? AND source = ?").get(agentId, String(runId ?? ""));
    if (!row) return false;
    prepare("DELETE FROM agent_examples WHERE id = ?").run(row.id);
    prepare("DELETE FROM agent_vectors WHERE kind = 'example' AND item_id = ?").run(row.id);
    return true;
  });

  // ---- feedback ----

  function setFeedback(runId, { agentId, version, model = null, verdict, note = null, givenBy }) {
    prepare(`INSERT INTO agent_feedback (run_id, agent_id, version, model, verdict, note, given_by, given_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET verdict = excluded.verdict, note = excluded.note, given_by = excluded.given_by, given_at = excluded.given_at`).run(runId, agentId, version, model, verdict, note, givenBy, iso());
    return getFeedback(runId);
  }
  const feedbackOf = (row) => row && { runId: row.run_id, agentId: row.agent_id, version: row.version, model: row.model ?? null, verdict: row.verdict, note: row.note ?? null, givenBy: row.given_by ?? null, givenAt: row.given_at };
  const getFeedback = (runId) => feedbackOf(prepare("SELECT * FROM agent_feedback WHERE run_id = ?").get(String(runId ?? "")));
  const listFeedback = (agentId, { limit = 500 } = {}) => prepare("SELECT * FROM agent_feedback WHERE agent_id = ? ORDER BY given_at DESC LIMIT ?").all(agentId, limit).map(feedbackOf);

  // ---- proposals ----

  const proposalOf = (row) => row && {
    id: row.id, agentId: row.agent_id ?? null, runId: row.run_id ?? null, source: row.source, title: row.title, reason: row.reason ?? "",
    steps: parse(row.steps_json, []), dropped: parse(row.dropped_json, []), flags: parse(row.flags_json, {}), state: row.state, forRole: row.for_role,
    requestedBy: row.requested_by ?? null, createdAt: row.created_at, expiresAt: row.expires_at, decidedBy: row.decided_by ?? null, decidedAt: row.decided_at ?? null, jobIds: parse(row.job_ids_json, []),
    kind: row.kind ?? "plan", question: row.question ?? null,
  };

  /**
   * A card. `kind`: plan (steps to stage), question (the agent asks before guessing), or
   * escalation (it hands something to the owner: low confidence, a limit, a risk).
   */
  function createProposal({ agentId = null, runId = null, source = "agent", kind = "plan", title, reason = "", question = null, steps = [], dropped = [], flags = {}, forRole, requestedBy = null, expiresAt }) {
    const id = randomUUID();
    prepare(`INSERT INTO agent_proposals (id, agent_id, run_id, source, kind, title, reason, question, steps_json, dropped_json, flags_json, state, for_role, requested_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`).run(id, agentId, runId, source, kind, title, reason, question, json(steps), json(dropped), json(flags), forRole, requestedBy, iso(), expiresAt);
    return getProposal(id);
  }

  const getProposal = (id) => proposalOf(prepare("SELECT * FROM agent_proposals WHERE id = ?").get(String(id ?? "")));
  const listProposals = ({ states = ["open"], limit = 50 } = {}) => prepare(`SELECT * FROM agent_proposals WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...states, Math.min(Math.max(limit, 1), 200)).map(proposalOf);

  function decideProposal(id, { state, decidedBy, jobIds = [] }) {
    const changed = prepare("UPDATE agent_proposals SET state = ?, decided_by = ?, decided_at = ?, job_ids_json = ? WHERE id = ? AND state = 'open'").run(state, decidedBy, iso(), json(jobIds), id).changes;
    return Number(changed) ? getProposal(id) : null;
  }

  /**
   * Which job a plan's step was staged as (2026-10 sweep 3), kept on the step itself so every page
   * that draws the card knows it. Only while the card is open; null when it is not, or has no such step.
   */
  function setProposalStepJob(id, index, jobId) {
    const proposal = getProposal(id);
    if (!proposal || proposal.state !== "open" || !proposal.steps[index]) return null;
    const steps = proposal.steps.map((step, at) => (at === index ? { ...step, jobId } : step));
    const changed = prepare("UPDATE agent_proposals SET steps_json = ? WHERE id = ? AND state = 'open'").run(json(steps), id).changes;
    return Number(changed) ? getProposal(id) : null;
  }
  /** The open cards one of whose steps was staged as this job (a job id is a UUID: nothing in it is a LIKE wildcard). */
  const listOpenProposalsForJob = (jobId) => (/^[0-9a-f-]{36}$/i.test(String(jobId ?? ""))
    ? prepare("SELECT * FROM agent_proposals WHERE state = 'open' AND steps_json LIKE ?").all(`%"jobId":"${jobId}"%`).map(proposalOf).filter((proposal) => proposal.steps.some((step) => step.jobId === jobId))
    : []);

  /** An agent's open plans, newest first: a run's plan is compared with them before it becomes a card (M108). */
  const listOpenPlans = (agentId) => prepare("SELECT * FROM agent_proposals WHERE agent_id = ? AND kind = 'plan' AND state = 'open' ORDER BY created_at DESC, rowid DESC LIMIT 50").all(String(agentId ?? "")).map(proposalOf);
  /** An agent's plans a person dismissed since `since`, newest first (M68): a run's plan is compared with them too. */
  const listDismissedPlans = (agentId, since) => prepare("SELECT * FROM agent_proposals WHERE agent_id = ? AND kind = 'plan' AND state = 'dismissed' AND decided_at >= ? ORDER BY decided_at DESC, rowid DESC LIMIT 50").all(String(agentId ?? ""), String(since)).map(proposalOf);
  /** An agent's plans that lapsed since `since` with nobody deciding them, newest first; not those BoxPilot closed. */
  const listLapsedPlans = (agentId, since) => prepare("SELECT * FROM agent_proposals WHERE agent_id = ? AND kind = 'plan' AND state = 'expired' AND expires_at >= ? AND json_extract(flags_json, '$.closed') IS NULL ORDER BY expires_at DESC, rowid DESC LIMIT 50").all(String(agentId ?? ""), String(since)).map(proposalOf);
  /** An open card's flags with `flags` laid over them; null when the card is not open. */
  function mergeProposalFlags(id, flags) {
    const row = prepare("SELECT flags_json FROM agent_proposals WHERE id = ? AND state = 'open'").get(String(id ?? ""));
    if (!row) return null;
    prepare("UPDATE agent_proposals SET flags_json = ? WHERE id = ? AND state = 'open'").run(json({ ...parse(row.flags_json, {}), ...flags }), id);
    return getProposal(id);
  }

  const findOpenProposal = (source, title) => proposalOf(prepare("SELECT * FROM agent_proposals WHERE source = ? AND title = ? AND state = 'open'").get(source, title));
  /** An agent's open "needs you to look" card that already says exactly this. */
  const findOpenEscalation = (agentId, reason, forRole) => proposalOf(prepare("SELECT * FROM agent_proposals WHERE agent_id = ? AND kind = 'escalation' AND reason = ? AND for_role = ? AND state = 'open' LIMIT 1").get(agentId, reason, forRole));
  /** An agent's rolling health card for a role (M58): the one open card its limits and doubts land on. */
  const findOpenHealthCard = (agentId, forRole) => proposalOf(prepare("SELECT * FROM agent_proposals WHERE agent_id = ? AND kind = 'escalation' AND for_role = ? AND state = 'open' AND json_extract(flags_json, '$.health') = 1 ORDER BY created_at DESC, rowid DESC LIMIT 1").get(agentId, forRole));
  /** An open card moved on to a later run: its reason and flags replaced, its expiry never shortened. */
  function refreshProposal(id, { runId, title = null, reason, flags, expiresAt }) {
    const changed = prepare("UPDATE agent_proposals SET run_id = ?, title = COALESCE(?, title), reason = ?, flags_json = ?, expires_at = MAX(expires_at, ?) WHERE id = ? AND state = 'open'").run(runId, title, reason, json(flags), expiresAt, id).changes;
    return Number(changed) ? getProposal(id) : null;
  }
  /** An open card given another title and reason; nothing else about it changes. */
  function retitleProposal(id, { title, reason }) {
    const changed = prepare("UPDATE agent_proposals SET title = ?, reason = ? WHERE id = ? AND state = 'open'").run(title, reason, id).changes;
    return Number(changed) ? getProposal(id) : null;
  }
  /** An open card BoxPilot closes itself: it ends as one that expired, with why kept in its flags. */
  function closeProposal(id, { reason, at }) {
    const flagged = mergeProposalFlags(id, { closed: { reason, at } });
    if (!flagged) return null;
    prepare("UPDATE agent_proposals SET state = 'expired' WHERE id = ? AND state = 'open'").run(id);
    return getProposal(id);
  }
  const listProposalsForRun = (runId) => prepare("SELECT * FROM agent_proposals WHERE run_id = ? ORDER BY created_at, rowid LIMIT 10").all(runId).map(proposalOf);

  // ---- documents ----

  // Never the image itself (media): a list of documents is read on every search and every page.
  const documentColumns = "id, title, text, enabled, created_by, created_at, source, external_id, pinned, media_type, described_at, describe_attempts, length(media) AS media_bytes";
  const documentOf = (row) => ({
    id: row.id, title: row.title, text: row.text, enabled: Boolean(row.enabled), createdBy: row.created_by, createdAt: row.created_at, characters: row.text.length,
    source: row.source ?? "upload", externalId: row.external_id ?? null, pinned: Boolean(row.pinned),
    ...(row.media_type ? { mediaType: row.media_type, mediaBytes: Number(row.media_bytes ?? 0), describedAt: row.described_at ?? null, describeAttempts: Number(row.describe_attempts ?? 0) } : {}),
  });

  /** A document: pasted or uploaded by the owner, or brought in by a connector (source, externalId). */
  function addDocument({ title, text, createdBy, source = "upload", externalId = null, pinned = false, mediaType = null, media = null }) {
    const id = randomUUID();
    prepare("INSERT INTO agent_documents (id, title, text, created_by, created_at, source, external_id, pinned, media_type, media) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, title, text, createdBy, iso(), source, externalId, pinned ? 1 : 0, mediaType, media);
    return documentOf(prepare(`SELECT ${documentColumns} FROM agent_documents WHERE id = ?`).get(id));
  }
  /** A connector's document: replaced when it changed, added when new. Returns { document, changed }. */
  function upsertDocument({ source, externalId, title, text, createdBy = null, mediaType = null, media = null }) {
    return transaction(() => {
      const current = prepare(`SELECT ${documentColumns} FROM agent_documents WHERE source = ? AND external_id = ?`).get(source, externalId);
      if (!current) return { document: addDocument({ title, text, createdBy, source, externalId, mediaType, media }), changed: true };
      if (current.text === text && current.title === title && !media) return { document: documentOf(current), changed: false };
      prepare("UPDATE agent_documents SET title = ?, text = ?, created_at = ? WHERE id = ?").run(title, text, iso(), current.id);
      if (media) prepare("UPDATE agent_documents SET media_type = ?, media = ?, described_at = NULL, describe_attempts = 0 WHERE id = ?").run(mediaType, media, current.id);
      prepare("DELETE FROM agent_vectors WHERE kind = 'doc' AND item_id LIKE ?").run(`${current.id}#%`);
      return { document: documentOf(prepare(`SELECT ${documentColumns} FROM agent_documents WHERE id = ?`).get(current.id)), changed: true };
    });
  }
  /**
   * The library's documents, text and all, newest first; `enabled` and `pinned` narrow them in the
   * query (M48.8), so a run that wants the pinned ones does not read every document's text.
   */
  function listDocuments({ enabled = null, pinned = null } = {}) {
    const clauses = [];
    if (enabled !== null) clauses.push(`enabled = ${enabled ? 1 : 0}`);
    if (pinned !== null) clauses.push(`pinned = ${pinned ? 1 : 0}`);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return prepare(`SELECT ${documentColumns} FROM agent_documents ${where} ORDER BY created_at DESC LIMIT 500`).all().map(documentOf);
  }
  /** How many documents the library holds: the limit checks asked for every document's text to count them. */
  const countDocuments = () => Number(prepare("SELECT count(*) AS n FROM agent_documents").get().n);
  const getDocument = (id) => { const row = prepare(`SELECT ${documentColumns} FROM agent_documents WHERE id = ?`).get(String(id ?? "")); return row ? documentOf(row) : null; };
  const findDocument = (title) => { const row = prepare(`SELECT ${documentColumns} FROM agent_documents WHERE enabled = 1 AND lower(title) = lower(?) ORDER BY created_at DESC`).get(String(title ?? "")); return row ? documentOf(row) : null; };
  /** An image document's bytes, for the quiet-hours run that describes it. */
  const getDocumentMedia = (id) => { const row = prepare("SELECT media_type, media FROM agent_documents WHERE id = ?").get(String(id ?? "")); return row?.media ? { mediaType: row.media_type, media: Buffer.from(row.media) } : null; };
  /** Images still waiting to be described: enabled, never described, tried fewer than `attempts` times. */
  const listUndescribed = ({ limit = 2, attempts = 3 } = {}) => prepare(`SELECT ${documentColumns} FROM agent_documents WHERE media IS NOT NULL AND described_at IS NULL AND enabled = 1 AND describe_attempts < ? ORDER BY created_at LIMIT ?`).all(attempts, limit).map(documentOf);
  /** The model's description replaces the placeholder text; a failed try is counted. */
  function describeDocument(id, { text = null } = {}) {
    return transaction(() => {
      if (text === null) return Number(prepare("UPDATE agent_documents SET describe_attempts = describe_attempts + 1 WHERE id = ?").run(id).changes) > 0;
      const changed = Number(prepare("UPDATE agent_documents SET text = ?, described_at = ?, describe_attempts = describe_attempts + 1 WHERE id = ?").run(text, iso(), id).changes) > 0;
      if (changed) prepare("DELETE FROM agent_vectors WHERE kind = 'doc' AND item_id LIKE ?").run(`${id}#%`);
      return changed;
    });
  }
  const countImageDocuments = () => Number(prepare("SELECT COUNT(*) AS count FROM agent_documents WHERE media IS NOT NULL").get().count);

  // ---- what the agents post to Zulip (M38) ----

  const chatPostOf = (row) => row ? ({
    id: row.id, kind: row.kind, agentId: row.agent_id ?? null, runId: row.run_id ?? null, channel: row.channel, topic: row.topic, content: row.content, to: parse(row.recipients_json, null),
    attachment: parse(row.attachment_json, null), state: row.state, attempts: Number(row.attempts ?? 0), error: row.error ?? null, messageId: row.message_id ?? null,
    createdAt: row.created_at, sentAt: row.sent_at ?? null,
  }) : null;
  /**
   * A post waiting to go. The outbox is bounded: past `max` waiting, the oldest waiting post is
   * dropped (and says so) rather than the queue growing. Returns the post and how many were dropped.
   */
  function queueChatPost({ kind, agentId = null, runId = null, channel = "", topic = "", content, attachment = null, to = null }, { max = 200 } = {}) {
    return transaction(() => {
      const id = randomUUID();
      prepare("INSERT INTO agent_chat_posts (id, kind, agent_id, run_id, channel, topic, content, attachment_json, recipients_json, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)").run(id, kind, agentId, runId, channel ?? "", topic ?? "", content, attachment ? json(attachment) : null, Array.isArray(to) && to.length ? json(to) : null, iso());
      const dropped = Number(prepare("UPDATE agent_chat_posts SET state = 'dropped', error = 'The outbox was full; this post was dropped.' WHERE state = 'queued' AND id IN (SELECT id FROM agent_chat_posts WHERE state = 'queued' ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)").run(max).changes);
      return { post: chatPostOf(prepare("SELECT * FROM agent_chat_posts WHERE id = ?").get(id)), dropped };
    });
  }
  /**
   * The last post of an agent's answer where a reply arrived (M47.4): the newest sent reply or
   * finding with a run, in that channel and topic, or in that direct conversation (every recipient
   * the same), so "+1" rates the answer above it.
   */
  function latestAnsweredPost({ channel = null, topic = null, to = null } = {}) {
    // The topic's own newest answer (M48.4): a hundred posts across every channel left a quieter topic with none.
    if (!(Array.isArray(to) && to.length)) {
      return chatPostOf(prepare("SELECT * FROM agent_chat_posts WHERE run_id IS NOT NULL AND kind IN ('reply', 'findings') AND state = 'sent' AND channel = ? AND topic = ? ORDER BY sent_at DESC, created_at DESC, rowid DESC LIMIT 1").get(String(channel ?? ""), String(topic ?? ""))) ?? null;
    }
    const rows = prepare("SELECT * FROM agent_chat_posts WHERE run_id IS NOT NULL AND kind IN ('reply', 'findings') AND state = 'sent' AND recipients_json IS NOT NULL ORDER BY sent_at DESC, created_at DESC, rowid DESC LIMIT 500").all().map(chatPostOf);
    const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
    return rows.find((post) => same(post.to, to)) ?? null;
  }
  const listChatPosts = ({ state = null, limit = 50 } = {}) => (state
    ? prepare("SELECT * FROM agent_chat_posts WHERE state = ? ORDER BY created_at, rowid LIMIT ?").all(state, limit)
    : prepare("SELECT * FROM agent_chat_posts ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit)).map(chatPostOf);
  const getChatPost = (id) => chatPostOf(prepare("SELECT * FROM agent_chat_posts WHERE id = ?").get(String(id ?? "")));
  function markChatPost(id, { state, error = null, messageId = null }) {
    const sent = state === "sent" ? iso() : null;
    return Number(prepare("UPDATE agent_chat_posts SET state = ?, error = ?, message_id = ?, sent_at = COALESCE(?, sent_at), attempts = attempts + 1 WHERE id = ?").run(state, error, messageId, sent, id).changes) > 0;
  }
  const chatPostsSince = (since) => Number(prepare("SELECT COUNT(*) AS count FROM agent_chat_posts WHERE state = 'sent' AND sent_at >= ?").get(since).count);
  const countChatPosts = () => Object.fromEntries(prepare("SELECT state, COUNT(*) AS count FROM agent_chat_posts GROUP BY state").all().map((row) => [row.state, Number(row.count)]));
  /** Everything not waiting, past the newest `keep`: the panel shows the last posts, nothing more. */
  const pruneChatPosts = ({ keep = 200 } = {}) => Number(prepare("DELETE FROM agent_chat_posts WHERE state != 'queued' AND id NOT IN (SELECT id FROM agent_chat_posts WHERE state != 'queued' ORDER BY created_at DESC, rowid DESC LIMIT ?)").run(keep).changes);
  /** Disconnecting drops what was waiting: it would go nowhere. */
  const dropQueuedChatPosts = (reason) => Number(prepare("UPDATE agent_chat_posts SET state = 'dropped', error = ? WHERE state = 'queued'").run(reason).changes);
  const setDocumentEnabled = (id, enabled) => Number(prepare("UPDATE agent_documents SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id).changes) > 0;
  const setDocumentPinned = (id, pinned) => Number(prepare("UPDATE agent_documents SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, id).changes) > 0;
  const deleteDocument = (id) => transaction(() => {
    const changed = Number(prepare("DELETE FROM agent_documents WHERE id = ?").run(id).changes) > 0;
    if (changed) prepare("DELETE FROM agent_vectors WHERE kind = 'doc' AND item_id LIKE ?").run(`${id}#%`);
    return changed;
  });

  // ---- evaluation ----

  function setQuestions(agentId, questions, { updatedBy = null } = {}) {
    prepare("INSERT INTO agent_evals (agent_id, questions_json, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET questions_json = excluded.questions_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at")
      .run(agentId, json(questions), updatedBy, iso());
  }
  const getQuestions = (agentId) => { const row = prepare("SELECT questions_json FROM agent_evals WHERE agent_id = ?").get(agentId); return row ? parse(row.questions_json, []) : null; };

  const evalRunOf = (row) => row && { id: row.id, agentId: row.agent_id, version: row.version, model: row.model ?? null, state: row.state, results: parse(row.results_json, []), score: row.score ?? null, createdBy: row.created_by, createdAt: row.created_at, finishedAt: row.finished_at ?? null, route: row.route ?? null, pairId: row.pair_id ?? null };
  /** An evaluation, tied to the agent's version and the model in use, so accuracy can be followed over both. */
  function createEvalRun({ agentId, version, results, createdBy, model = null, route = null, pairId = null }) {
    const id = randomUUID();
    prepare("INSERT INTO agent_eval_runs (id, agent_id, version, model, state, results_json, created_by, created_at, route, pair_id) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)").run(id, agentId, version, model, json(results), createdBy, iso(), route, pairId);
    return getEvalRun(id);
  }
  const getEvalRun = (id) => evalRunOf(prepare("SELECT * FROM agent_eval_runs WHERE id = ?").get(id));
  const setEvalResults = (id, results) => prepare("UPDATE agent_eval_runs SET results_json = ? WHERE id = ?").run(json(results), id);
  const listEvalRuns = (agentId, limit = 10) => prepare("SELECT * FROM agent_eval_runs WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(agentId, limit).map(evalRunOf).map(settleEvalRun);

  /**
   * An evaluation as its runs have ended. Only the runner's finish graded a question, so a run that
   * ended any other way - cancelled, waited too long in the queue, lost its lease, cut off by a
   * restart, killed - left its evaluation "running" for good, and every later one of that agent was
   * refused as "ran in the last hour". Such a question is graded here, as its run ended, whenever
   * the evaluation is listed; so is one whose run was never queued (BoxPilot stopped part-way through
   * setting the evaluation up). A completed run is left to the runner's finish, which grades its
   * answer a moment after marking it completed; any other ending grades the same either way. A
   * nightly question that was never asked is not graded at all, and left out of the score: refused
   * at hand-out (the night's model time could not pay for it, 2026-10 sweep 3), or stopped before
   * or while it ran by something other than its answer - it waited too long to start, its agent or
   * every agent was paused, the kill switch (sweep 4: each was graded wrong, a false drop in
   * accuracy). A person's evaluation is graded as it ended: they asked for it then.
   */
  function settleEvalRun(evaluation) {
    if (!evaluation || evaluation.state !== "running") return evaluation;
    let settled = evaluation;
    for (const result of evaluation.results) {
      if (result.passed !== null || result.skipped) continue;
      const run = result.runId ? getRun(result.runId) : null;
      if (run && (!finishedStates.has(run.state) || run.state === "completed")) continue;
      const notAsked = !evaluation.createdBy && ["refused", "cancelled", "killed", "interrupted", "timeout"].includes(run?.state);
      const grade = notAsked
        ? { passed: null, skipped: true, found: `${run.state === "refused" || !run.startedAt ? "Not asked" : "Not graded"}: ${run.reason ?? "there was no model time left for it"}` }
        : { passed: false, found: run ? `The run ended ${run.state}` : "The run was never queued" };
      settled = gradeEval(evaluation.id, result.questionId, grade) ?? settled;
    }
    return settled;
  }

  /**
   * Record one question's grade; when none is left pending, the evaluation is done and scored - on
   * the questions graded, none when every one was skipped (`skipped`: never asked, or cut short,
   * for want of the night's model time).
   */
  function gradeEval(evalId, questionId, grade) {
    return transaction(() => {
      const current = getEvalRun(evalId);
      if (!current) return null;
      const results = current.results.map((entry) => (entry.questionId === questionId ? { ...entry, ...grade } : entry));
      const pending = results.some((entry) => entry.passed === null && !entry.skipped);
      const graded = results.filter((entry) => !entry.skipped);
      const score = pending ? null : graded.length ? graded.filter((entry) => entry.passed).length / graded.length : results.length ? null : 0;
      prepare("UPDATE agent_eval_runs SET results_json = ?, state = ?, score = ?, finished_at = ? WHERE id = ?").run(json(results), pending ? "running" : "done", score, pending ? null : iso(), evalId);
      return getEvalRun(evalId);
    });
  }

  // ---- housekeeping ----

  /**
   * Keep what the pages show: finished runs from the last 30 days beyond the newest 500 (their
   * steps go with them), decided or expired proposals after 30 days, finished evaluations beyond
   * the newest 60 per agent (two months of nightly ones: accuracy over time, M40).
   */
  function prune({ keepRuns = 500, runDays = 30, keepEvals = 60, at = now() } = {}) {
    const cutoff = new Date(at.getTime() - runDays * 86_400_000).toISOString();
    const runs = prepare(`DELETE FROM agent_runs WHERE state NOT IN ('queued', 'running') AND queued_at < ? AND id NOT IN (SELECT id FROM agent_runs ORDER BY queued_at DESC, rowid DESC LIMIT ?)`).run(cutoff, keepRuns).changes;
    const proposals = prepare("DELETE FROM agent_proposals WHERE state != 'open' AND created_at < ?").run(cutoff).changes;
    prepare("DELETE FROM agent_plans WHERE state NOT IN ('running', 'waiting') AND updated_at < ?").run(cutoff);
    const evals = prepare("DELETE FROM agent_eval_runs WHERE state = 'done' AND id NOT IN (SELECT id FROM agent_eval_runs e WHERE e.agent_id = agent_eval_runs.agent_id ORDER BY created_at DESC LIMIT ?)").run(keepEvals).changes;
    return { runs: Number(runs), proposals: Number(proposals), evals: Number(evals) };
  }

  function expireProposals(at = now()) {
    return Number(prepare("UPDATE agent_proposals SET state = 'expired' WHERE state = 'open' AND expires_at <= ?").run(at.toISOString()).changes);
  }

  return {
    databasePath, transaction,
    createAgent, getAgent, listAgents, getVersion, listVersions, addVersion, templateBaseOf, setTemplateBase, setPaused, setNextRun, noteEvent, deleteAgent, setWebhook,
    enqueueRun, enqueueFollowUp, getRun, listRuns, listChildren, listTree, activeRuns, claimNext, holdsLease, extendLease, releaseRun, finishRun, mergeRunFlags, setEvalInfo, markAgentRan, usageSince, usageByAskerSince, findingsUseSince,
    addStep, listSteps, countSteps, actionSteps, runForJob, countActionsSince, actionsSince,
    createPlan, getPlan, openPlans, savePlan,
    writeNote, listNotes, getNote, listSharedNotes, deleteNote, updateNote,
    writeFinding, listFindings, deleteFindings,
    getThread, saveThread, deleteThread,
    addEpisode, listEpisodes, deleteEpisode,
    setVector, vectorsOf, vectorsFor, deleteVector, deleteVectorsLike, countVectors,
    addExample, listExamples, listAllExamples, countExamples, getExample, deleteExample, deleteExampleOfRun,
    setFeedback, getFeedback, listFeedback,
    createProposal, getProposal, listProposals, decideProposal, findOpenProposal, findOpenEscalation, findOpenHealthCard, refreshProposal, listProposalsForRun, setProposalStepJob, listOpenProposalsForJob,
    listOpenPlans, listDismissedPlans, listLapsedPlans, mergeProposalFlags, retitleProposal, closeProposal,
    latestAnsweredPost, vectorKeys, countOutputs, countCarried, trainingStamp, countRunsWithLimit, runStatesSince, trackRecord,
    addDocument, upsertDocument, listDocuments, countDocuments, getDocument, findDocument, setDocumentEnabled, setDocumentPinned, deleteDocument,
    getDocumentMedia, listUndescribed, describeDocument, countImageDocuments,
    queueChatPost, listChatPosts, getChatPost, markChatPost, chatPostsSince, countChatPosts, pruneChatPosts, dropQueuedChatPosts,
    setQuestions, getQuestions, createEvalRun, getEvalRun, setEvalResults, listEvalRuns, gradeEval,
    prune, expireProposals,
    close: () => database.close(),
  };
}
