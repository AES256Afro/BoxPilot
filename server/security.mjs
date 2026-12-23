import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { createRateLimit } from "./rate-limit.mjs";
import { isIP } from "node:net";
import { createLoginThrottle, defaultThrottle as throttle, defaultSprayThrottle as sprayThrottle } from "./login-throttle.mjs";
import { matchTotp } from "./totp.mjs";
import { normalizeAddress, tailnetClientAddress } from "./identity.mjs";
import { promisify } from "node:util";
import { approvalModeOf, approvalRequirement, elevationTtlMs } from "./ops/risk.mjs";

/** @type {(password: string, salt: string, keylen: number, options: import("node:crypto").ScryptOptions) => Promise<Buffer>} */
const scrypt = promisify(scryptCallback);
const usernamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,31}$/;
const passwordOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const cookieName = "boxpilot_session";
/**
 * Over HTTPS the session cookie carries the __Host- prefix, which pins it to this exact host: a
 * ts.net tailnet shares a registrable domain, so another node on it could otherwise set a Domain
 * cookie of the same name. The prefix requires Secure, so a LAN-only HTTP install keeps the plain
 * name, and both names are read so nobody is signed out by an upgrade.
 */
const hostCookieName = `__Host-${cookieName}`;

/** Where a console password reset leaves its time, by account, for the running service to see (forgetThrottleIfReset). */
const passwordResetSettingKey = "passwordResetFromConsole";

/** What the browser is told when its session was presented from an address it was not signed in from. */
/**
 * How long a BoxPilot password is: at least 12 characters, and no more than 256, the most scrypt is
 * asked to hash (M50). One rule for every door that sets one or checks one (M62); src/passwordRule.ts
 * says the same for the pages, and security.test.mjs holds the two equal.
 */
export const passwordRule = Object.freeze({ min: 12, max: 256 });

export const addressChangedMessage = "You were signed out because this sign-in came from a different network address. Sign in again.";

/**
 * One spelling per client address, so the address a session was signed in from and the one it is
 * presented from compare as the address they are: IPv4-mapped IPv6 is its IPv4 address, a zone is
 * dropped, IPv6 is written the one way URL writes it, and every loopback form is one loopback (a
 * browser on the server itself may reach it over 127.0.0.1 or ::1 from one request to the next).
 */
