import { errorWords, readJson } from "./http";
import { clearLastKnown } from "./pwa/lastKnown";

export interface Owner {
  id: string;
  username: string;
  role?: "owner" | "operator" | "viewer" | "disabled";
}

export interface AuthStatus {
  bootstrapRequired: boolean;
  authenticated: boolean;
  owner: Owner | null;
  csrfToken: string | null;
  expiresAt: string | null;
  /** The latest this session can be renewed to (three days from signing in), however busy it is (M89). */
  sessionCap?: string | null;
  /** ISO time until which high-risk approvals need no password (set by a recent password entry). */
  elevatedUntil?: string | null;
  /**
   * Set only by the page, never by the server: BoxPilot could not be reached, and this is the session
   * this device remembered (M25.1). Nothing can be changed until BoxPilot answers again.
   */
  offline?: boolean;
  /** Set by the server when this browser's session was ended because it came from another network address. */
  signedOut?: "address-changed";
}

/** An auth failure with the server's machine-readable code (e.g. device_password_required). */
export class AuthError extends Error {
  code: string | null;
  username: string | null;
  constructor(message: string, code: string | null = null, username: string | null = null) { super(message); this.code = code; this.username = username; }
}

/**
 * An auth answer. BoxPilot's own refusal keeps its words and code (a wrong password, a device to
 * confirm); anything else - a proxy's page while BoxPilot restarts, a reply that is not JSON - is said
 * in readJson's words (M89), not "Authentication request failed". A fetch that got no answer at all
 * rejects with the browser's TypeError, which callers put in words with errorWords.
 */
async function authRequest(path: string, body?: Record<string, string>): Promise<AuthStatus> {
  const response = await fetch(path, body ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  } : undefined);
  noteSessionCap(response.headers?.get?.("x-boxpilot-session-cap") ?? null);
  const copy = typeof response.clone === "function" ? response.clone() : response;
  const result = await response.json().catch(() => null) as (AuthStatus & { error?: string; code?: string; username?: string }) | null;
  if (response.ok && result && typeof result === "object") return result;
  if (!response.ok && typeof result?.error === "string" && result.error) throw new AuthError(result.error, result.code ?? null, result.username ?? null);
  try {
    await readJson<AuthStatus>(copy);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new AuthError(errorWords(error, "Authentication request failed"), typeof code === "string" ? code : null);
  }
  throw new AuthError("Authentication request failed");
}

/*
 * Why this browser is looking at the sign-in page (M36). Sessions live in BoxPilot's database and
 * survive a restart or an update; they end twelve hours after last use (three days after signing in
 * at most), or when ended from elsewhere (a
 * password change, "sign out everywhere else", a role change). The page used to go back to signing
 * in without a word, which after an update looked as if the update had signed the owner out. Only
 * the session's end time is remembered here, per browser, and signing out forgets it.
 */
const sessionMark = "boxpilot:signed-in-until";
/**
 * Who that session was (M25.1): the account id, name and role, so the installed app opened with no
 * network can show that account's last known state instead of a sign-in page it cannot submit. No
 * token and no password; it goes when the session does.
 */
const accountMark = "boxpilot:signed-in-as";
/**
 * The latest the session can be kept to (M89): three days from signing in, sent by the server as
 * X-BoxPilot-Session-Cap. The ten-minute notice tells "you signed in three days ago" from "unused".
 */
const capMark = "boxpilot:signed-in-cap";

function noteSessionCap(capAt: string | null): void {
  if (!capAt || !Number.isFinite(Date.parse(capAt))) return;
  try { window.localStorage.setItem(capMark, capAt); } catch { /* private window: the notice falls back to asking */ }
}

/** When this browser's session can be kept to at the latest, if the server has said; null otherwise. */
export function sessionCapAt(): string | null {
  try { return window.localStorage.getItem(capMark); } catch { return null; }
}

export type SignedOutReason = "expired" | "ended" | "address-changed";

