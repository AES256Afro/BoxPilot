/**
 * Passkey (WebAuthn) routes: sign-in, recovery-code sign-in, and management (M19.1). Mounted at
 * /api/v1. The sign-in routes are open (they are for people who are not signed in yet); the rest
 * state their own session requirement, since this router is mounted before the global role policy.
 *
 * Removing a passkey and minting recovery codes each re-check the account password, because both
 * weaken or bypass the passkey factor and a session cookie alone should not be enough to do that.
 * Registering and renaming do not: the WebAuthn gesture (a biometric or PIN) is itself the consent,
 * and a passkey you did not intend costs nothing.
 *
 * An authenticator app (M61) is added and removed with the password too: one added from a stolen
 * session would otherwise lock the owner out of their own password sign-in.
 *
 * Every ceremony names an origin, and only one BoxPilot is served at is accepted (sweep 1, S1-4):
 * the one this request reached this listener at, the ones Tailscale Serve publishes it at, and any
 * listed in BOXPILOT_PUBLIC_ORIGINS. A passkey's RP ID is the host name without the port, so the
 * page an app serves on another port of the same name could otherwise phish an assertion.
 */
import { Router } from "express";
import { createLoginThrottle } from "./../login-throttle.mjs";
import { canonicalOrigin } from "../passkeys.mjs";
import { matchTotp, newTotpSecret, totpUri } from "../totp.mjs";

/**
 * BOXPILOT_PUBLIC_ORIGINS: comma-separated addresses BoxPilot is reached at that a request cannot
 * show by itself, such as a reverse proxy in front or a container's published port.
 */
export function configuredPublicOrigins(env = process.env) {
  return String(env.BOXPILOT_PUBLIC_ORIGINS ?? "").split(",").map((entry) => canonicalOrigin(entry.trim())).filter(Boolean);
}

/**
 * The origin a request reached BoxPilot at, from its Host, when that Host names the port this
 * listener answers on: https on the TLS listener, http on the plain one. A Host naming any other
 * port is not this listener (a relayed request can put anything there), so it gives nothing.
 */
export function listenerOrigin(request) {
  const host = request.get?.("host");
  const socket = request.socket;
  if (typeof host !== "string" || !host || !Number.isInteger(socket?.localPort)) return null;
  const scheme = socket.encrypted ? "https" : "http";
  let url;
  try { url = new URL(`${scheme}://${host}`); } catch { return null; }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  const port = url.port ? Number(url.port) : scheme === "https" ? 443 : 80;
  return port === socket.localPort ? url.origin : null;
}

/** How long a new authenticator key waits for its first code before it has to be added again. */
const authenticatorWaitMs = 15 * 60_000;

/**
 * @param {{ store: any, auth: any, passkeys: any, identity?: any, publicOrigins?: string[], now?: () => number }} dependencies
 */
