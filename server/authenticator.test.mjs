/**
 * The authenticator app as a second step of password sign-in, and a new password from a recovery
 * code (M61): the codes against RFC 6238's own figures, then the whole path over a real socket with
 * an injected clock, the way server/index.mjs mounts it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStateStore } from "./state.mjs";
import { createAuthService, hashPassword, removeAuthenticatorFromConsole } from "./security.mjs";
import { createPasskeyService } from "./passkeys.mjs";
import { createPasskeyRouter } from "./routes/passkeys.mjs";
import { base32Encode, matchTotp, newTotpSecret, totpCode, totpStep, totpUri } from "./totp.mjs";

// Password hashing runs at production scrypt cost; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000 });

// RFC 6238 appendix B: the ASCII key "12345678901234567890", HMAC-SHA1, the last six of eight digits.
const rfcSecret = base32Encode(Buffer.from("12345678901234567890"));

describe("authenticator codes", () => {
  it("are RFC 6238's for its own key and times", () => {
    expect(rfcSecret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    const vectors = [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]];
    for (const [seconds, code] of vectors) expect(totpCode(rfcSecret, totpStep(seconds * 1000)), String(seconds)).toBe(code);
  });

  it("take a key as a person copies it, and make new keys of 160 bits", () => {
    expect(totpCode(rfcSecret.toLowerCase().match(/.{4}/g).join(" "), 1)).toBe(totpCode(rfcSecret, 1));
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(secret);
    expect(totpUri({ secret: "ABC", account: "alex smith" })).toBe("otpauth://totp/BoxPilot:alex%20smith?secret=ABC&issuer=BoxPilot&algorithm=SHA1&digits=6&period=30");
  });

  it("match their own step and one either side, after the last step taken only", () => {
    const atMs = 1111111111 * 1000;
    const now = totpStep(atMs);
    expect(matchTotp(rfcSecret, "050471", { atMs })).toBe(now);
    expect(matchTotp(rfcSecret, " 050 471 ", { atMs })).toBe(now);
    expect(matchTotp(rfcSecret, totpCode(rfcSecret, now - 1), { atMs })).toBe(now - 1);
    expect(matchTotp(rfcSecret, totpCode(rfcSecret, now + 1), { atMs })).toBe(now + 1);
    expect(matchTotp(rfcSecret, totpCode(rfcSecret, now - 2), { atMs })).toBeNull();
    // Used once is used: the same step, or an older one, is refused.
    expect(matchTotp(rfcSecret, "050471", { atMs, lastStep: now })).toBeNull();
    expect(matchTotp(rfcSecret, totpCode(rfcSecret, now - 1), { atMs, lastStep: now })).toBeNull();
  });

  it("refuse anything that is not six digits without reading it", () => {
    const atMs = 1111111111 * 1000;
    for (const code of [undefined, null, 50471, "", "05047", "0504711", "05047a", "050471\n0", "٠٥٠٤٧١", "1".repeat(10_000), ["050471"], { toString: () => "050471" }]) {
      expect(matchTotp(rfcSecret, code, { atMs }), String(code).slice(0, 20)).toBeNull();
    }
    expect(() => totpCode("not base32!", 1)).toThrow("Not an authenticator key");
    expect(() => totpCode("", 1)).toThrow("Not an authenticator key");
  });
});

const password = "correct horse battery";
const opened = [];
afterEach(async () => {
  for (const { server, state, directory } of opened.splice(0)) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    state.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

async function boot() {
  const clock = { at: Date.parse("2026-12-04T10:00:00.000Z") };
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-authenticator-"));
  const state = createStateStore({ stateDirectory: directory, now: () => new Date(clock.at) });
  state.consumeBootstrapToken(state.createBootstrapToken().token, { username: "alex", passwordHash: await hashPassword(password) });
  const notify = vi.fn(async () => {});
  const auth = createAuthService(state, { now: () => clock.at, notify });
  const passkeys = createPasskeyService({ store: state });
  const app = express();
  app.use(express.json({ limit: "256kb", strict: true }));
  app.use("/api/v1", createPasskeyRouter({ store: state, auth, passkeys, publicOrigins: [], now: () => clock.at }));
  app.post("/api/v1/auth/login", auth.login);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  opened.push({ server, state, directory });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { body, session } = {}) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(session ? { Cookie: session.cookie, "X-BoxPilot-CSRF": session.csrf } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const cookie = response.headers.getSetCookie().map((line) => line.split(";")[0]).find((entry) => entry.startsWith("boxpilot_session=")) ?? null;
    return { status: response.status, body: text ? JSON.parse(text) : null, session: cookie ? { cookie, csrf: text ? JSON.parse(text).csrfToken : null } : null };
  };
  const signIn = (body) => call("POST", "/api/v1/auth/login", { body: { username: "alex", password, ...body } });
  return { clock, state, notify, call, signIn };
}

/** Adds an authenticator to alex's account and returns its key. */
async function addAuthenticator({ clock, call, signIn }) {
  const { session } = await signIn({});
  const added = await call("POST", "/api/v1/auth/authenticator", { session, body: { password } });
  expect(added.status).toBe(200);
  const confirmed = await call("POST", "/api/v1/auth/authenticator/confirm", { session, body: { authenticatorCode: totpCode(added.body.secret, totpStep(clock.at)) } });
  expect(confirmed.body).toEqual({ enabled: true, addedAt: "2026-12-04T10:00:00.000Z" });
  clock.at += 30_000;
  return { secret: added.body.secret, session };
}