export function rememberSession(status: AuthStatus | null): void {
  try {
    if (!status?.authenticated || !status.expiresAt) return;
    window.localStorage.setItem(sessionMark, status.expiresAt);
    // This session's own cap replaces whatever an earlier session left; none said is none known.
    if (status.sessionCap && Number.isFinite(Date.parse(status.sessionCap))) window.localStorage.setItem(capMark, status.sessionCap);
    else window.localStorage.removeItem(capMark);
    if (status.owner) window.localStorage.setItem(accountMark, JSON.stringify({ id: status.owner.id, username: status.owner.username, role: status.owner.role ?? "owner" }));
  } catch { /* private window: nothing to say later */ }
}

/**
 * A session renewed by an ordinary request says so in a response header. Store the new end, so what
 * this browser says after a sign-out stays true, and ask the app to read its status again, which
 * moves the sign-out timer and the ten-minute notice.
 */
export function noteSessionRenewal(expiresAt: string | null, capAt: string | null = null): void {
  noteSessionCap(capAt);
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) return;
  try {
    const known = window.localStorage.getItem(sessionMark);
    if (known === expiresAt) return;
    window.localStorage.setItem(sessionMark, expiresAt);
  } catch { /* private window: the app still hears it below */ }
  window.dispatchEvent(new Event("boxpilot:auth-changed"));
}

/** Watch this page's own API responses for a renewed session. Pages call fetch directly, so this is the one place that sees them all. */
export function watchSessionRenewals(target: typeof window = window): void {
  const original = target.fetch.bind(target);
  target.fetch = async (...args: Parameters<typeof fetch>) => {
    const response = await original(...args);
    try { noteSessionRenewal(response.headers?.get?.("x-boxpilot-session-expires") ?? null, response.headers?.get?.("x-boxpilot-session-cap") ?? null); } catch { /* never break a request over this */ }
    return response;
  };
}

export function forgetSession(): void {
  try { window.localStorage.removeItem(sessionMark); window.localStorage.removeItem(accountMark); window.localStorage.removeItem(capMark); } catch { /* nothing kept */ }
  // What the phone kept to show offline goes with the session (M25.1).
  clearLastKnown();
}

/**
 * BoxPilot says this device is not signed in: forget who it was and what was kept to show offline,
 * but keep the session's end time, which says why the sign-in page is showing (signedOutReason).
 */
export function forgetAccount(): void {
  try { window.localStorage.removeItem(accountMark); } catch { /* nothing kept */ }
  clearLastKnown();
}

/**
 * The account whose session this device holds, while that session has time left, for opening the
 * app offline (M25.1); null otherwise. The server decides everything once it answers again.
 */
export function rememberedAccount(now = Date.now()): { owner: Owner; expiresAt: string } | null {
  try {
    const until = window.localStorage.getItem(sessionMark);
    const raw = window.localStorage.getItem(accountMark);
    if (!until || !raw || !(Date.parse(until) > now)) return null;
    const owner = JSON.parse(raw) as Partial<Owner>;
    if (typeof owner?.id !== "string" || typeof owner.username !== "string") return null;
    const role = owner.role === "operator" || owner.role === "viewer" ? owner.role : "owner";
    return { owner: { id: owner.id, username: owner.username, role }, expiresAt: until };
  } catch {
    return null;
  }
}

/**
 * Why BoxPilot says this browser is not signed in: what the server said, when it said it (a session
 * presented from another network address is ended there), otherwise what this browser remembers.
 */
export function signedOutReasonFor(status: Pick<AuthStatus, "signedOut"> | null | undefined, now = Date.now()): SignedOutReason | null {
  return status?.signedOut === "address-changed" ? "address-changed" : signedOutReason(now);
}

/** Whether a session this browser had ran out (twelve hours unused, or three days) or was ended elsewhere; null if it had none. */
export function signedOutReason(now = Date.now()): SignedOutReason | null {
  let until: string | null = null;
  try { until = window.localStorage.getItem(sessionMark); } catch { return null; }
  if (!until) return null;
  const at = Date.parse(until);
  return Number.isFinite(at) && at <= now + 60_000 ? "expired" : "ended";
}

/** Said when an API answer shows the session has gone, so the page can go to sign-in and say why. */
export const sessionEndedEvent = "boxpilot:session-ended";

export function fetchAuthStatus(): Promise<AuthStatus> {
  return authRequest("/api/v1/auth/status");
}