export function createPasskeyRouter({ store, auth, passkeys, identity = null, publicOrigins = configuredPublicOrigins(), now = () => Date.now() }) {
  const router = Router();

  /** The origins BoxPilot is served at, as far as this request can tell. */
  async function ownOrigins(request) {
    const origins = new Set(publicOrigins.map(canonicalOrigin).filter(Boolean));
    const listener = listenerOrigin(request);
    if (listener) origins.add(listener);
    const served = typeof identity?.servedOrigins === "function" ? await identity.servedOrigins().catch(() => []) : [];
    for (const origin of served) origins.add(origin);
    return [...origins];
  }
  const manage = [auth.requireSession, auth.requireCsrf];
  // A gentle throttle on recovery-code guesses. The codes are ~99 bits, so this is hygiene against
  // request spam more than a real brute-force defence, and it never hard-locks the honest owner for long.
  const recoveryThrottle = createLoginThrottle({ maxFailures: 10, baseDelayMs: 2_000, maxDelayMs: 60_000 });

  async function callerKey(request) {
    const address = identity ? await identity.clientAddress(request).catch(() => null) : null;
    return `recovery:${address ?? request.socket?.remoteAddress ?? request.ip ?? "unknown"}`;
  }
  // Sign-in ceremonies are throttled per caller too (M50): options and verify had no limit, and a
  // flood of options requests could push a real sign-in's challenge out of the bounded map. Every
  // options request counts as an attempt; a verified sign-in clears the count.
  const ceremonyThrottle = createLoginThrottle({ maxFailures: 30, baseDelayMs: 2_000, maxDelayMs: 60_000 });
  const ceremonyKey = async (request) => `passkey:${(await callerKey(request)).slice("recovery:".length)}`;

  async function ownerWithPassword(request, response, need = "Your password is needed to change passkeys") {
    const session = request.boxpilotSession;
    const owner = session ? store.findOwnerById(session.owner.id) : null;
    const verdict = await auth.checkPassword(request, owner, request.body?.password);
    if (verdict.blocked) { auth.rejectThrottled(response, verdict); return null; }
    if (!verdict.ok) { response.status(401).json({ error: need, code: "reauthentication_required" }); return null; }
    return owner;
  }

  function rejectRecoveryThrottled(response, gate) {
    response.setHeader("Retry-After", String(Math.ceil(gate.retryAfterMs / 1000)));
    return response.status(429).json({ error: `Too many attempts; try again in ${Math.ceil(gate.retryAfterMs / 1000)} s`, code: "too_many_attempts" });
  }

  // ---- Sign in with a passkey (open) ---------------------------------------------------------
  router.post("/auth/passkey/options", async (request, response) => {
    const key = await ceremonyKey(request);
    const gate = ceremonyThrottle.check([key]);
    if (gate.blocked) return auth.rejectThrottled(response, gate);
    ceremonyThrottle.record([key], false);
    try {
      response.json(passkeys.authenticateOptions({ origin: request.body?.origin, allowedOrigins: await ownOrigins(request), caller: key }));
    } catch (error) {
      response.status(400).json({ error: error.message, code: "passkey_unavailable" });
    }
  });

  router.post("/auth/passkey/verify", async (request, response) => {
    const key = await ceremonyKey(request);
    const gate = ceremonyThrottle.check([key]);
    if (gate.blocked) return auth.rejectThrottled(response, gate);
    let result;
    try {
      result = passkeys.authenticateVerify({ origin: request.body?.origin, allowedOrigins: await ownOrigins(request), response: request.body?.response });
      ceremonyThrottle.record([key], true);
    } catch (error) {
      ceremonyThrottle.record([key], false);
      return response.status(401).json({ error: error.message, code: "passkey_rejected" });
    }
    try {
      return response.json(await auth.issueSession(request, response, result.owner, { method: "passkey", detail: result.credential.label }));
    } catch (error) {
      return response.status(403).json({ error: error.message, code: "identity_refused" });
    }
  });

  // ---- Sign in with a recovery code (open) ---------------------------------------------------
  router.post("/auth/passkey/recovery", async (request, response) => {
    const key = [await callerKey(request)];
    const gate = recoveryThrottle.check(key);
    if (gate.blocked) return rejectRecoveryThrottled(response, gate);
    const owner = passkeys.useRecoveryCode(request.body?.code);
    recoveryThrottle.record(key, Boolean(owner));
    if (!owner) return response.status(401).json({ error: "That recovery code is not valid", code: "recovery_rejected" });
    // The code being spent is audited in consumeRecoveryCode, and issueSession audits session.created.
    try {
      return response.json({ ...(await auth.issueSession(request, response, owner, { method: "recovery-code" })), recoveryCodesRemaining: store.countRecoveryCodes(owner.id) });
    } catch (error) {
      return response.status(403).json({ error: error.message, code: "identity_refused" });
    }
  });

  // ---- Manage your own passkeys (signed in) --------------------------------------------------
  function authenticatorStatus(ownerId) {
    const factor = store.getAuthenticator(ownerId);
    return { enabled: Boolean(factor?.confirmedAt), addedAt: factor?.confirmedAt ?? null };
  }

  router.get("/auth/passkey", auth.requireSession, (request, response) => {
    const ownerId = request.boxpilotSession.owner.id;
    response.json({ ...passkeys.status(ownerId), authenticator: authenticatorStatus(ownerId), signedInWith: request.boxpilotSession.method ?? null });
  });

  router.post("/auth/passkey/register/options", auth.requireSession, auth.requireCsrf, async (request, response) => {
    const owner = store.findOwnerById(request.boxpilotSession.owner.id);
    try {
      response.json(passkeys.registerOptions({ owner, origin: request.body?.origin, allowedOrigins: await ownOrigins(request) }));
    } catch (error) {
      response.status(400).json({ error: error.message, code: "passkey_unavailable" });
    }
  });

  router.post("/auth/passkey/register/verify", auth.requireSession, auth.requireCsrf, async (request, response) => {
    const owner = store.findOwnerById(request.boxpilotSession.owner.id);
    try {
      const stored = passkeys.registerVerify({ owner, origin: request.body?.origin, allowedOrigins: await ownOrigins(request), credential: request.body?.credential });
      response.status(201).json({ registered: true, passkey: { id: stored.id, label: stored.label, rpId: stored.rpId, createdAt: stored.createdAt } });
    } catch (error) {
      response.status(400).json({ error: error.message, code: "passkey_registration_failed" });
    }
  });

  router.put("/auth/passkey/:id", ...manage, (request, response) => {
    try {
      passkeys.rename(request.boxpilotSession.owner.id, request.params.id, request.body?.label);
      response.json(passkeys.status(request.boxpilotSession.owner.id));
    } catch (error) {
      response.status(400).json({ error: error.message, code: "passkey_rename_failed" });
    }
  });

  router.delete("/auth/passkey/:id", ...manage, async (request, response) => {
    const owner = await ownerWithPassword(request, response); if (!owner) return;
    try {
      passkeys.remove(owner.id, request.params.id);
      response.json(passkeys.status(owner.id));
    } catch (error) {
      response.status(404).json({ error: error.message, code: "passkey_not_found" });
    }
  });

  // ---- Recovery codes (signed in, password re-checked) ---------------------------------------
  router.post("/auth/passkey/recovery-codes", ...manage, async (request, response) => {
    const owner = await ownerWithPassword(request, response); if (!owner) return;
    const { codes, count } = passkeys.generateRecoveryCodes(owner.id, { actorId: owner.id });
    response.json({ codes, count });
  });

  /*
   * A new password without the old one (M61, the owner's choice B of M57.2's open question): only
   * from a session that began with a recovery code, and only with a second, different code of the
   * same account. A stolen session cookie alone cannot take the account, and a person who has their
   * codes and has forgotten the password is not stuck. The console command is the other way back.
   */
  router.post("/auth/password/recover", ...manage, async (request, response) => {
    const key = [await callerKey(request)];
    const gate = recoveryThrottle.check(key);
    if (gate.blocked) return rejectRecoveryThrottled(response, gate);
    const result = await auth.recoverPassword(request, { recoveryCode: request.body?.recoveryCode, newPassword: request.body?.newPassword }, (ownerId, code) => Boolean(passkeys.useRecoveryCode(code, { ownerId })));
    if (result.code === "recovery_rejected") recoveryThrottle.record(key, false);
    if (!result.ok) return response.status(result.status).json({ error: result.error, code: result.code });
    recoveryThrottle.record(key, true);
    return response.json({ changed: true, recoveryCodesRemaining: store.countRecoveryCodes(request.boxpilotSession.owner.id) });
  });

  // ---- Authenticator app (signed in, password re-checked to add or remove) (M61) ------------
  const confirmThrottle = createLoginThrottle({ maxFailures: 10, baseDelayMs: 2_000, maxDelayMs: 60_000 });

  router.post("/auth/authenticator", ...manage, async (request, response) => {
    const owner = await ownerWithPassword(request, response, "Your password is needed to add an authenticator app"); if (!owner) return undefined;
    const secret = newTotpSecret();
    try {
      store.startAuthenticator(owner.id, secret);
    } catch (error) {
      return response.status(409).json({ error: error.message, code: "authenticator_exists" });
    }
    return response.json({ secret, uri: totpUri({ secret, account: owner.username }), waitMinutes: authenticatorWaitMs / 60_000 });
  });

  router.post("/auth/authenticator/confirm", ...manage, (request, response) => {
    const ownerId = request.boxpilotSession.owner.id;
    const key = [`confirm:${ownerId}`];
    const gate = confirmThrottle.check(key);
    if (gate.blocked) return rejectRecoveryThrottled(response, gate);
    const factor = store.getAuthenticator(ownerId);
    if (!factor || factor.confirmedAt) return response.status(409).json({ error: "No authenticator app is waiting for its first code; add one first", code: "authenticator_not_waiting" });
    if (now() - Date.parse(factor.createdAt) > authenticatorWaitMs) {
      store.removeAuthenticator(ownerId);
      return response.status(409).json({ error: `That key was shown more than ${authenticatorWaitMs / 60_000} minutes ago; add the app again for a new one`, code: "authenticator_expired" });
    }
    const step = matchTotp(factor.secret, request.body?.authenticatorCode, { atMs: now(), lastStep: factor.lastStep });
    const ok = step !== null && store.takeAuthenticatorStep(ownerId, step, { confirm: true });
    confirmThrottle.record(key, ok);
    if (!ok) return response.status(400).json({ error: "That code is not right. Check the app shows BoxPilot's entry, and enter the code showing now", code: "authenticator_rejected" });
    return response.json(authenticatorStatus(ownerId));
  });

  router.delete("/auth/authenticator", ...manage, async (request, response) => {
    const owner = await ownerWithPassword(request, response, "Your password is needed to remove the authenticator app"); if (!owner) return;
    store.removeAuthenticator(owner.id);
    response.json(authenticatorStatus(owner.id));
  });

  return router;
}
