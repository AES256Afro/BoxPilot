import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { fetchGuarded, isLinkLocalAddress } from "./outbound-guard.mjs";
import { heldKey, heldLimit, holds, isQuiet, normalizeQuietHours, quietHoursKey, summaryOf } from "./quiet-hours.mjs";
import { logged } from "./logged-loop.mjs";
/**
 * Failed-job push notifications (M8.4 v1). Subscribes to the store's job events and sends
 * one push per failed job to the configured targets: ntfy, Gotify, a plain webhook, or (M63)
 * Discord, Telegram or Matrix. The catalog can deploy ntfy or Gotify on this host, so alerts need
 * no cloud account. A second target (M63) gets every push the first does.
 */

export const notificationKinds = Object.freeze(["ntfy", "gotify", "webhook", "discord", "telegram", "matrix"]);
const settingKey = "notifications";
const secondKey = "notifications.second";
const slots = Object.freeze({ first: settingKey, second: secondKey });

// Discord's own hosts only: anything else that takes the same JSON is a webhook.
const discordWebhook = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{1,25}\/[A-Za-z0-9_-]{1,128}$/;
const telegramToken = /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/;
const telegramChat = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
// Room versions before 12 end in :server; version 12 IDs are the hash alone.
const matrixRoom = /^![A-Za-z0-9._=+-]{1,200}(?::[A-Za-z0-9.-]{1,253}(?::\d{1,5})?)?$/;

/**
 * Whether fetch() can send to this address. It refuses one it cannot parse, or one with a user name
 * or password in it, and its error then quotes the whole URL - a Gotify token in the query, a
 * webhook's password - which would go on to the audit log and the page.
 */
function usableUrl(url) {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
}

/**
 * A failed job whose failure is already being dealt with, by the steps written on it: one a
 * BoxPilot restart cut off (state.recoverInterruptedJobs), which whoever owns it tells through the
 * health-alert ledger, and one somebody has since tried again with more time (M30.3). Each later
 * gets a step - whether it ran again (M30.2), the retry that was staged - and after a restart this
 * process does not remember having pushed it, so without this each such step pushed it again.
 */
const failureAlreadyHandled = (job) => (job?.steps ?? []).some((step) => (step.name === "recovery" && step.state === "required") || (step.name === "retry" && step.state === "staged")
  // Dismissing an old failure writes a step too: pressed after a restart, it pushed "X failed" for a failure the owner had just waved away.
  || (step.name === "dismissed" && step.state === "completed"));

/** Shorter than this, a topic on a public ntfy is a name someone can guess (the panel's new topics are 25). */
const guessableTopicLength = 16;

/**
 * Whether an ntfy URL is one only this house reaches: loopback, a private or link-local address, a
 * tailnet name or address, or a name with no public domain. Anything else, ntfy.sh among them, is
 * public. The Settings panel holds the same rule for the form; this is it for a target already saved.
 * @param {string} url
 */
