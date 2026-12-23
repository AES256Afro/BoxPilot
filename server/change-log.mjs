/**
 * What changed on this server (M60), from the audit trail in the database: each entry as a line a
 * person reads, with who did it and the page it belongs to. The Changes page pages through it,
 * Today shows what moved since the account last looked, and the agents' `changes.since` words its
 * entries the same way. Sign-ins, notices and the steps of a job (it was queued, it was approved)
 * are routine: hidden unless everything is asked for, so a job shows once, when it ended.
 */

/** Audit types that say nothing changed on the server: sign-ins, notices, the agents' own runs, jobs queued (their end is counted). */
export const quietPrefixes = Object.freeze(["session.", "notifications.", "agents.", "test.", "health.alert.", "operation.elevated-read", "auth."]);
const quietTypes = new Set(["job.created", "plan.created", "schedule.run", "schedule.skipped", "flow.skipped", "stored-secrets.masked", "updates.window.opened", "updates.window.closed"]);
/** Also routine on the page, though the agents' account of a day keeps them: the job's end says it. */
const stepTypes = new Set(["job.approved", "job.more-time", "job.dismissed", "flow.scheduled-run", "flow.webhook-fired"]);

export const isQuiet = (type) => typeof type !== "string" || quietTypes.has(type) || quietPrefixes.some((prefix) => type.startsWith(prefix));
const isRoutine = (type) => isQuiet(type) || stepTypes.has(type);

const text = (value, max = 160) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const namedIn = (details) => ["name", "title", "appId", "app", "domain", "share", "hostname", "username"].map((key) => details?.[key]).find((value) => typeof value === "string" && value.trim());

/**
 * An entry's words: an operation by its title, anything else by its event's own words and the name
 * it carries. `jobTitle` is the job's own title ("Update Jellyfin") when it is still kept.
 * @param {{ type: string, details?: any }} event
 * @param {{ titleOf: (operationId: string) => string | null, jobTitle?: string | null }} names
 */
export function changeWords(event, { titleOf, jobTitle = null }) {
  const details = event.details && typeof event.details === "object" ? event.details : {};
  if (event.type === "job.completed" || event.type === "job.failed" || event.type === "job.cancelled") {
    const operation = typeof details.type === "string" ? details.type.replace(/^op:/, "") : "";
    const what = text(jobTitle, 100) || text(titleOf(operation) ?? operation, 80) || "a job";
    return `${event.type === "job.failed" ? "Failed" : event.type === "job.cancelled" ? "Canceled" : "Done"}: ${what}`;
  }
  const what = text(event.type, 80).replace(/[._-]+/g, " ");
  const name = namedIn(details);
  return `${what.charAt(0).toUpperCase()}${what.slice(1)}${name ? `: ${text(name, 60)}` : ""}`;
}

/** The page an entry belongs to, by its event or its operation's area. */
const pageByPrefix = [
  ["app.", "catalog"], ["catalog.", "catalog"], ["backup.", "backups"], ["controller.", "backups"], ["vm.", "virtualization"], ["storage.", "storage"],
  ["drive.", "storage"], ["samba.", "storage"], ["nfs.", "storage"], ["firewall.", "firewall"], ["ufw.", "firewall"], ["apt.", "updates"], ["packages.", "updates"], ["runtime.", "updates"], ["updates.", "updates"],
  ["system.", "system"], ["network.", "network"], ["tailscale.", "network"], ["hosted.", "hosted"], ["users.", "users"], ["ssh.", "users"],
  ["schedule.", "automations"], ["flow.", "automations"], ["settings.", "settings"], ["people.", "settings"], ["passkey.", "settings"], ["authenticator.", "settings"],
  ["identity.", "settings"], ["oidc.", "settings"], ["recovery-code", "settings"], ["notifications.", "settings"], ["report.", "settings"],
];
const pageOf = (name) => pageByPrefix.find(([prefix]) => String(name).startsWith(prefix))?.[1] ?? null;