/**
 * "Stay signed in" (M89): one request that needs the session, so the server renews it as any use
 * does. Resolves with the session's end as the server now has it: later than before when it moved,
 * the same when it could not (the session is at its three-day cap). No new end on the answer is not
 * the cap by itself: another tab may have renewed it a moment ago, so the status is read to say which.
 * The end reaches the app as any renewal does (noteSessionRenewal).
 */
export async function keepSessionAlive(): Promise<string | null> {
  const response = await fetch("/api/v1/auth/sessions", { cache: "no-store" });
  await readJson(response);
  const renewed = response.headers?.get?.("x-boxpilot-session-expires") ?? null;
  noteSessionRenewal(renewed, response.headers?.get?.("x-boxpilot-session-cap") ?? null);
  if (renewed && Number.isFinite(Date.parse(renewed))) return renewed;
  const status = await fetchAuthStatus();
  if (!status.authenticated || !status.expiresAt || !Number.isFinite(Date.parse(status.expiresAt))) return null;
  noteSessionRenewal(status.expiresAt, status.sessionCap ?? null);
  return status.expiresAt;
}

export function bootstrapOwner(username: string, password: string, bootstrapToken: string): Promise<AuthStatus> {
  return authRequest("/api/v1/auth/bootstrap", { username, password, bootstrapToken })
    .then((result) => ({ ...result, bootstrapRequired: false }));
}

/** The password sign-in; with an authenticator app on the account, its code is the second step (M61). */
export function loginOwner(username: string, password: string, authenticatorCode?: string): Promise<AuthStatus> {
  return authRequest("/api/v1/auth/login", { username, password, ...(authenticatorCode ? { authenticatorCode } : {}) })
    .then((result) => ({ ...result, bootstrapRequired: false }));
}

export async function logoutOwner(csrfToken: string): Promise<void> {
  const response = await fetch("/api/v1/auth/logout", { method: "POST", headers: { "X-BoxPilot-CSRF": csrfToken } });
  if (!response.ok && response.status !== 204) throw new Error("Logout failed");
}

/** Drop the elevated window early so high-risk approvals ask for the password again. */
export async function dropElevation(csrfToken: string): Promise<void> {
  const response = await fetch("/api/v1/auth/elevate", { method: "DELETE", headers: { "X-BoxPilot-CSRF": csrfToken } });
  if (!response.ok && response.status !== 204) throw new Error("Could not lock the session");
}

export interface IdentityOptions {
  tailscale: { available: boolean; login: string | null; displayName: string | null; node: string | null; linked: boolean };
  github: { configured: boolean };
  passkey?: { registered: boolean };
}

export function fetchIdentityOptions(): Promise<IdentityOptions> {
  return fetch("/api/v1/auth/identity").then(async (response) => {
    return readJson<IdentityOptions>(response);
  });
}

export function loginWithTailscale(password?: string): Promise<AuthStatus> {
  return authRequest("/api/v1/auth/tailscale", password ? { password } : {}).then((result) => ({ ...result, bootstrapRequired: false }));
}

export interface GithubFlow { flowId: string; userCode: string; verificationUri: string; expiresIn: number; intervalSeconds: number }

export async function startGithubSignIn(): Promise<GithubFlow> {
  const response = await fetch("/api/v1/auth/github/start", { method: "POST" });
  const body = (await response.json().catch(() => ({}))) as GithubFlow & { error?: string };
  if (!response.ok) throw new Error(body.error ?? "Could not start GitHub sign-in");
  return body;
}

export async function pollGithubSignIn(flowId: string, csrfToken: string | null = null): Promise<{ status: string; error?: string | null; session?: AuthStatus; linked?: boolean; login?: string; githubLogins?: string[] }> {
  // A link flow changes the signed-in account, so its poll carries the CSRF token (M50); a sign-in has none yet.
  const response = await fetch("/api/v1/auth/github/poll", { method: "POST", headers: { "Content-Type": "application/json", ...(csrfToken ? { "X-BoxPilot-CSRF": csrfToken } : {}) }, body: JSON.stringify({ flowId }) });
  const body = (await response.json().catch(() => ({}))) as { status: string; error?: string | null; session?: AuthStatus; linked?: boolean; login?: string; githubLogins?: string[] };
  if (!response.ok && !body.status) throw new Error(body.error ?? "GitHub sign-in failed");
  return body;
}