function privateNtfyServer(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return true; }
  if (!host.includes(".") && !host.includes(":")) return true;
  if (/\.(local|lan|home\.arpa|internal|ts\.net)$/.test(host)) return true;
  // The address ranges are for addresses only: "10.example.com" and "fd.example.com" are names on
  // the internet. An IPv4 address written inside IPv6 (::ffff:192.168.1.5) is judged as itself.
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  const v4 = mapped ? [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join(".") : host.replace(/^::ffff:/, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(v4);
  if (host.includes(":")) return host === "::1" || /^(fc|fd|fe80)/.test(host);
  return false;
}

/**
 * A saved ntfy target anyone can read (M103): a public server and a topic short enough to guess, or
 * the "boxpilot" the form once filled in. Changing the form's starting value protected nobody who
 * had already saved it, and those are the servers that were exposed.
 * @param {{ kind?: string, url?: string | null, topic?: string | null } | null} target
 */
export function guessableNtfyTarget(target) {
  if (target?.kind !== "ntfy" || typeof target.url !== "string") return false;
  const topic = String(target.topic ?? "");
  return !privateNtfyServer(target.url) && (topic.length < guessableTopicLength || topic.toLowerCase() === "boxpilot");
}

export function validateTarget(target) {
  if (!target || typeof target !== "object") return "Target must be an object";
  if (!notificationKinds.includes(target.kind)) return `kind must be one of ${notificationKinds.join(", ")}`;
  if (typeof target.url !== "string" || !/^https?:\/\/[^\s]+$/.test(target.url) || target.url.length > 500) return "url must be an http(s) address";
  if (!usableUrl(target.url)) return "url must be a valid http(s) address without a user name or password (use the token field)";
  if (isLinkLocalAddress(new URL(target.url).hostname)) return "url must not be a link-local address";
  if (target.kind === "ntfy" && (typeof target.topic !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(target.topic))) return "topic must be letters, digits, underscore, or hyphen";
  if (target.kind === "gotify" && (typeof target.token !== "string" || target.token.length < 1 || target.token.length > 200)) return "token is required for Gotify";
  // Printable and unbroken: a token rides in a header or the address, and fetch's refusal of a
  // header with a line break in it quotes the whole value, token and all, into the audit log.
  if (target.token !== undefined && target.token !== null && target.token !== "" && (typeof target.token !== "string" || !/^[\x21-\x7e]{1,200}$/.test(target.token))) return "token is invalid";
  if (target.kind === "discord") {
    if (!discordWebhook.test(target.url)) return "url must be a Discord webhook address (https://discord.com/api/webhooks/…)";
    if (target.token) return "A Discord webhook address carries its own key; leave the token empty";
  }
  if (target.kind === "telegram") {
    if (typeof target.token !== "string" || !telegramToken.test(target.token)) return "token must be the bot token @BotFather gave (digits, a colon, then letters)";
    if (typeof target.chatId !== "string" || !telegramChat.test(target.chatId)) return "chatId must be a chat's number or a channel's @name";
  }
  if (target.kind === "matrix") {
    if (typeof target.token !== "string" || !target.token) return "token is required for Matrix (the sending account's access token)";
    if (typeof target.room !== "string" || !matrixRoom.test(target.room)) return "room must be a room ID (!…), from the room's settings";
  }
  return null;
}

/**
 * Where tapping a push goes (M25.2: an approval in BoxPilot): only an https address with nothing
 * in it but a path and a query, or nothing at all.
 */
function clickUrl(click) {
  if (typeof click !== "string" || !URL.canParse(click)) return null;
  const url = new URL(click);
  return url.protocol === "https:" && !url.username && !url.password && !url.hash ? url.href : null;
}

/**
 * A header value fetch will carry. A header is bytes: one character past U+00FF ("Nightly — backups",
 * a name in another script) made fetch refuse the request, so that push could never be sent and was
 * retried every round; Latin-1 went out as bytes that are not UTF-8. ntfy reads RFC 2047.
 */
const headerText = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`);

/** Title, message and link as one text, for the chat services, which have no title of their own. */
const chatText = (title, message, opens, limit) => [String(title ?? ""), String(message ?? ""), opens ?? ""].filter(Boolean).join("\n\n").slice(0, limit);

/** Build the HTTP request for one message; exported for tests. `txn` names a Matrix event once. */
export function buildRequest(target, { title, message, priority = "default", click = null, txn = randomUUID() }) {
  const opens = clickUrl(click);
  if (target.kind === "discord") {
    return {
      url: target.url,
      options: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // No mentions: a job titled "@everyone" would otherwise ping the whole server.
        body: JSON.stringify({ username: "BoxPilot", content: chatText(title, message, opens, 2000), allowed_mentions: { parse: [] } }),
      },
    };
  }
  if (target.kind === "telegram") {
    const base = target.url.replace(/\/+$/, "");
    return {
      url: `${base}/bot${target.token}/sendMessage`,
      options: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Plain text: no parse_mode, so nothing in a job's title is read as markup.
        body: JSON.stringify({ chat_id: target.chatId, text: chatText(title, message, opens, 4096), disable_web_page_preview: true }),
      },
    };
  }
  if (target.kind === "matrix") {
    const base = target.url.replace(/\/+$/, "");
    return {
      url: `${base}/_matrix/client/v3/rooms/${encodeURIComponent(target.room)}/send/m.room.message/${encodeURIComponent(txn)}`,
      options: {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.token}` },
        // m.text, not m.notice: the default push rules keep notices quiet. A plain body, no HTML.
        body: JSON.stringify({ msgtype: "m.text", body: chatText(title, message, opens, 16_000) }),
      },
    };
  }
  if (target.kind === "ntfy") {
    const base = target.url.replace(/\/+$/, "");
    return {
      url: `${base}/${target.topic}`,
      options: {
        method: "POST",
        headers: { Title: headerText(String(title ?? "")), Priority: priority === "high" ? "high" : "default", ...(opens ? { Click: opens } : {}), ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}) },
        body: message,
      },
    };
  }
  if (target.kind === "gotify") {
    const base = target.url.replace(/\/+$/, "");
    return {
      url: `${base}/message?token=${encodeURIComponent(target.token)}`,
      options: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, message, priority: priority === "high" ? 8 : 4, ...(opens ? { extras: { "client::notification": { click: { url: opens } } } } : {}) }),
      },
    };
  }
  return {
    url: target.url,
    options: {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}) },
      body: JSON.stringify({ source: "boxpilot", title, message, priority, ...(opens ? { url: opens } : {}) }),
    },
  };
}