/**
 * @param {any} event as state.listAudit returns it
 * @param {{ titleOf: (operationId: string) => string | null, jobOf?: (id: string) => any, people: Map<string, string> }} names
 */
export function changeEntry(event, { titleOf, jobOf = () => null, people }) {
  const isJob = typeof event.type === "string" && event.type.startsWith("job.");
  const job = isJob && typeof event.subjectId === "string" ? jobOf(event.subjectId) : null;
  const operation = isJob && typeof event.details?.type === "string" ? event.details.type.replace(/^op:/, "") : null;
  return {
    id: event.id,
    at: event.createdAt,
    cursor: `${event.createdAt}~${event.seq}`,
    type: event.type,
    words: changeWords(event, { titleOf, jobTitle: job?.title ?? null }),
    who: typeof event.actorId === "string" ? people.get(event.actorId) ?? "an account no longer here" : null,
    failed: event.type === "job.failed" || event.type.endsWith(".failed"),
    routine: isRoutine(event.type),
    jobId: isJob && job ? event.subjectId : null,
    view: pageOf(operation ?? event.type),
  };
}

/**
 * A page of the trail, newest first. Routine entries are left out unless `everything`; the trail is
 * read 200 at a time until `limit` are kept or `maxRead` were read, and `next` continues from the
 * oldest entry read.
 *
 * @param {{ listAudit: (limit?: number, options?: any) => any[], listOwners: () => any[], getJob?: (id: string) => any }} store
 * @param {{ limit?: number, before?: string | null, since?: string | null, actorId?: string | null, everything?: boolean, titleOf: (operationId: string) => string | null, maxRead?: number }} options
 */
export function readChanges(store, { limit = 50, before = null, since = null, actorId = null, everything = false, titleOf, maxRead = 1000 }) {
  const people = new Map(store.listOwners().map((person) => [String(person.id), String(person.username)]));
  const jobOf = (id) => { try { return store.getJob?.(id) ?? null; } catch { return null; } };
  const entries = [];
  let cursor = before;
  let read = 0;
  let exhausted = false;
  while (entries.length < limit && read < maxRead) {
    const batch = store.listAudit(200, { actorId, before: cursor, since, ...(everything ? {} : { except: quietPrefixes }) });
    read += batch.length;
    for (const event of batch) {
      if (entries.length >= limit) break;
      cursor = `${event.createdAt}~${event.seq}`;
      if (!everything && isRoutine(event.type)) continue;
      entries.push(changeEntry(event, { titleOf, jobOf, people }));
    }
    if (batch.length < 200) { exhausted = entries.length < limit || batch.length === 0; break; }
  }
  return { entries, next: exhausted || !cursor ? null : cursor };
}

/** How long a look counts as the same look: reading Today twice in an hour shows the same changes. */
export const lookWindowMs = 60 * 60_000;
const changesLookedSetting = "changesLooked";

/**
 * The account's last look at Today, moved on by this one: the changes since the one before, kept
 * for an hour so a reload shows the same list. A first look shows the last day.
 * @param {{ getSetting: (key: string, fallback: any) => any, setSetting: (key: string, value: any, options?: any) => any }} store
 * @param {string} ownerId @param {Date} now
 */
export function takeLook(store, ownerId, now) {
  const all = store.getSetting(changesLookedSetting, {}) ?? {};
  const mine = all[ownerId] && typeof all[ownerId] === "object" ? all[ownerId] : null;
  const lastAt = Date.parse(mine?.at ?? "");
  const fresh = Number.isFinite(lastAt) && now.getTime() - lastAt < lookWindowMs;
  const since = fresh ? mine.previous ?? null : Number.isFinite(lastAt) ? mine.at : null;
  if (!fresh) {
    // Bounded: an account that left keeps no entry past a hundred others.
    const kept = Object.fromEntries(Object.entries(all).filter(([id]) => id !== ownerId).slice(-100));
    store.setSetting(changesLookedSetting, { ...kept, [ownerId]: { at: now.toISOString(), previous: since } }, { updatedBy: ownerId });
  }
  return { since, first: since === null };
}