export function canonicalClientAddress(value) {
  if (typeof value !== "string") return null;
  let address = value.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
  if (!address || address.length > 64) return null;
  if (isIP(address) === 6) {
    try { address = new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { /* keep it as written */ }
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
    if (mapped) {
      const [high, low] = [Number.parseInt(mapped[1], 16), Number.parseInt(mapped[2], 16)];
      address = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
  }
  if (address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)) return "loopback";
  return address;
}

/** Whether two client addresses are the same one. An unknown address is never the same as anything. */
export function sameClientAddress(left, right) {
  const canonical = canonicalClientAddress(left);
  return canonical !== null && canonical === canonicalClientAddress(right);
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function parseCookies(header = "") {
  const parsed = {};
  const duplicated = new Set();
  for (const part of String(header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    let value;
    try { value = decodeURIComponent(part.slice(separator + 1).trim()); } catch { continue; }
    // Two cookies of one name mean somebody set a second at a broader scope. Taking the last one
    // silently picks whichever the browser happened to send first; neither is trustworthy.
    if (name in parsed) { duplicated.add(name); continue; }
    parsed[name] = value;
  }
  for (const name of duplicated) delete parsed[name];
  return parsed;
}

function validateCredentials(username, password) {
  const errors = [];
  if (typeof username !== "string" || !usernamePattern.test(username)) errors.push("Username must be 3 to 32 letters, numbers, dots, dashes, or underscores");
  const problem = newPasswordProblem(password, "Password");
  if (problem) errors.push(problem);
  return errors;
}

/** What is wrong with a password someone is about to be given, in words for them, or null. One rule for every door that sets one. */
export function newPasswordProblem(password, subject = "The new password") {
  return typeof password !== "string" || password.length < passwordRule.min || password.length > passwordRule.max ? `${subject} must be ${passwordRule.min} to ${passwordRule.max} characters` : null;
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("base64url");
  const derived = await scrypt(password, salt, 64, passwordOptions);
  return `scrypt$${passwordOptions.N}$${passwordOptions.r}$${passwordOptions.p}$${salt}$${Buffer.from(derived).toString("base64url")}`;
}

export async function verifyPassword(password, encoded) {
  if (typeof password !== "string" || typeof encoded !== "string") return false;
  const [algorithm, n, r, p, salt, expected] = encoded.split("$");
  if (algorithm !== "scrypt" || !salt || !expected) return false;
  const derived = await scrypt(password, salt, 64, {
    N: Number.parseInt(n, 10), r: Number.parseInt(r, 10), p: Number.parseInt(p, 10), maxmem: 64 * 1024 * 1024,
  });
  return safeEqual(Buffer.from(derived).toString("base64url"), expected);
}

/**
 * A forgotten password, set again from the server's own console (scripts/boxpilot-owner.mjs
 * reset-password, as root): the last way back in when there is no recovery code and no passkey.
 * Being root on the server is the proof; nothing over the network reaches this. Any account, the
 * owner's or a member's. Every session of the account ends, the browsers it trusted are forgotten,
 * the running service is told to forget the wrong guesses counted against it, and the audit log
 * says it was done from the console, by no account. An unknown name says nothing of the others.
 * @param {{ store: any, username: unknown, password: unknown, now?: () => Date, hash?: (password: string) => Promise<string> }} options
 * @returns {Promise<{ ok: true, username: string, role: string, sessionsEnded: number } | { ok: false, error: string }>}
 */
export async function resetPasswordFromConsole({ store, username, password, now = () => new Date(), hash = hashPassword }) {
  const account = typeof username === "string" && username.length <= 64 ? store.findOwnerByUsername(username) : null;
  if (!account) return { ok: false, error: "No such account." };
  const problem = newPasswordProblem(password);
  if (problem) return { ok: false, error: `${problem}.` };
  const set = store.setOwnerPassword(account.id, await hash(/** @type {string} */ (password)), { actorId: null, auditType: "auth.password.reset-from-console" });
  const at = now().toISOString();
  store.updateSetting(passwordResetSettingKey, {}, (resets) => ({ value: { ...(resets && typeof resets === "object" && !Array.isArray(resets) ? resets : {}), [account.id]: at }, result: null }));
  return { ok: true, username: account.username, role: account.role, sessionsEnded: set.sessionsEnded };
}

/**
 * The server's own console takes an authenticator app off an account (M61), for an owner who lost
 * the phone and has no recovery code left: root on the box is the proof, as for a password reset.
 * The password still has to be right to sign in.
 * @param {{ store: any, username: unknown }} options
 */
export function removeAuthenticatorFromConsole({ store, username }) {
  const account = typeof username === "string" && username.length <= 64 ? store.findOwnerByUsername(username) : null;
  if (!account) return { ok: false, error: "No such account." };
  return { ok: true, username: account.username, removed: store.removeAuthenticator(account.id, { actorId: null }) };
}

/**
 * How long a session lasts (sessionTtlMs) and how long it can be kept alive by use (sessionMaxAgeMs).
 * A session used after half its time is gone gets a fresh twelve hours, up to three days from the
 * sign-in; after that the password, passkey or identity is asked for again, however busy it was.
 */
export const sessionMaxAgeMs = 3 * 24 * 60 * 60 * 1000;

export function createAuthService(store, { sessionTtlMs = 12 * 60 * 60 * 1000, sessionMaxAgeMs: maxAgeMs = sessionMaxAgeMs, resolveClientAddress = null, notify = null, now = () => Date.now() } = {}) {
  /**
   * "From where" for the session list, the audit log and new-sign-in alerts: the tailnet peer if
   * there is one, otherwise the socket address, plus the user agent. X-Forwarded-For counts only
   * through the resolver, which trusts it from loopback when Tailscale Serve is the proxy in front.
   * Read from anyone, a forged "127.0.0.1" silenced the alert for a new address and put a false
   * address on the session and in the audit log.
   *
   * The same descriptor is what a session is bound to (sweep 1, S1-1): worked out once per request,
   * the same way when the session is issued and every time it is presented.
   */
  const descriptors = new WeakMap();
  function clientDescriptor(request) {
    if (!descriptors.has(request)) descriptors.set(request, describeClient(request));
    return descriptors.get(request);
  }
  async function describeClient(request) {
    const peer = resolveClientAddress ? await Promise.resolve().then(() => resolveClientAddress(request)).catch(() => null) : tailnetClientAddress(request);
    const raw = peer || request.socket?.remoteAddress || request.ip || null;
    return {
      address: raw ? (normalizeAddress(raw) ?? String(raw).slice(0, 64)) : null,
      userAgent: (request.get?.("user-agent") ?? "").slice(0, 300) || null,
    };
  }

  /**
   * Notify the owner the first time their account signs in from an address (M19.4). The very first
   * address on an account is baselined silently — there is no "new" to warn about when there is no
   * history — and loopback is ignored, since a local sign-in is not the thing worth an alert. The
   * push uses the same target as failed-job alerts, so it reaches wherever the owner already listens.
   */
  function noteSignIn(owner, descriptor, method) {
    const address = descriptor?.address;
    if (!notify || !owner || !address || address === "127.0.0.1" || address === "::1") return;
    let verdict = "known";
    try {
      verdict = store.updateSetting?.("signinAddresses", {}, (known) => {
        const map = known && typeof known === "object" && !Array.isArray(known) ? known : {};
        const list = Array.isArray(map[owner.id]) ? map[owner.id] : [];
        if (list.includes(address)) return { value: map, result: "known" };
        const first = list.length === 0;
        return { value: { ...map, [owner.id]: [...list, address].slice(-50) }, result: first ? "first" : "new" };
      }, owner.id) ?? "known";
    } catch { return; }
    if (verdict === "known") return;
    store.recordAudit("session.sign-in-address", { actorId: owner.id, subjectId: owner.id, details: { address, method, first: verdict === "first" } });
    if (verdict === "first") return; // baseline the first address without an alert
    // The key lets a push that reached no one be kept once per account and address (M27.2).
    void Promise.resolve(notify({
      key: `signin.new:${owner.id}:${address}`,
      title: `New sign-in from ${address}`,
      // The time is in the words: a push kept until a target answers can arrive hours later. A passkey
      // or recovery codes made from that session survive a new password and the session ending, so
      // the advice names them too (sweep 3).
      message: `${owner.username} signed in from ${address} via ${method} at ${new Date(now()).toLocaleString()}. If this wasn't you, change your password, then in Settings, Account & sign-in, review Where you're signed in and Passkeys, and make new recovery codes: a passkey or recovery code made from a stolen session still works after the password changes.`,
      priority: "high",
    })).catch(() => {});
  }

  /**
   * Sessions ended because they were presented from another address, kept a while (by the token's
   * digest, never the token) so the browser that still holds the cookie is told why it was signed
   * out rather than that someone signed it out elsewhere. In memory: after a restart it is only
   * told that the session ended.
   */
  const endedForAddress = new Map();
  const endedLimit = 500;
  const tokenDigest = (token) => createHash("sha256").update(token).digest("hex");
  function rememberEndedForAddress(token) {
    const key = tokenDigest(token);
    endedForAddress.delete(key);
    endedForAddress.set(key, now() + sessionTtlMs);
    while (endedForAddress.size > endedLimit) endedForAddress.delete(endedForAddress.keys().next().value);
  }
  function endedForAddressBefore(token) {
    const key = tokenDigest(token);
    const until = endedForAddress.get(key);
    if (until !== undefined && until <= now()) endedForAddress.delete(key);
    return until !== undefined && until > now();
  }

  /**
   * The session a request presents, or null.
   *
   * The cookie is pinned to this host but not to a port: the browser also sends it to every app the
   * owner opens on another port of this server (src/appLinks.ts links them by this very host), and
   * an app that keeps what it is sent could replay it here. So a session answers only to the client
   * address it was signed in from, worked out by the same descriptor at both ends (the tailnet peer
   * Tailscale Serve vouches for, otherwise the socket). Presented from anywhere else it is ended, not
   * merely refused, and `request.boxpilotSignedOut` says why. A phone that changes networks signs in
   * again; ADR-001's addendum (sweep 1) records that trade.
   */
  async function requestSession(request) {
    const cookies = parseCookies(request.get("cookie"));
    // The host-pinned name wins; the plain one keeps sessions issued before this alive.
    // Over HTTPS only the host-pinned name counts (M50): a plain-name cookie there was set over HTTP,
    // and reading it let one planted on the plain port ride into the secure one.
    const token = cookies[hostCookieName] ?? (cookieSecure(request) ? undefined : cookies[cookieName]);
    const session = store.getSession(token);
    if (!session) {
      if (typeof token === "string" && token.length >= 20 && endedForAddressBefore(token)) request.boxpilotSignedOut = "address-changed";
      return null;
    }
    const { address } = await clientDescriptor(request);
    if (!sameClientAddress(session.address, address)) {
      store.deleteSession(token);
      rememberEndedForAddress(token);
      store.recordAudit("session.address-changed", { actorId: session.owner.id, subjectId: session.owner.id, details: { from: session.address ?? null, to: address } });
      request.boxpilotSignedOut = "address-changed";
      return null;
    }
    return { ...session, token };
  }

  /** A 401 for a request with no session, saying why when BoxPilot knows. */
  function refuseUnauthenticated(request, response) {
    if (request.boxpilotSignedOut === "address-changed") {
      response.status(401).json({ error: addressChangedMessage, code: "authentication_required", reason: "address-changed" });
      return;
    }
    response.status(401).json({ error: "Authentication required", code: "authentication_required" });
  }

  /**
   * Whether this response's cookies may only travel over HTTPS. A request that arrived over TLS (the
   * LAN listener, M18.2) is HTTPS whatever BOXPILOT_COOKIE_SECURE says: LAN mode sets it to false for
   * its plain listener, and that used to strip Secure from sign-ins over :8443 too. Forwarded HTTPS
   * (Tailscale Serve) counts unless the mode says the listener is plain.
   */
  function cookieSecure(request) {
    const mode = process.env.BOXPILOT_COOKIE_SECURE;
    const forwardedHttps = request.get?.("x-forwarded-proto")?.split(",")[0].trim() === "https";
    return Boolean(request.secure) || mode === "true" || (mode !== "false" && forwardedHttps);
  }

  function cookieHeader(request, token, maxAgeSeconds) {
    const secure = cookieSecure(request);
    return `${secure ? hostCookieName : cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
  }

  /** When a session stops being renewed: maxAgeMs from its sign-in, as an ISO time; null when the sign-in time is unknown. */
  function capOf(session) {
    const started = Date.parse(session?.createdAt ?? "");
    return Number.isFinite(started) ? new Date(started + maxAgeMs).toISOString() : null;
  }

  /** Add a cookie without dropping one an earlier step already set (device cookie + session). */
  function appendCookie(request, response, value) {
    const earlier = response.getHeader("Set-Cookie");
    response.setHeader("Set-Cookie", [...(Array.isArray(earlier) ? earlier : earlier ? [String(earlier)] : []), value]);
  }

  /**
   * Keep a session in use alive: once half its time is gone, a request moves its end to a fresh
   * sessionTtlMs from now, never past maxAgeMs from the sign-in, and sends the cookie again to match.
   * At most once per half-lifetime, so ordinary use does not rewrite the row or the cookie.
   */
  function renewIfDue(request, response, session) {
    const at = now();
    const ends = Date.parse(session.expiresAt);
    const started = Date.parse(session.createdAt ?? "");
    if (!Number.isFinite(ends) || !Number.isFinite(started) || ends - at > sessionTtlMs / 2) return session;
    const until = Math.min(at + sessionTtlMs, started + maxAgeMs);
    if (until <= ends) return session;
    const renewed = store.renewSession?.(session.tokenHash, new Date(until));
    if (!renewed || Date.parse(renewed) <= ends) return session;
    appendCookie(request, response, cookieHeader(request, session.token, Math.max(1, Math.floor((Date.parse(renewed) - at) / 1000))));
    // The page keeps its own copy of when the session ends (the sign-out timer, the ten-minute
    // notice, what it says after a sign-out); this is how it hears the end moved. The cap beside it
    // is the latest that end can ever move to (maxAgeMs from the sign-in), so the page can tell
    // "ends because it was not used" from "you signed in three days ago" (M89). Both are ISO times.
    response.setHeader("X-BoxPilot-Session-Expires", renewed);
    response.setHeader("X-BoxPilot-Session-Cap", capOf(session));
    return { ...session, expiresAt: renewed };
  }

  async function requireSession(request, response, next) {
    const session = await requestSession(request);
    if (!session) {
      refuseUnauthenticated(request, response);
      return;
    }
    request.boxpilotSession = renewIfDue(request, response, session);
    next();
  }

  /** Any signed-in account changes its own password with the current one; other sessions end. */
  async function changePassword(request, response) {
    const session = request.boxpilotSession ?? await requestSession(request);
    const owner = session ? store.findOwnerById(session.owner.id) : null;
    const { currentPassword, newPassword } = request.body ?? {};
    const verdict = await checkPassword(request, owner, currentPassword);
    if (verdict.blocked) return rejectThrottled(response, verdict);
    if (!verdict.ok) {
      response.status(401).json({ error: "Current password is wrong", code: "invalid_credentials" });
      return;
    }
    if (newPasswordProblem(newPassword)) {
      response.status(400).json({ error: newPasswordProblem(newPassword), code: "invalid_password" });
      return;
    }
    if (newPassword === currentPassword) {
      response.status(400).json({ error: "Choose a different password", code: "invalid_password" });
      return;
    }
    store.setOwnerPassword(owner.id, await hashPassword(newPassword), { keepSessionTokenHash: session.tokenHash });
    response.json({ changed: true });
  }

  /**
   * A new password for a session that began with a recovery code, proved by a second code of the
   * same account (M61). The new password is checked before the code is spent, so a password that is
   * too short does not cost one. What was counted against the account's password is forgotten, as
   * after a reset from the console.
   * @param {any} request
   * @param {{ recoveryCode: unknown, newPassword: unknown }} body
   * @param {(ownerId: string, code: unknown) => boolean} spendRecoveryCode
   * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string, code: string }>}
   */
  async function recoverPassword(request, { recoveryCode, newPassword }, spendRecoveryCode) {
    const session = request.boxpilotSession;
    const owner = session ? store.findOwnerById(session.owner.id) : null;
    if (!owner || owner.role === "disabled") return { ok: false, status: 401, error: "Sign in to do that", code: "unauthenticated" };
    if (session.method !== "recovery-code") return { ok: false, status: 403, error: "A password can be set without the old one only after signing in with a recovery code; otherwise use Change password", code: "recovery_session_required" };
    const problem = newPasswordProblem(newPassword);
    if (problem) return { ok: false, status: 400, error: problem, code: "invalid_password" };
    if (!spendRecoveryCode(owner.id, recoveryCode)) return { ok: false, status: 401, error: "That recovery code is not valid. Use a different one from the code you signed in with", code: "recovery_rejected" };
    store.setOwnerPassword(owner.id, await hashPassword(/** @type {string} */ (newPassword)), { keepSessionTokenHash: session.tokenHash, auditType: "auth.password.reset-with-recovery-code" });
    throttle.forget(`user:${owner.id}`);
    sprayThrottle.forget(`user:${owner.id}`);
    return { ok: true };
  }

  /** Route guard for a role set; the session must already be attached by requireSession. */
  function requireRole(...roles) {
    return (request, response, next) => {
      // No session, no role. This used to default to "owner", so a route mounted ahead of
      // requireSession would have granted anonymous callers everything.
      if (!request.boxpilotSession?.owner) {
        response.status(401).json({ error: "Sign in to do that", code: "unauthenticated" });
        return;
      }
      const role = request.boxpilotSession.owner.role ?? "disabled";
      if (!roles.includes(role)) {
        response.status(403).json({ error: `This needs the ${roles.join(" or ")} role`, code: "forbidden" });
        return;
      }
      next();
    };
  }

  async function requireCsrf(request, response, next) {
    const session = request.boxpilotSession ?? await requestSession(request);
    if (!session && request.boxpilotSignedOut) {
      refuseUnauthenticated(request, response);
      return;
    }
    if (!session || !safeEqual(request.get("x-boxpilot-csrf") ?? "", session.csrfToken)) {
      response.status(403).json({ error: "Valid CSRF token required", code: "csrf_required" });
      return;
    }
    request.boxpilotSession = session;
    next();
  }

  // The set-up call had no limit at all (M50): twenty a minute per address is many more than a set-up needs.
  const bootstrapLimit = createRateLimit({ count: 20, perMs: 60_000 });
  async function bootstrap(request, response) {
    if (store.ownerCount() > 0) {
      response.status(409).json({ error: "Owner bootstrap is already complete", code: "already_bootstrapped" });
      return;
    }
    if (!bootstrapLimit.take(`bootstrap:${request.ip ?? "unknown"}`)) {
      response.setHeader("Retry-After", "60");
      response.status(429).json({ error: "Too many set-up attempts; wait a minute", code: "too_many_attempts" });
      return;
    }
    const { username, password } = request.body ?? {};
    // The installer prints the code indented, and a copied line brings its spaces along.
    const bootstrapToken = typeof request.body?.bootstrapToken === "string" ? request.body.bootstrapToken.trim() : null;
    const errors = validateCredentials(username, password);
    if (typeof bootstrapToken !== "string" || bootstrapToken.length < 20) errors.push("Enter the one-time setup code the server printed");
    if (errors.length) {
      response.status(400).json({ error: errors.join(". "), code: "invalid_bootstrap" });
      return;
    }
    // Check the token before hashing. scrypt costs ~16 MiB and ~100 ms on the shared thread pool,
    // and this route has no session to throttle against, so hashing first let anyone who could
    // reach the port stall the setup screen with junk tokens.
    if (!store.bootstrapTokenUsable(bootstrapToken)) {
      response.status(401).json({ error: "That setup code is not valid or has run out", code: "bootstrap_rejected" });
      return;
    }
    try {
      const passwordHash = await hashPassword(password);
      const owner = store.consumeBootstrapToken(bootstrapToken, { username, passwordHash });
      const descriptor = await clientDescriptor(request);
      const session = store.createSession(owner.id, { ttlMs: sessionTtlMs, ...descriptor, method: "password" });
      noteSignIn(owner, descriptor, "password"); // baselines the first address silently
      appendCookie(request, response, cookieHeader(request, session.token, Math.floor(sessionTtlMs / 1000)));
      response.status(201).json({ authenticated: true, owner: { id: owner.id, username: owner.username, role: owner.role ?? "owner" }, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
    } catch (error) {
      response.status(401).json({ error: error.message, code: "bootstrap_rejected" });
    }
  }

  /**
   * A hash of a random value, used to spend the same work on an account that does not exist as on
   * one that does. Computed once, lazily, with the production scrypt parameters.
   */
  let decoy = null;
  function decoyHash() {
    decoy ??= hashPassword(randomBytes(24).toString("base64url"));
    return decoy;
  }

  /**
   * Who is asking: the tailnet peer when BoxPilot is served over Tailscale, otherwise the socket
   * address. Behind Serve every socket is 127.0.0.1, so without the peer the throttle would treat
   * every tailnet user as one caller — which is exactly the lock-out this key exists to avoid.
   */
  async function clientKeyFor(request) {
    // Called the same way as in clientDescriptor: a resolver that answers without a promise, or
    // throws, must not turn a rate-limit key into a 500 (M53.1).
    const peer = resolveClientAddress ? await Promise.resolve().then(() => resolveClientAddress(request)).catch(() => null) : tailnetClientAddress(request);
    return `ip:${peer ?? request.socket?.remoteAddress ?? request.ip ?? "unknown"}`;
  }

  /**
   * Verify a password with throttling: five consecutive failures pause further attempts, doubling
   * each time up to fifteen minutes. Failures are audited.
   *
   * The key is the *pair* of account and caller. Keying on the account alone made the throttle a
   * lock-out weapon — anyone who could reach the port could hold the owner's account blocked
   * indefinitely with one wrong guess every fifteen minutes, and password approval for jobs went
   * with it. Keying on the address alone is no good either: behind `tailscale serve` every request
   * arrives from 127.0.0.1, so every caller would share one counter. A separate, far higher
   * per-account ceiling still slows an attack spread across many callers.
   */
  async function checkPassword(request, owner, password) {
    const caller = await clientKeyFor(request);
    forgetThrottleIfReset(owner);
    // One key per caller either way. The bare caller key alongside it only doubled the entries an
    // attacker needs to create, and the two were perfectly correlated.
    const keys = [`user:${owner ? owner.id : "unknown"}|${caller}`];
    const gate = throttle.check(keys);
    if (gate.blocked) return { ok: false, blocked: true, retryAfterMs: gate.retryAfterMs };
    const account = owner ? [`user:${owner.id}`] : [];
    const spread = owner ? sprayThrottle.check(account) : { blocked: false, retryAfterMs: 0 };
    if (spread.blocked) return { ok: false, blocked: true, retryAfterMs: spread.retryAfterMs };
    // Verify against a decoy hash when there is no account, so a username that does not exist —
    // or one that has been disabled — takes the same ~20 ms as one that does. Short-circuiting
    // here made the two distinguishable by timing alone, and made a flood of attempts against
    // made-up usernames free for an attacker.
    // At most 256 characters (M50), the cap a password change already holds: scrypt over a megabyte
    // of input is work an anonymous caller should not be able to order.
    // Counted as wrong before the hash is worked out and cleared when it was right: counted after,
    // a hundred guesses sent at once all passed the check above before the first was counted.
    throttle.record(keys, false);
    if (owner) sprayThrottle.record(account, false);
    const ok = typeof password === "string" && password.length <= passwordRule.max
      ? await verifyPassword(password, owner ? owner.passwordHash : await decoyHash())
      : false;
    if (ok) { throttle.record(keys, true); sprayThrottle.record(account, true); }
    if (!ok) store.recordAudit("auth.failed", { actorId: owner?.id ?? null, subjectId: owner?.id ?? null, details: { client: caller.slice(3) } });
    return { ok, blocked: false, retryAfterMs: 0 };
  }

  /**
   * A password reset from the server's own console (scripts/boxpilot-owner.mjs) runs in another
   * process, and the counters are in this one's memory: it leaves the time of the reset in a
   * setting, and the first password check after it forgets what was counted against that account,
   * so the person who just reset it is not kept waiting behind their own wrong guesses.
   */
  const resetSeen = new Map();
  function forgetThrottleIfReset(owner) {
    if (!owner) return;
    let at = null;
    try { at = store.getSetting?.(passwordResetSettingKey, null)?.[owner.id] ?? null; } catch { return; }
    if (typeof at !== "string" || resetSeen.get(owner.id) === at) return;
    resetSeen.set(owner.id, at);
    throttle.forget(`user:${owner.id}`);
    sprayThrottle.forget(`user:${owner.id}`);
  }

  /**
   * The owner's word on a change that asks for the password again: the password, or the short
   * elevated window a high-risk approval (or Unlock) opened on this very session. The window is
   * read off the session the request presented, by the rule approvals use (approvalRequirement), so
   * it ends when theirs does, is nobody else's, and counts for nothing in always-password mode. A
   * password that was sent is checked and decides, wrong ones counted by the throttle as anywhere
   * else; one that was not sent is not a guess, and is not counted as one. A viewer has no window.
   */
  async function checkPasswordOrElevation(request, owner, password) {
    if (typeof password === "string" && password.length > 0) return checkPassword(request, owner, password);
    const session = request.boxpilotSession;
    const role = owner?.role ?? "disabled";
    if (!owner || !session || session.owner?.id !== owner.id || (role !== "owner" && role !== "operator")) return { ok: false, blocked: false, retryAfterMs: 0 };
    const mode = approvalModeOf(store);
    const needed = approvalRequirement({ atLeast: "high", mode, elevatedUntil: session.elevatedUntil ?? null, now: () => new Date(now()) });
    return { ok: needed.elevated && !needed.passwordRequired, blocked: false, retryAfterMs: 0 };
  }

  function rejectThrottled(response, verdict, what = "passwords") {
    response.setHeader("Retry-After", String(Math.ceil(verdict.retryAfterMs / 1000)));
    response.status(429).json({ error: `Too many wrong ${what}; try again in ${Math.ceil(verdict.retryAfterMs / 1000)} s`, code: "too_many_attempts" });
  }

  /*
   * Wrong authenticator codes are counted apart from wrong passwords (M61): the right password that
   * comes with each one clears the password's count, so on that count alone a person who had the
   * password could guess codes for ever. The same two keys as passwords: the account from one
   * caller, and the account from everywhere, far higher and never a lock-out.
   */
  const codeThrottle = createLoginThrottle();
  const codeSprayThrottle = createLoginThrottle({ maxFailures: 50, baseDelayMs: 60_000, maxDelayMs: 60_000, decayOnExpiry: true });

  /**
   * The second step of a password sign-in for an account with an authenticator app. A code that was
   * not sent is the first step and counts for nothing; one that was sent and is wrong, or was used
   * already, is counted, audited, and told to the owner once an hour: whoever sent it had the
   * password.
   * @returns {Promise<{ ok: boolean, blocked: boolean, retryAfterMs: number, asked?: boolean }>}
   */
  async function checkAuthenticatorCode(request, owner, factor, code) {
    if (code === undefined || code === null || code === "") return { ok: false, blocked: false, retryAfterMs: 0, asked: true };
    const caller = await clientKeyFor(request);
    const keys = [`code:${owner.id}|${caller}`];
    const account = [`code:${owner.id}`];
    for (const { gate, gateKeys } of [{ gate: codeThrottle, gateKeys: keys }, { gate: codeSprayThrottle, gateKeys: account }]) {
      const verdict = gate.check(gateKeys);
      if (verdict.blocked) return { ok: false, blocked: true, retryAfterMs: verdict.retryAfterMs };
    }
    const step = matchTotp(factor.secret, code, { atMs: now(), lastStep: factor.lastStep });
    const ok = step !== null && store.takeAuthenticatorStep(owner.id, step);
    codeThrottle.record(keys, ok);
    codeSprayThrottle.record(account, ok);
    if (!ok) {
      store.recordAudit("auth.failed", { actorId: owner.id, subjectId: owner.id, details: { client: caller.slice(3), factor: "authenticator" } });
      void Promise.resolve(notify?.({
        key: `signin.code:${owner.id}:${Math.floor(now() / 3_600_000)}`,
        title: "Right password, wrong authenticator code",
        message: `Someone signing in as ${owner.username} at ${new Date(now()).toLocaleString()} had the password but not a good authenticator code. If this wasn't you, change your password in Settings, Account & sign-in.`,
        priority: "high",
      })).catch(() => {});
    }
    return { ok, blocked: false, retryAfterMs: 0 };
  }

  async function login(request, response) {
    const { username, password, authenticatorCode } = request.body ?? {};
    const owner = typeof username === "string" ? store.findOwnerByUsername(username) : null;
    const verdict = await checkPassword(request, owner && owner.role !== "disabled" ? owner : null, password);
    if (verdict.blocked) return rejectThrottled(response, verdict);
    if (!verdict.ok) {
      response.status(401).json({ error: "Invalid username or password", code: "invalid_credentials" });
      return;
    }
    // Only once the password is right, as every two-step sign-in does: asking for the code first
    // would say which user names have an authenticator app without knowing their passwords.
    const factor = store.getAuthenticator?.(owner.id) ?? null;
    if (factor?.confirmedAt) {
      const second = await checkAuthenticatorCode(request, owner, factor, authenticatorCode);
      if (second.blocked) return rejectThrottled(response, second, "authenticator codes");
      if (!second.ok) {
        // Someone had the password and went no further than the code: the only trace of it.
        if (second.asked) store.recordAudit("auth.code-asked", { actorId: owner.id, subjectId: owner.id, details: { client: (await clientKeyFor(request)).slice(3) } });
        response.status(401).json(second.asked
          ? { error: "Enter the six-digit code from your authenticator app", code: "authenticator_required" }
          : { error: "That code is not right. Codes change every 30 seconds; enter the one showing now", code: "authenticator_rejected" });
        return;
      }
    }
    const descriptor = await clientDescriptor(request);
    const method = factor?.confirmedAt ? "password+authenticator" : "password";
    const session = store.createSession(owner.id, { ttlMs: sessionTtlMs, ...descriptor, method });
    store.recordAudit("session.created", { actorId: owner.id, subjectId: owner.id, ...(factor?.confirmedAt ? { details: { method } } : {}) });
    noteSignIn(owner, descriptor, method);
    appendCookie(request, response, cookieHeader(request, session.token, Math.floor(sessionTtlMs / 1000)));
    response.json({ authenticated: true, owner: { id: owner.id, username: owner.username, role: owner.role ?? "owner" }, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
  }

  /** Issue a session for an owner authenticated by an external identity (Tailscale, GitHub). Async: the address is resolved first. */
  async function issueSession(request, response, owner, { method = "identity", detail = null } = {}) {
    if (owner?.role === "disabled") throw new Error("This account is disabled");
    const descriptor = await clientDescriptor(request);
    const session = store.createSession(owner.id, { ttlMs: sessionTtlMs, ...descriptor, method });
    store.recordAudit("session.created", { actorId: owner.id, subjectId: owner.id, details: { method, ...(detail ? { detail } : {}) } });
    noteSignIn(owner, descriptor, method);
    appendCookie(request, response, cookieHeader(request, session.token, Math.floor(sessionTtlMs / 1000)));
    return { authenticated: true, owner: { id: owner.id, username: owner.username, role: owner.role ?? "owner" }, csrfToken: session.csrfToken, expiresAt: session.expiresAt, elevatedUntil: null, method };
  }

  const deviceCookieName = "boxpilot_device";
  const deviceTtlSeconds = 365 * 24 * 3600;
  const deviceDigest = (token) => createHash("sha256").update(token).digest("hex");

  /**
   * A browser that confirmed the password once for this account (see rememberDevice), from where it
   * is now. The device cookie goes wherever the browser's other cookies for this host go, apps on
   * other ports included (S1-1), so it is honoured only from the address the password was confirmed
   * from; anywhere else it is just a cookie and the password is asked for again. Devices remembered
   * before the address was kept answer to none, and ask for it once.
   */
  async function trustedDevice(request, owner) {
    const token = parseCookies(request.headers?.cookie ?? "")[deviceCookieName];
    if (typeof token !== "string" || token.length < 20 || !owner) return false;
    const devices = store.getSetting("trustedDevices", []);
    const hash = deviceDigest(token);
    const entry = Array.isArray(devices) ? devices.find((device) => device && device.hash === hash && device.ownerId === owner.id) : null;
    if (!entry) return false;
    const { address } = await clientDescriptor(request);
    return sameClientAddress(entry.address, address);
  }

  /** Mark this browser, at this address, as trusted for identity sign-in: a long-lived cookie whose hash is kept in settings (newest 50). */
  async function rememberDevice(request, response, owner) {
    const { address } = await clientDescriptor(request);
    const token = randomBytes(32).toString("base64url");
    const devices = (store.getSetting("trustedDevices", []) ?? []).filter((entry) => entry && typeof entry.hash === "string").slice(-49);
    devices.push({ hash: deviceDigest(token), ownerId: owner.id, address, createdAt: new Date(now()).toISOString() });
    store.setSetting("trustedDevices", devices, { updatedBy: owner.id });
    store.recordAudit("session.device-trusted", { actorId: owner.id, subjectId: owner.id });
    const secure = cookieSecure(request);
    appendCookie(request, response, `${deviceCookieName}=${token}; Path=/api/v1/auth; HttpOnly; SameSite=Strict; Max-Age=${deviceTtlSeconds}${secure ? "; Secure" : ""}`);
  }

  async function status(request, response) {
    const session = await requestSession(request);
    response.json({
      bootstrapRequired: store.ownerCount() === 0,
      authenticated: Boolean(session),
      owner: session?.owner ?? null,
      csrfToken: session?.csrfToken ?? null,
      expiresAt: session?.expiresAt ?? null,
      // The latest the session can be renewed to, however busy it is (the X-BoxPilot-Session-Cap header's value).
      sessionCap: session ? capOf(session) : null,
      elevatedUntil: session?.elevatedUntil ?? null,
      // Why this browser's session is gone, when it went because it came back from another address.
      ...(!session && request.boxpilotSignedOut ? { signedOut: request.boxpilotSignedOut } : {}),
    });
  }

  /** Re-enter the owner password to unlock a short elevated window for high-risk approvals. */
  async function elevate(request, response) {
    const session = request.boxpilotSession;
    const owner = store.findOwnerById(session.owner.id);
    const password = request.body?.password;
    if (owner?.role === "viewer") {
      response.status(403).json({ error: "Viewers can look but not unlock high-risk actions or secrets", code: "forbidden" });
      return;
    }
    const verdict = await checkPassword(request, owner, password);
    if (verdict.blocked) return rejectThrottled(response, verdict);
    if (!verdict.ok) {
      response.status(401).json({ error: "Invalid password", code: "invalid_credentials" });
      return;
    }
    const elevatedUntil = store.elevateSession(session.tokenHash, new Date(now() + elevationTtlMs));
    store.recordAudit("session.elevated", { actorId: owner.id, subjectId: owner.id });
    response.json({ elevatedUntil });
  }

  function dropElevation(request, response) {
    store.clearSessionElevation(request.boxpilotSession.tokenHash);
    response.status(204).end();
  }

  function logout(request, response) {
    const session = request.boxpilotSession;
    store.deleteSession(session.token);
    store.recordAudit("session.deleted", { actorId: session.owner.id, subjectId: session.owner.id });
    // Clear both names: whichever one this browser holds, signing out must end it.
    response.setHeader("Set-Cookie", [cookieHeader(request, "", 0), `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`]);
    response.status(204).end();
  }

  // ---- Session list (M19.4): what is signed in, from where, and cut any of it off ------------
  function listSessions(request, response) {
    const session = request.boxpilotSession;
    response.json({ currentId: session.id, sessions: store.listSessions(session.owner.id) });
  }

  function revokeSession(request, response) {
    const session = request.boxpilotSession;
    const id = request.params.id;
    if (!store.revokeSession(session.owner.id, id)) {
      response.status(404).json({ error: "That session was not found", code: "session_not_found" });
      return;
    }
    const wasCurrent = id === session.id;
    store.recordAudit("session.revoked", { actorId: session.owner.id, subjectId: session.owner.id, details: { self: wasCurrent } });
    // Ending your own session is a sign-out, so clear the cookie in that one case.
    if (wasCurrent) response.setHeader("Set-Cookie", [cookieHeader(request, "", 0), `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`]);
    response.json({ revoked: true, wasCurrent });
  }

  function revokeOtherSessions(request, response) {
    const session = request.boxpilotSession;
    const count = store.revokeOtherSessions(session.owner.id, session.id);
    store.recordAudit("session.revoked-others", { actorId: session.owner.id, subjectId: session.owner.id, details: { count } });
    response.json({ revoked: count });
  }

  return { bootstrap, login, status, logout, elevate, dropElevation, changePassword, recoverPassword, issueSession, requestSession, requireSession, requireCsrf, requireRole, trustedDevice, rememberDevice, checkPassword, checkPasswordOrElevation, rejectThrottled, listSessions, revokeSession, revokeOtherSessions };
}

export const securityInternals = { cookieName, parseCookies, safeEqual, validateCredentials };