export function createNotificationService({ store, fetcher = fetch, lookup = dnsLookup, now = () => new Date(), claimed = (_job) => false, history = null, timeZone = undefined }) {
  const notified = new Set();

  /** The first target: set whenever any is, because turning it off moves the second up. */
  function getTarget() {
    return store.getSetting(settingKey, null);
  }

  /** Every target, the first and then the second, each with its slot. */
  function targets() {
    return Object.entries(slots).map(([slot, key]) => ({ slot, target: store.getSetting(key, null) })).filter((entry) => entry.target);
  }

  function setTarget(requested, { updatedBy = null, slot = "first" } = {}) {
    if (!Object.hasOwn(slots, slot)) throw new Error("slot must be first or second");
    const key = slots[slot];
    if (requested === null) {
      const second = store.getSetting(secondKey, null);
      // Turning the first off with a second set moves the second up, rather than leaving a second
      // target nothing reads (and every "is a target set" check answering no).
      if (slot === "first" && second) {
        store.setSetting(settingKey, second, { updatedBy });
        store.setSetting(secondKey, null, { updatedBy });
        store.recordAudit("notifications.cleared", { actorId: updatedBy, details: { slot, secondMovedUp: true } });
        return null;
      }
      store.setSetting(key, null, { updatedBy });
      store.recordAudit("notifications.cleared", { actorId: updatedBy, ...(slot === "second" ? { details: { slot } } : {}) });
      return null;
    }
    if (slot === "second" && !getTarget()) throw new Error("Set where alerts go first; a second target goes beside it");
    // Settings never shows the saved token, so changing the address cannot send it back: a change
    // that sends none keeps it, as long as it is still for the same service.
    const stored = store.getSetting(key, null);
    const target = requested && typeof requested === "object" && requested.token === undefined && stored?.token && stored.kind === requested.kind
      ? { ...requested, token: stored.token }
      : requested;
    const problem = validateTarget(target);
    if (problem) throw new Error(problem);
    const saved = {
      kind: target.kind, url: target.url, topic: target.topic ?? null, token: target.token ?? null,
      ...(target.kind === "telegram" ? { chatId: target.chatId } : {}),
      ...(target.kind === "matrix" ? { room: target.room } : {}),
    };
    store.setSetting(key, saved, { updatedBy });
    // The kind only. For a webhook the URL *is* the credential, and the audit log is kept for
    // twenty thousand rows and copied into every controller backup.
    store.recordAudit("notifications.configured", { actorId: updatedBy, details: { kind: saved.kind, hasToken: Boolean(saved.token), ...(slot === "second" ? { slot } : {}) } });
    return saved;
  }

  /**
   * Save the target "Send alerts to the ntfy on this server" proved (notifications.ntfy.connect,
   * M35): the helper found the local ntfy, made the topic and sent the test, and ntfy accepted it,
   * so this only records where it went. It never replaces a target somebody set in Settings, which
   * asks for the owner's password there; the job is refused at staging for the same reason, and
   * this catches one set while it ran.
   */
  function adoptLocalNtfy(result, { updatedBy = null } = {}) {
    if (getTarget()) throw new Error("A notification target was set while this ran, so it was left as it is");
    if (result?.kind !== "ntfy" || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(String(result?.url ?? ""))) throw new Error("The ntfy check did not say where ntfy answers");
    return setTarget({ kind: "ntfy", url: result.url, topic: result.topic }, { updatedBy });
  }

  const describeOne = (target) => (target
    ? { configured: true, kind: target.kind, url: target.url, topic: target.topic ?? null, hasToken: Boolean(target.token), guessable: guessableNtfyTarget(target), ...(target.kind === "telegram" ? { chatId: target.chatId ?? null } : {}), ...(target.kind === "matrix" ? { room: target.room ?? null } : {}) }
    : { configured: false, kind: null, url: null, topic: null, hasToken: false });

  /** Redacted view for the UI: never returns a token. The first target, with the second beside it. */
  function describe() {
    return { ...describeOne(getTarget()), second: describeOne(store.getSetting(secondKey, null)) };
  }

  /**
   * Send a push, or hold it for the summary at the end of quiet hours. `immediate` is for a push the
   * owner asked for just now (the test button), which nobody wants held. `key` and `kind` name the
   * notification centre's entry, so the summary marks it delivered once it goes out.
   */
  async function send({ title, message, priority = "default", click = null }, { immediate = false, key = null, kind = null, slot = null } = {}) {
    const target = getTarget();
    if (!target) throw new Error("No notification target is configured");
    if (!immediate && holds(store.getSetting(quietHoursKey, null), priority, now(), timeZone)) {
      const held = store.getSetting(heldKey, []);
      const kept = [...(Array.isArray(held) ? held : []), { title: String(title ?? "").slice(0, 200), message: String(message ?? "").slice(0, 300), priority, at: now().toISOString(), ...(key && kind ? { key, kind } : {}) }].slice(-heldLimit);
      store.setSetting(heldKey, kept);
      return { sent: false, held: true, kind: target.kind };
    }
    return deliverAll({ title, message, priority, click }, { slot });
  }

  /**
   * One message to every target (or the one slot named, for its test), at once. It is sent when any
   * target took it; a target that refused while another took it is audited by its slot. When all
   * refused, the error says why, each by its slot when there were two.
   */
  async function deliverAll(content, { slot = null } = {}) {
    const chosen = targets().filter((entry) => !slot || entry.slot === slot);
    if (chosen.length === 0) throw new Error(slot ? `No ${slot} notification target is configured` : "No notification target is configured");
    const results = await Promise.allSettled(chosen.map((entry) => deliver(entry.target, content)));
    const failed = results.flatMap((result, index) => (result.status === "rejected" ? [{ slot: chosen[index].slot, kind: chosen[index].target.kind, error: result.reason instanceof Error ? result.reason.message : String(result.reason) }] : []));
    if (failed.length === chosen.length) {
      if (failed.length === 1) throw new Error(failed[0].error);
      throw new Error(failed.map((failure) => `the ${failure.slot} target: ${failure.error}`).join("; ").replace(/^t/, "T"));
    }
    for (const failure of failed) store.recordAudit("notifications.failed", { details: { slot: failure.slot, kind: failure.kind, error: failure.error, at: now().toISOString() } });
    return { sent: true, kind: chosen[0].target.kind, ...(failed.length ? { failed } : {}) };
  }

  async function deliver(target, { title, message, priority, click }) {
    const { url, options } = buildRequest(target, { title, message, priority, click });
    // A target saved before validateTarget refused such an address: say so without quoting it.
    if (!usableUrl(url)) throw new Error("The notification target's address is not one BoxPilot can send to; set the target again in Settings");
    // A token rides in a header or the query, so a redirect is never followed with one (M50); without
    // one each hop is checked against the link-local range, which the saved address was not.
    const response = await fetchGuarded(url, { ...options, signal: AbortSignal.timeout(15_000) }, { fetcher, lookup, followRedirects: !target.token });
    if (!response.ok) throw new Error(`The notification target answered ${response.status}`);
    return { sent: true, kind: target.kind };
  }

  /** Job-event listener: one push per failed job, never re-sent. Errors are audited, not thrown. */
  function onJob(job) {
    if (job.state !== "failed" || notified.has(job.id) || failureAlreadyHandled(job)) return;
    notified.add(job.id);
    if (notified.size > 500) notified.delete(notified.values().next().value);
    // A scheduled run, an automation's step, or a job whose result was not saved is announced as
    // its own condition, once, through the health alerts - and kept as not announced when this
    // cannot reach anyone. Pushing the job too is what made a nightly failure a nightly push.
    let owned = false;
    try { owned = Boolean(claimed(job)); } catch { owned = false; } // unsure means push it: a duplicate beats silence
    if (owned) return;
    // What is left was run by hand, and the person who ran it watched it fail in the dialog that
    // started it; Activity and the Overview keep it after. So a push that reaches no one here is
    // audited, not kept in the ledger. The unattended case - a job a restart cut off, whose page
    // lost its connection before the end - is kept there instead (health-alerts tellInterrupted).
    if (!getTarget()) return;
    const message = (job.error ?? "The job failed; open Activity for the log.").slice(0, 500);
    // The notification centre's record of it (M36): what was pushed, and whether it arrived.
    const said = (delivered) => history?.record({ key: `job.failed:${job.id}`, kind: "job", title: `${job.title} failed`, message, priority: "high", delivered, reason: delivered ? null : "failed" });
    void send({ title: `BoxPilot: ${job.title} failed`, message, priority: "high" }, { key: `job.failed:${job.id}`, kind: "job" })
      .then((result) => {
        if (result && "held" in result && result.held) { history?.record({ key: `job.failed:${job.id}`, kind: "job", title: `${job.title} failed`, message, priority: "high", delivered: false, reason: "held" }); return; }
        store.recordAudit("notifications.sent", { subjectId: job.id, details: { title: job.title } }); said(true);
      })
      .catch((error) => { store.recordAudit("notifications.failed", { subjectId: job.id, details: { error: error.message, at: now().toISOString() } }); said(false); });
  }

  /**
   * Once quiet hours are over, send what waited as one push. Kept until that push is accepted, so a
   * target that is down at 7 a.m. gets the summary on a later minute instead of losing it; only the
   * first failure in a row is audited, so a target down all day is one row, not one a minute.
   */
  let flushFailing = false;
  async function flushHeld() {
    const held = store.getSetting(heldKey, []);
    if (!Array.isArray(held) || !held.length || isQuiet(store.getSetting(quietHoursKey, null), now(), timeZone)) return { sent: false, count: 0 };
    const target = getTarget();
    if (!target) return { sent: false, count: held.length };
    try {
      await deliverAll({ ...summaryOf(held), click: null });
    } catch (error) {
      if (!flushFailing) store.recordAudit("notifications.failed", { details: { error: error.message, held: held.length, at: now().toISOString() } });
      flushFailing = true;
      return { sent: false, count: held.length };
    }
    flushFailing = false;
    // Held while the summary was on its way: kept for the next one.
    const sent = new Set(held.map((item) => JSON.stringify(item)));
    const after = store.getSetting(heldKey, []);
    store.setSetting(heldKey, (Array.isArray(after) ? after : []).filter((item) => !sent.has(JSON.stringify(item))));
    for (const item of held) if (item?.key && item?.kind) history?.record({ key: item.key, kind: item.kind, title: String(item.title ?? "").replace(/^BoxPilot: /, ""), message: item.message, priority: item.priority, delivered: true });
    store.recordAudit("notifications.sent", { details: { title: "quiet hours summary", count: held.length } });
    return { sent: true, count: held.length };
  }

  /** Quiet hours as saved, and how many pushes are waiting for the summary. */
  function quietHours() {
    const held = store.getSetting(heldKey, []);
    return { ...normalizeQuietHours(store.getSetting(quietHoursKey, null)), held: Array.isArray(held) ? held.length : 0, quietNow: isQuiet(store.getSetting(quietHoursKey, null), now(), timeZone) };
  }

  function start({ flushEveryMs = 60_000 } = {}) {
    const unsubscribe = store.subscribeJobs(onJob);
    const timer = setInterval(() => { void flushHeld().catch(logged("held notifications")); }, flushEveryMs);
    timer.unref?.();
    return () => { clearInterval(timer); unsubscribe?.(); };
  }

  return { getTarget, setTarget, adoptLocalNtfy, describe, send, flushHeld, quietHours, onJob, start };
}
