import { useCallback, useEffect, useState } from "react";
import { Button, Checkbox, Field, KeyValue, Notice, Panel, SecretInput, Select, StatusChip, Switch, TextInput } from "../../ui";
import HeartbeatPanel from "./HeartbeatPanel";
import { openView } from "../../activityEvents";
import { alertDestination } from "../../home/alertDestination";
import { passwordAsked, passwordAskedWords, useOwnerPassword } from "../../ownerPassword";
import { tooShort } from "../../passwordRule";

type Kind = "ntfy" | "gotify" | "webhook" | "discord" | "telegram" | "matrix";
type Slot = "first" | "second";
/** One target as the server describes it (server/notifications.mjs): never its token. */
interface TargetView { configured: boolean; kind: Kind | null; url: string | null; topic: string | null; chatId?: string | null; room?: string | null; hasToken: boolean; guessable?: boolean }
/** The first target, with the second beside it (M63); a server from before then sends no second. */
interface NotificationState extends TargetView { second?: TargetView }
interface WatchCondition { key: string; label: string; active: boolean; details: Array<{ title: string; since: string | null; muted?: boolean }>; enabled?: boolean; snoozedUntil?: string | null }

/** The snoozes the server takes (server/alert-mutes.mjs). */
const snoozes = [{ hours: 1, label: "an hour" }, { hours: 4, label: "4 hours" }, { hours: 24, label: "a day" }, { hours: 168, label: "a week" }];
const untilWords = (until: string) => new Date(until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
interface WatchStatus { targetConfigured: boolean; activeCount: number; conditions: WatchCondition[] }
interface QuietHoursState { enabled: boolean; start: string; end: string; holdHigh: boolean; held: number; quietNow: boolean }
interface WeeklyReportStatus { enabled: boolean; cadence: string; nextDueAt: string | null; lastSentAt: string | null; lastResult: "sent" | "not-announced" | "missed" | null; targetConfigured: boolean }

const services: Array<{ value: Kind; label: string }> = [
  { value: "ntfy", label: "ntfy" }, { value: "gotify", label: "Gotify" }, { value: "webhook", label: "Webhook" },
  { value: "discord", label: "Discord" }, { value: "telegram", label: "Telegram" }, { value: "matrix", label: "Matrix" },
];
const serviceLabel = (kind: string | null) => services.find((service) => service.value === kind)?.label ?? kind ?? "";
const telegramApi = "https://api.telegram.org";

/** What each service's form asks for (M63); the server checks each again (validateTarget). */
const urlLabel = (kind: Kind) => (kind === "discord" ? "Webhook URL" : kind === "telegram" ? "Bot API URL" : kind === "matrix" ? "Homeserver URL" : "Server URL");
const urlPlaceholder = (kind: Kind) => (kind === "webhook" ? "https://example.net/hook" : kind === "discord" ? "https://discord.com/api/webhooks/…" : kind === "telegram" ? telegramApi : kind === "matrix" ? "https://matrix.example.org" : "http://127.0.0.1:8093");
const urlHint = (kind: Kind) => (kind === "discord" ? "In Discord: the channel's settings, Integrations, Webhooks, Copy Webhook URL. Whoever has it can post there."
  : kind === "telegram" ? "Telegram's own, unless you run a Bot API server."
    : kind === "matrix" ? "Where the sending account lives." : undefined);
const tokenLabel = (kind: Kind) => (kind === "telegram" ? "Bot token" : kind === "matrix" ? "Access token" : "Token");
const tokenHint = (kind: Kind) => (kind === "gotify" ? "The application token." : kind === "ntfy" ? "An access token, if the topic needs one."
  : kind === "telegram" ? "From @BotFather, after /newbot."
    : kind === "matrix" ? "The sending account's. An account of its own for BoxPilot, invited to the room, is best." : "A bearer token, if the webhook needs one.");
/** A Discord address is its own key: the facts show where it goes, not the key. */
const shownUrl = (view: TargetView) => (view.kind === "discord" ? (view.url ?? "").replace(/\/[^/]+$/, "/…") : view.url ?? "");
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

/**
 * A topic nobody can guess, in the shape server/ops/notifications.mjs's newTopic() makes: boxpilot-
 * and twelve random bytes, base64url. M72: the field used to start as "boxpilot", and on public
 * ntfy.sh anyone subscribed to that name read every alert, sign-in pushes included.
 */
function newTopic() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `boxpilot-${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** Shorter than this, a topic on a public ntfy is a name someone can guess (newTopic's is 25). */
const guessableTopic = 16;

/**
 * Whether an ntfy URL is one only this house reaches: loopback, a private or link-local address, a
 * tailnet name or address, or a name with no public domain (.local, .lan, .home.arpa, one label).
 * Anything else, ntfy.sh among them, is taken to be public. A URL that does not parse is not judged.
 */
function privateServer(url: string) {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return true; }
  if (!host.includes(".") && !host.includes(":")) return true;
  if (/\.(local|lan|home\.arpa|internal|ts\.net)$/.test(host)) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) return true;
  return host === "::1" || /^(fc|fd|fe80)/.test(host);
}

/**
 * The weekly self-report (M30.4): on or off, when it goes, a preview of what it would say now, and
 * a way to send it at once. Sending now goes straight to the target, so a failure shows here.
 */
function WeeklyReport({ csrfToken, targetConfigured }: { csrfToken: string; targetConfigured: boolean }) {
  const [status, setStatus] = useState<WeeklyReportStatus | null>(null);
  const [preview, setPreview] = useState<{ title: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A read that fails is said with a way to try again (M49): the panel used to vanish without a word.
  const [statusError, setStatusError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    fetch("/api/v1/settings/weekly-report")
      .then(async (response) => { if (!response.ok) throw new Error(`The server answered ${response.status}`); return response.json() as Promise<WeeklyReportStatus>; })
      .then((body) => { if (!gone) { setStatus(body); setStatusError(null); } })
      .catch((requestError: unknown) => { if (!gone) setStatusError(requestError instanceof Error ? requestError.message : "Could not read the weekly report"); });
    return () => { gone = true; };
  }, [attempt]);

  const call = async <T,>(url: string, init: RequestInit, done: (body: T) => void, failure: string) => {
    setBusy(true); setError(null); setMessage(null);
    try {
      const response = await fetch(url, init);
      const body = (await response.json().catch(() => ({}))) as T & { error?: string };
      if (!response.ok) throw new Error(body.error ?? failure);
      done(body);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : failure);
    } finally {
      setBusy(false);
    }
  };
  const toggle = () => call("/api/v1/settings/weekly-report", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ enabled: !status?.enabled }) }, (body: WeeklyReportStatus) => setStatus(body), "Could not change the weekly report");
  const show = () => call("/api/v1/settings/weekly-report/preview", {}, (body: { title: string; message: string }) => setPreview(body), "Could not put the report together");
  const send = () => call("/api/v1/settings/weekly-report/send", { method: "POST", headers: { "X-BoxPilot-CSRF": csrfToken } }, (body: { title: string; message: string }) => { setPreview(body); setMessage("Sent. Check your device."); }, "The report could not be sent");

  if (!status) {
    return statusError
      ? <Panel title="Weekly report" padded className="settings-panel"><Notice tone="danger" live title="The weekly report could not be read" action={<Button onClick={() => setAttempt((count) => count + 1)}>Try again</Button>}>{statusError}</Notice></Panel>
      : null;
  }
  return (
    <Panel
      title="Weekly report"
      count={{ status: status.enabled ? "good" : "neutral", label: status.enabled ? "on" : "off" }}
      meta={status.lastResult === "sent" && status.lastSentAt ? <>last sent <b>{when(status.lastSentAt)}</b></> : undefined}
      padded
      className="settings-panel"
    >
      <p className="settings-quiet">
        {status.enabled ? `${status.cadence}, server time${status.nextDueAt ? `; next ${when(status.nextDueAt)}` : ""}.` : "Off."}
        {status.lastResult === "sent" && status.lastSentAt ? ` Last sent ${when(status.lastSentAt)}.` : ""}
        {status.lastResult === "not-announced" ? " The last one reached no one; Home and Ops list it." : ""}
      </p>
      <p className="settings-quiet">One push a week: what ran, what failed, what did not run and why, and what is not covered yet.</p>
      <div className="settings-actions">
        <Button disabled={busy} onClick={() => void show()}>Preview the report</Button>
        <Button disabled={busy || !targetConfigured} onClick={() => void send()}>Send the report now</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void toggle()}>{status.enabled ? "Turn off the weekly report" : "Turn on the weekly report"}</Button>
      </div>
      {/* Not a greyed button with no reason: say what sending needs. */}
      {!targetConfigured && <p className="settings-quiet">Sending needs a notification target: set one above.</p>}
      {preview && (
        <div className="settings-report" aria-label="Weekly report preview">
          <strong>{preview.title}</strong>
          {preview.message.split("\n").map((line, index) => <span key={index}>{line}</span>)}
        </div>
      )}
      {message && <Notice tone="success" live>{message}</Notice>}
      {error && <Notice tone="danger" live>{error}</Notice>}
    </Panel>
  );
}

/**
 * Quiet hours (M36): between two times, pushes wait and go as one summary when the quiet ends.
 * Urgent ones still go unless held too. Anyone signed in sees it; only the owner changes it.
 */
function QuietHours({ csrfToken }: { csrfToken: string }) {
  const [state, setState] = useState<QuietHoursState | null>(null);
  const [draft, setDraft] = useState<Pick<QuietHoursState, "enabled" | "start" | "end" | "holdHigh"> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A failed read has Try again, as the weekly report's has.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    fetch("/api/v1/settings/quiet-hours")
      .then(async (response) => { if (!response.ok) throw new Error(`The server answered ${response.status}`); return response.json() as Promise<QuietHoursState>; })
      .then((body) => { if (!gone) { setState(body); setDraft({ enabled: body.enabled, start: body.start, end: body.end, holdHigh: body.holdHigh }); setError(null); } })
      .catch((requestError: unknown) => { if (!gone) setError(requestError instanceof Error ? requestError.message : "Could not read quiet hours"); });
    return () => { gone = true; };
  }, [attempt]);
  if (!state || !draft) return error ? <Panel title="Quiet hours" padded className="settings-panel"><Notice tone="danger" live title="Quiet hours could not be read" action={<Button onClick={() => setAttempt((count) => count + 1)}>Try again</Button>}>{error}</Notice></Panel> : null;
  const changed = draft.enabled !== state.enabled || draft.start !== state.start || draft.end !== state.end || draft.holdHigh !== state.holdHigh;
  const save = async () => {
    setBusy(true); setError(null); setMessage(null);
    try {
      const response = await fetch("/api/v1/settings/quiet-hours", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify(draft) });
      const body = await response.json().catch(() => ({})) as QuietHoursState & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not save quiet hours");
      setState(body);
      setMessage(body.enabled ? `Pushes wait from ${body.start} to ${body.end}, server time.` : "Quiet hours are off.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save quiet hours");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel
      title="Quiet hours"
      count={{ status: state.enabled ? "good" : "neutral", label: state.enabled ? `${state.start} to ${state.end}` : "off" }}
      meta={state.held ? <><b>{state.held}</b> waiting for the summary</> : state.quietNow ? "quiet now" : undefined}
      padded
      className="settings-panel"
    >
      <Switch checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} label="Hold pushes overnight" description="They go as one summary when the quiet ends. The notification centre has each one as it happens." />
      <div className="settings-actions">
        <Field label="From"><TextInput type="time" value={draft.start} onValueChange={(start) => setDraft({ ...draft, start })} disabled={!draft.enabled} /></Field>
        <Field label="Until"><TextInput type="time" value={draft.end} onValueChange={(end) => setDraft({ ...draft, end })} disabled={!draft.enabled} /></Field>
      </div>
      <Checkbox checked={draft.holdHigh} onChange={(holdHigh) => setDraft({ ...draft, holdHigh })} disabled={!draft.enabled} label="Hold urgent ones too" description="A failing disk, a drive gone, the UPS running low, a failed job. Left off, these still wake you." />
      <p className="settings-quiet">Server time. The test button and "Send the report now" always go at once.</p>
      <p className="settings-quiet">Approval pushes have their own quiet hours, under the bell.</p>
      <div className="settings-actions">
        <Button variant="primary" disabled={busy || !changed} onClick={() => void save()}>Save quiet hours</Button>
      </div>
      {message && <Notice tone="success" live>{message}</Notice>}
      {error && <Notice tone="danger" live>{error}</Notice>}
    </Panel>
  );
}

/**
 * Settings → Notifications: where alerts and the weekly report go (ntfy, Gotify, a webhook, or
 * Discord, Telegram or Matrix; ntfy and Gotify are both in Apps, so the target can live on this very
 * server), a second target that gets every push too (M63), what BoxPilot watches for, and the
 * weekly report. Owner-only (ADR-003): the target and its token are the box's.
 */
export default function NotificationsPanel({ csrfToken, decides = true, onChange }: { csrfToken: string; /** The owner: only they decide what anyone is told (M60). */ decides?: boolean; /** The target changed: the page reads its facts again. */ onChange?: () => void }) {
  const [current, setCurrent] = useState<NotificationState | null>(null);
  // One form at a time: the first target's or the second's (M63).
  const [editing, setEditing] = useState<Slot | null>(null);
  const [kind, setKind] = useState<Kind>("ntfy");
  const [url, setUrl] = useState("");
  const [topic, setTopic] = useState(newTopic);
  const [chatId, setChatId] = useState("");
  const [room, setRoom] = useState("");
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  // Inside the window a password already opened, none is asked for (ownerPassword.tsx).
  const owner = useOwnerPassword();
  const passwordReady = owner.free || !tooShort(password);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [watch, setWatch] = useState<WatchStatus | null>(null);
  // A notification server the owner already installed on this box. BoxPilot can send to it over
  // loopback without anything being exposed, so the target is one click of prefill plus a password.
  const [localServer, setLocalServer] = useState<{ kind: "ntfy" | "gotify"; name: string; sendUrl: string; reachAddress: string | null } | null>(null);
  // A refusal's body ({ error }) used to be kept as the settings, so the panel drew "Off" and a form
  // over a target it had not read: the answer is checked, and a failure is said with Try again.
  const [readError, setReadError] = useState<string | null>(null);
  // Whether the catalog has ntfy and neither it nor Gotify is installed: the form's placeholder
  // address leads nowhere then, and the way to get a server is one press. null until the catalog is read.
  const [noServer, setNoServer] = useState<boolean | null>(null);
  const refresh = () => fetch("/api/v1/settings/notifications")
    .then(async (response) => {
      const body = (await response.json().catch(() => null)) as (NotificationState & { error?: string }) | null;
      if (!response.ok || !body || typeof body.configured !== "boolean") throw new Error(body?.error ?? `The server answered ${response.status}`);
      setCurrent(body); setReadError(null);
    })
    .catch((requestError: unknown) => setReadError(requestError instanceof Error ? requestError.message : "The server did not answer"));
  // The watch list is read apart, with Try again when it fails (M50): it used to vanish without a word.
  const [watchError, setWatchError] = useState<string | null>(null);
  const readWatch = useCallback(() => fetch("/api/v1/settings/watch")
    .then(async (response) => { if (!response.ok) throw new Error(`The server answered ${response.status}`); return response.json() as Promise<WatchStatus>; })
    .then((body) => { setWatch(body && Array.isArray(body.conditions) ? body : null); setWatchError(null); })
    .catch((requestError: unknown) => setWatchError(requestError instanceof Error ? requestError.message : "The watch list could not be read")), []);
  // A switch and a snooze per condition (M60): only the push changes; the condition is still shown.
  const [watchBusy, setWatchBusy] = useState<string | null>(null);
  const [watchChangeError, setWatchChangeError] = useState<string | null>(null);
  const changeWatch = async (key: string, change: { enabled?: boolean; snoozeHours?: number }) => {
    if (watchBusy) return;
    setWatchBusy(key);
    setWatchChangeError(null);
    try {
      const response = await fetch(`/api/v1/settings/watch/${encodeURIComponent(key)}`, { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify(change) });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? `The server answered ${response.status}`);
      await readWatch();
    } catch (requestError) {
      setWatchChangeError(requestError instanceof Error ? requestError.message : "The change was not saved");
    } finally {
      setWatchBusy(null);
    }
  };
  useEffect(() => {
    void refresh();
    void readWatch();
    // ntfy and Gotify are both in the catalog and both can be the target; if one is installed and
    // running, offer to point BoxPilot straight at it rather than making the owner type its address.
    fetch("/api/v1/catalog?view=summary").then((response) => (response.ok ? response.json() : null)).then((data: { applications?: Array<{ manifest: { id: string; name: string }; live: { installed: boolean; container: { running: boolean }; urls: Array<{ host: number }> } | null }>; host?: { lanAddress: string | null; tailscaleDnsName: string | null } } | null) => {
      if (!data?.applications) return;
      setNoServer(data.applications.some((app) => app.manifest.id === "ntfy") && !data.applications.some((app) => (app.manifest.id === "ntfy" || app.manifest.id === "gotify") && app.live?.installed));
      for (const wanted of ["ntfy", "gotify"] as const) {
        const entry = data.applications.find((app) => app.manifest.id === wanted && app.live?.installed && app.live.container.running);
        const port = entry?.live?.urls?.[0]?.host;
        if (entry && port) {
          setLocalServer({ kind: wanted, name: entry.manifest.name, sendUrl: `http://127.0.0.1:${port}`, reachAddress: data.host?.tailscaleDnsName ?? data.host?.lanAddress ?? null });
          break;
        }
      }
    }).catch(() => {});
  }, [readWatch]);

  const pickLocalServer = () => {
    if (!localServer) return;
    setEditing("first");
    setKind(localServer.kind);
    setUrl(localServer.sendUrl);
    // The topic already in the field stays (a saved one, or the random one it started with).
    if (localServer.kind === "ntfy" && !topic) setTopic(newTopic());
    setMessage(null); setError(null);
  };

  const startEdit = (slot: Slot, view: TargetView | null | undefined) => {
    setEditing(slot);
    setKind(view?.kind ?? "ntfy");
    setUrl(view?.url ?? "");
    // A saved topic anyone can read is replaced, not offered again (M103).
    setTopic(view?.guessable || !view?.topic ? newTopic() : view.topic);
    setChatId(view?.chatId ?? "");
    setRoom(view?.room ?? "");
    setToken("");
    setMessage(null); setError(null);
  };

  const save = async (target: { kind: string; url: string; topic?: string; chatId?: string; room?: string; token?: string } | null, slot: Slot) => {
    setBusy(true); setError(null); setMessage(null);
    try {
      const response = await fetch("/api/v1/settings/notifications", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ target, ...(slot === "second" ? { slot } : {}), ...(owner.free ? {} : { password }) }) });
      const body = (await response.json()) as NotificationState & { error?: string; code?: string };
      // Sent without the password, inside a window that has since ended: the field shows, to send it again.
      if (owner.free && passwordAsked(response, body)) { owner.refused(); return; }
      if (!response.ok) throw new Error(body.error ?? "Could not save the notification target");
      setCurrent(body); setEditing(null); setPassword(""); setToken("");
      onChange?.();
      if (!target) {
        // Turning the first off with a second set moves the second up (server/notifications.mjs).
        setMessage(slot === "second" ? "The second target is off." : body.configured ? `The first target is off; ${serviceLabel(body.kind)} takes its place.` : "Notifications are off.");
        return;
      }
      // A saved target nobody has tried is a guess: the test goes at once, and its refusal is said.
      const refusal = await sendTest(slot);
      if (refusal) { setMessage("Saved."); setError(`The test did not go: ${refusal}`); }
      else setMessage("Saved, and a test was sent. Check your device.");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not save the notification target");
    } finally {
      setBusy(false);
    }
  };

  /** Sends the test to one target; null when it went, else why it did not. */
  const sendTest = async (slot: Slot): Promise<string | null> => {
    try {
      const response = await fetch("/api/v1/settings/notifications/test", { method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ slot }) });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      return response.ok ? null : body.error ?? "The test notification failed";
    } catch (requestError) {
      return requestError instanceof Error ? requestError.message : "The test notification failed";
    }
  };
  const test = async (slot: Slot) => {
    setBusy(true); setError(null); setMessage(null);
    const refusal = await sendTest(slot);
    if (refusal) setError(refusal); else setMessage("Test sent. Check your device.");
    setBusy(false);
  };

  const configured = current?.configured === true;
  const second = current?.second?.configured ? current.second : null;
  // M103: a saved ntfy topic anyone can read, on either target (the server judges it).
  const readable = Boolean(current?.guessable || second?.guessable);
  const readableNotice = (
    <Notice tone="warning" title="Anyone can read these alerts">
      This topic is short enough to guess on a public ntfy server, so anyone who subscribes to it gets every push, sign-ins included. Press Change: it fills in a new topic nobody can guess. Then subscribe to that topic in the ntfy app.
    </Notice>
  );
  const form = !configured || editing === "first";
  const offerLocal = Boolean(localServer && form && url !== localServer.sendUrl);
  // The server keeps the saved token when none is sent for the same service.
  const editedView = editing === "second" ? second : configured ? current : null;
  const keepsToken = Boolean(editedView?.hasToken && editedView.kind === kind);
  const tokenReady = Boolean(token) || keepsToken;
  const fieldsReady = Boolean(url) && (kind !== "gotify" || tokenReady)
    && (kind !== "telegram" || (Boolean(chatId) && tokenReady))
    && (kind !== "matrix" || (Boolean(room) && tokenReady));
  const targetInput = () => ({
    kind, url,
    ...(kind === "ntfy" ? { topic } : {}),
    ...(kind === "telegram" ? { chatId } : {}),
    ...(kind === "matrix" ? { room } : {}),
    ...(token && kind !== "discord" ? { token } : {}),
  });
  const facts = (view: TargetView) => [
    { id: "kind", label: "Service", value: serviceLabel(view.kind) },
    { id: "url", label: "Sends to", value: shownUrl(view), mono: true },
    ...(view.kind === "ntfy" && view.topic ? [{ id: "topic", label: "Topic", value: view.topic, mono: true }] : []),
    ...(view.kind === "telegram" && view.chatId ? [{ id: "chat", label: "Chat", value: view.chatId, mono: true }] : []),
    ...(view.kind === "matrix" && view.room ? [{ id: "room", label: "Room", value: view.room, mono: true }] : []),
    ...(view.kind === "discord" ? [] : [{ id: "token", label: "Token", value: view.hasToken ? "kept on this server" : "none" }]),
  ];

  const renderForm = (slot: Slot) => (
    <form className="settings-form" onSubmit={(event) => { event.preventDefault(); if (passwordReady && fieldsReady) void save(targetInput(), slot); }}>
      <div className="settings-grid-form">
        <Field label="Notification service">
          <Select options={services} value={kind} onValueChange={(value) => { const next = value as Kind; setKind(next); if (next === "telegram" && !url) setUrl(telegramApi); }} />
        </Field>
        <Field label={urlLabel(kind)} hint={urlHint(kind)}>
          <TextInput mono placeholder={urlPlaceholder(kind)} value={url} onValueChange={(value) => setUrl(value.trim())} autoComplete="off" spellCheck={false} />
        </Field>
        {kind === "ntfy" && (
          <Field label="Topic" hint={url && !privateServer(url) && topic.length < guessableTopic ? "Anyone who knows this topic can read it on a public server" : undefined}>
            <TextInput mono placeholder="topic" value={topic} onValueChange={(value) => setTopic(value.trim())} autoComplete="off" spellCheck={false} />
          </Field>
        )}
        {kind === "telegram" && (
          <Field label="Chat ID" hint="Your chat's number, or a channel's @name with the bot added as an admin.">
            <TextInput mono placeholder="-1001234567890" value={chatId} onValueChange={(value) => setChatId(value.trim())} autoComplete="off" spellCheck={false} />
          </Field>
        )}
        {kind === "matrix" && (
          <Field label="Room ID" hint="In the room's settings, Advanced; it starts with !.">
            <TextInput mono placeholder="!abc123:example.org" value={room} onValueChange={(value) => setRoom(value.trim())} autoComplete="off" spellCheck={false} />
          </Field>
        )}
        {kind !== "discord" && (
          <Field label={tokenLabel(kind)} optional={kind === "ntfy" || kind === "webhook"} hint={`${tokenHint(kind)}${keepsToken ? " Leave empty to keep the saved token." : ""}`}>
            <SecretInput value={token} onValueChange={setToken} />
          </Field>
        )}
      </div>
      <p className="settings-quiet">The address and any token are kept on this server so alerts can be sent while you are away, and they are included in BoxPilot's own database backups. Use a token scoped to sending notifications rather than one that can do more.</p>
      <div className="settings-form settings-form--row">
        {!owner.free && (
          <Field label="Owner password" hint={owner.asked ? passwordAskedWords : "Changing where alerts go asks for it."}>
            <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} />
          </Field>
        )}
        <div className="settings-actions">
          <Button variant="primary" type="submit" disabled={busy || !passwordReady || !fieldsReady}>{busy ? "Saving…" : "Save"}</Button>
          {(slot === "first" ? configured : Boolean(second)) && <Button disabled={busy || !passwordReady} onClick={() => void save(null, slot)}>Turn off</Button>}
          {editing === slot && <Button variant="ghost" onClick={() => { setEditing(null); setPassword(""); }}>Cancel</Button>}
        </div>
      </div>
      {/* Not greyed buttons with no reason: say what they wait for. */}
      {owner.free ? <p className="settings-quiet">{owner.note}</p> : !busy && tooShort(password) && <p className="settings-quiet">Type your password to save.</p>}
    </form>
  );

  return (
    <>
      <div className="settings-column">
        <Panel
          title="Where alerts go"
          count={current ? { status: configured ? (readable ? "warning" : "good") : "neutral", label: configured ? `On · ${serviceLabel(current.kind)}${second ? ` and ${serviceLabel(second.kind)}` : ""}${readable ? " · readable by anyone" : ""}` : "Off" } : undefined}
          padded
          className="settings-panel"
          footer="A push for a failed job, a new BoxPilot release, a sign-in from a new address, a watched condition turning bad and clearing, and the weekly report."
        >
          {configured && editing !== "first" && current && (
            <>
              {current.guessable && readableNotice}
              <KeyValue layout="rows" items={facts(current)} />
              <div className="settings-actions">
                <Button disabled={busy} onClick={() => void test("first")}>Send a test</Button>
                <Button variant="ghost" onClick={() => startEdit("first", current)}>Change</Button>
              </div>
            </>
          )}
          {!current && !readError && <p className="settings-quiet">Reading…</p>}
          {readError && <Notice tone="danger" live title="The notification settings could not be read" action={<Button onClick={() => void refresh()}>Try again</Button>}>{readError}</Notice>}
          {offerLocal && localServer && (
            <Notice tone="info" title={`${localServer.name} is running on this server`} action={<Button onClick={pickLocalServer}>Use the {localServer.name} on this server</Button>}>
              Point BoxPilot at it in one step.
            </Notice>
          )}
          {localServer && url === localServer.sendUrl && (
            <p className="settings-quiet">Alerts will be sent to the {localServer.name} on this server. To get them on your phone, open the {localServer.name} app and subscribe to {kind === "ntfy" ? <>topic <code>{topic}</code></> : "this server"}{localServer.reachAddress ? <> at <code>{localServer.reachAddress}</code></> : ""}. If the app is only reachable from this server, publish it on your tailnet first. <Button variant="ghost" onClick={() => openView("catalog", { app: localServer.kind })}>Open {localServer.name} in Apps</Button></p>
          )}
          {form && current && !configured && noServer && (
            <Notice tone="info" title="No notification server yet" action={<Button onClick={() => openView("catalog", { app: "ntfy" })}>Open ntfy in Apps</Button>}>
              Install ntfy on this server, or use an ntfy server you already have.
            </Notice>
          )}
          {form && current && renderForm("first")}
          {configured && editing !== "first" && current && (
            <section className="settings-sub" aria-labelledby="settings-second-target-title">
              <h3 id="settings-second-target-title" className="settings-sub__title">Also send to</h3>
              {second && editing !== "second" ? (
                <>
                  {second.guessable && readableNotice}
                  <KeyValue layout="rows" items={facts(second)} />
                  <div className="settings-actions">
                    <Button disabled={busy} onClick={() => void test("second")} aria-label="Send a test to the second target">Send a test</Button>
                    <Button variant="ghost" onClick={() => startEdit("second", second)} aria-label="Change the second target">Change</Button>
                  </div>
                </>
              ) : editing === "second" ? renderForm("second") : (
                <div className="settings-actions">
                  <Button variant="ghost" onClick={() => startEdit("second", null)}>Add a second target…</Button>
                  <span className="settings-quiet">Every push goes to both: your phone and a family chat, say.</span>
                </div>
              )}
            </section>
          )}
          {message && <Notice tone="success" live>{message}</Notice>}
          {error && <Notice tone="danger" live>{error}</Notice>}
        </Panel>
        <WeeklyReport csrfToken={csrfToken} targetConfigured={configured} />
        <QuietHours csrfToken={csrfToken} />
      </div>

      <div className="settings-column">
        {/* M39.3: something outside this server that notices when it goes quiet. */}
        <HeartbeatPanel csrfToken={csrfToken} />
        {!watch && watchError && (
          <Panel title="What BoxPilot watches" padded className="settings-panel">
            <Notice tone="danger" live title="The watch list could not be read" action={<Button onClick={() => void readWatch()}>Try again</Button>}>{watchError}</Notice>
          </Panel>
        )}
        {watch && (
          <Panel
            title="What BoxPilot watches"
            count={{ status: watch.activeCount ? "warning" : "good", label: watch.activeCount ? `${watch.activeCount} needs attention` : "All clear" }}
            meta={watch.targetConfigured ? "checked every 15 minutes" : "no target: these cannot reach you"}
            className="settings-panel"
            footer={<>A push when one turns bad, and again when it clears. A scheduled task or automation that keeps failing is one push until it works again; anything that could not be sent is listed on Home and Ops.{decides ? " Switched off or snoozed, a condition is still checked and shown on Today, Home and the bell; only the push waits." : ""}</>}
          >
            {watchChangeError && <Notice tone="danger" live title="The change was not saved" onDismiss={() => setWatchChangeError(null)}>{watchChangeError}</Notice>}
            <ul className="settings-watch" aria-label="Conditions BoxPilot watches for">
              {watch.conditions.map((condition) => {
                const told = condition.enabled !== false;
                const snoozed = told && condition.snoozedUntil ? condition.snoozedUntil : null;
                return (
                  <li key={condition.key} className="settings-watch__item" data-quiet={!told || snoozed ? "true" : undefined} title={condition.active ? condition.details.map((detail) => detail.title).join("; ") : "Clear"}>
                    <span className="settings-watch__label">{condition.label}{condition.active && condition.details.length > 1 ? ` (${condition.details.length})` : ""}</span>
                    <span className="settings-watch__state">
                      <StatusChip status={condition.active ? "warning" : "good"}>{condition.active ? "needs a look" : "clear"}</StatusChip>
                      {!told ? <span className="settings-watch__quiet">not pushed</span> : snoozed ? <span className="settings-watch__quiet">snoozed until {untilWords(snoozed)}</span> : null}
                      {/* The chip looked like a link and went nowhere (M49): the page the condition belongs to is a button away. */}
                      {condition.active && <Button variant="ghost" onClick={() => { const to = alertDestination(condition.key); openView(to.view, to.tab ? { tab: to.tab } : {}); }} aria-label={`Open the page for ${condition.label}`}>Open</Button>}
                    </span>
                    {decides && (
                      <span className="settings-watch__controls">
                        {told && (snoozed
                          ? <Button variant="ghost" busy={watchBusy === condition.key} onClick={() => void changeWatch(condition.key, { snoozeHours: 0 })} aria-label={`End the snooze on ${condition.label}`}>End snooze</Button>
                          : <Select aria-label={`Snooze ${condition.label}`} value="" disabled={watchBusy !== null} placeholder="Snooze…" options={snoozes.map((snooze) => ({ value: String(snooze.hours), label: `for ${snooze.label}` }))} onValueChange={(value) => { const hours = Number(value); if (hours) void changeWatch(condition.key, { snoozeHours: hours }); }} />)}
                        <Switch checked={told} disabled={watchBusy !== null} busy={watchBusy === condition.key} onChange={(checked) => void changeWatch(condition.key, { enabled: checked })} label={<span className="ui-visually-hidden">Push {condition.label}</span>} />
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </Panel>
        )}
      </div>
    </>
  );
}