describe("an authenticator app on password sign-in", () => {
  it("is added with the password and a first code, and shown without its key", async () => {
    const harness = await boot();
    const { call, signIn, clock } = harness;
    const { session } = await signIn({});
    expect((await call("GET", "/api/v1/auth/passkey", { session })).body).toMatchObject({ authenticator: { enabled: false, addedAt: null }, signedInWith: "password" });
    expect((await call("POST", "/api/v1/auth/authenticator", { session, body: { password: "wrong" } })).status).toBe(401);
    expect((await call("POST", "/api/v1/auth/authenticator", { session: null, body: { password } })).status).toBe(401);
    const added = await call("POST", "/api/v1/auth/authenticator", { session, body: { password } });
    expect(added.body).toMatchObject({ secret: expect.stringMatching(/^[A-Z2-7]{32}$/), uri: expect.stringContaining("otpauth://totp/BoxPilot:alex?secret="), waitMinutes: 15 });
    // Waiting for its first code, it asks nothing of sign-in yet.
    expect((await signIn({})).status).toBe(200);
    expect((await call("POST", "/api/v1/auth/authenticator/confirm", { session, body: { authenticatorCode: "000000" } })).body.code).toBe("authenticator_rejected");
    const status = await call("POST", "/api/v1/auth/authenticator/confirm", { session, body: { authenticatorCode: totpCode(added.body.secret, totpStep(clock.at)) } });
    expect(status.body).toEqual({ enabled: true, addedAt: "2026-12-04T10:00:00.000Z" });
    const shown = await call("GET", "/api/v1/auth/passkey", { session });
    expect(JSON.stringify(shown.body)).not.toContain(added.body.secret);
    // A second one is refused while this one is in use.
    expect((await call("POST", "/api/v1/auth/authenticator", { session, body: { password } })).body.code).toBe("authenticator_exists");
    expect(harness.state.listAudit(20).map((event) => event.type)).toContain("authenticator.added");
  });

  it("asks for the code only once the password is right, and takes each code once", async () => {
    const harness = await boot();
    const { secret } = await addAuthenticator(harness);
    const { clock, signIn, state, notify } = harness;
    // A wrong password says nothing about the authenticator.
    expect((await signIn({ password: "not the password" })).body.code).toBe("invalid_credentials");
    expect((await signIn({ password: "not the password", authenticatorCode: "123456" })).body.code).toBe("invalid_credentials");
    expect((await signIn({})).body).toEqual({ error: "Enter the six-digit code from your authenticator app", code: "authenticator_required" });
    expect(notify).not.toHaveBeenCalled();

    const wrong = await signIn({ authenticatorCode: "000000" === totpCode(secret, totpStep(clock.at)) ? "111111" : "000000" });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe("authenticator_rejected");
    expect(wrong.session).toBeNull();
    expect(state.listAudit(5).find((event) => event.type === "auth.failed")?.details).toMatchObject({ factor: "authenticator" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ title: "Right password, wrong authenticator code", priority: "high" });

    const code = totpCode(secret, totpStep(clock.at));
    const signedIn = await signIn({ authenticatorCode: code });
    expect(signedIn.status).toBe(200);
    expect(signedIn.session?.cookie).toMatch(/^boxpilot_session=/);
    expect(state.listSessions(signedIn.body.owner.id)[0].method).toBe("password+authenticator");
    // The same code a second time, from anyone, is refused: seen over a shoulder, it is spent.
    expect((await signIn({ authenticatorCode: code })).body.code).toBe("authenticator_rejected");
    // A code from the step before, typed late, is refused too once a later one was taken.
    expect((await signIn({ authenticatorCode: totpCode(secret, totpStep(clock.at) - 1) })).body.code).toBe("authenticator_rejected");
    clock.at += 30_000;
    expect((await signIn({ authenticatorCode: totpCode(secret, totpStep(clock.at)) })).status).toBe(200);
  });

  it("refuses hostile codes, and stops guessing after five wrong ones", async () => {
    const harness = await boot();
    const { secret } = await addAuthenticator(harness);
    const { clock, signIn } = harness;
    const good = totpCode(secret, totpStep(clock.at));
    const wrong = good === "999999" ? "999998" : "999999";
    for (const authenticatorCode of [42, ["123456"], { code: "123456" }, "x".repeat(5000)]) {
      const answer = await signIn({ authenticatorCode });
      expect(answer.status, JSON.stringify(authenticatorCode).slice(0, 30)).toBe(401);
      expect(answer.body.code).toBe("authenticator_rejected");
    }
    await signIn({ authenticatorCode: wrong });
    const blocked = await signIn({ authenticatorCode: good });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/^Too many wrong authenticator codes; try again in \d+ s$/);
    // The block is the code's: the password alone is still answered, and asks for a code.
    expect((await signIn({})).body.code).toBe("authenticator_required");
  });

  it("is removed only with the password, after which the password alone signs in", async () => {
    const harness = await boot();
    const { secret, session: before } = await addAuthenticator(harness);
    const { clock, call, signIn, state } = harness;
    const { session } = await signIn({ authenticatorCode: totpCode(secret, totpStep(clock.at)) });
    expect(before).toBeTruthy();
    expect((await call("DELETE", "/api/v1/auth/authenticator", { session, body: { password: "wrong" } })).status).toBe(401);
    expect((await call("DELETE", "/api/v1/auth/authenticator", { session, body: { password } })).body).toEqual({ enabled: false, addedAt: null });
    expect((await signIn({})).status).toBe(200);
    expect(state.listAudit(20).map((event) => event.type)).toContain("authenticator.removed");
  });

  it("expires a key that waited too long for its first code", async () => {
    const harness = await boot();
    const { clock, call, signIn, state } = harness;
    const { session } = await signIn({});
    const added = await call("POST", "/api/v1/auth/authenticator", { session, body: { password } });
    clock.at += 16 * 60_000;
    const late = await call("POST", "/api/v1/auth/authenticator/confirm", { session, body: { authenticatorCode: totpCode(added.body.secret, totpStep(clock.at)) } });
    expect(late.body.code).toBe("authenticator_expired");
    expect(state.getAuthenticator(state.findOwnerByUsername("alex").id)).toBeNull();
    expect((await call("POST", "/api/v1/auth/authenticator/confirm", { session, body: { authenticatorCode: "123456" } })).body.code).toBe("authenticator_not_waiting");
  });

  it("comes off from the server's console, for an owner who lost the phone", async () => {
    const harness = await boot();
    await addAuthenticator(harness);
    const { state, signIn } = harness;
    expect(removeAuthenticatorFromConsole({ store: state, username: "nobody" })).toEqual({ ok: false, error: "No such account." });
    expect(removeAuthenticatorFromConsole({ store: state, username: ["alex"] })).toEqual({ ok: false, error: "No such account." });
    expect(removeAuthenticatorFromConsole({ store: state, username: "alex" })).toEqual({ ok: true, username: "alex", removed: true });
    expect(removeAuthenticatorFromConsole({ store: state, username: "alex" })).toEqual({ ok: true, username: "alex", removed: false });
    expect((await signIn({})).status).toBe(200);
  });
});

describe("a new password from a recovery code", () => {
  async function withCodes(harness) {
    const { session } = await harness.signIn({});
    const minted = await harness.call("POST", "/api/v1/auth/passkey/recovery-codes", { session, body: { password } });
    expect(minted.body.count).toBe(10);
    return minted.body.codes;
  }

  it("is set from a recovery-code session with a second, different code", async () => {
    const harness = await boot();
    const { call, signIn, state } = harness;
    const codes = await withCodes(harness);
    const recovered = await call("POST", "/api/v1/auth/passkey/recovery", { body: { code: codes[0] } });
    expect(recovered.status).toBe(200);
    const session = recovered.session;
    expect((await call("GET", "/api/v1/auth/passkey", { session })).body.signedInWith).toBe("recovery-code");
    // Too short a password is refused before a code is spent.
    expect((await call("POST", "/api/v1/auth/password/recover", { session, body: { recoveryCode: codes[1], newPassword: "short" } })).body.code).toBe("invalid_password");
    expect(state.countRecoveryCodes(state.findOwnerByUsername("alex").id)).toBe(9);
    // The code the session began with is spent, and cannot prove anything again.
    expect((await call("POST", "/api/v1/auth/password/recover", { session, body: { recoveryCode: codes[0], newPassword: "a brand new password" } })).body.code).toBe("recovery_rejected");
    const changed = await call("POST", "/api/v1/auth/password/recover", { session, body: { recoveryCode: codes[1], newPassword: "a brand new password" } });
    expect(changed.body).toEqual({ changed: true, recoveryCodesRemaining: 8 });
    expect((await signIn({})).status).toBe(401);
    expect((await signIn({ password: "a brand new password" })).status).toBe(200);
    expect(state.listAudit(30).map((event) => event.type)).toContain("auth.password.reset-with-recovery-code");
  });

  it("is refused to a session that began any other way, and with another account's code", async () => {
    const harness = await boot();
    const { call, signIn, state } = harness;
    const codes = await withCodes(harness);
    const { session } = await signIn({});
    const refused = await call("POST", "/api/v1/auth/password/recover", { session, body: { recoveryCode: codes[1], newPassword: "a brand new password" } });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("recovery_session_required");
    expect((await call("POST", "/api/v1/auth/password/recover", { session: null, body: { recoveryCode: codes[1], newPassword: "a brand new password" } })).status).toBe(401);

    // Another account's code is left unspent, and does not prove this account.
    const bea = state.createOwnerAccount({ username: "bea", passwordHash: await hashPassword("bea's own password"), role: "operator", createdBy: null });
    const beaCodes = createPasskeyService({ store: state }).generateRecoveryCodes(bea.id).codes;
    const recovered = await call("POST", "/api/v1/auth/passkey/recovery", { body: { code: codes[0] } });
    expect((await call("POST", "/api/v1/auth/password/recover", { session: recovered.session, body: { recoveryCode: beaCodes[0], newPassword: "a brand new password" } })).body.code).toBe("recovery_rejected");
    expect(state.countRecoveryCodes(bea.id)).toBe(10);
    for (const recoveryCode of [undefined, 42, ["x"], "x".repeat(5000)]) {
      expect((await call("POST", "/api/v1/auth/password/recover", { session: recovered.session, body: { recoveryCode, newPassword: "a brand new password" } })).body.code).toBe("recovery_rejected");
    }
  });
});
