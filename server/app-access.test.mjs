/**
 * Who uses which app (M63): the rule, and "Sign in with BoxPilot" holding to it at every step a
 * person could slip past it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accessRulesOf, appAccessKey, appAccessProblem, appOfClient, createAppAccess, maySignIn, mayUse } from "./app-access.mjs";
import { createOidcService } from "./oidc.mjs";
import { createOidcRouter } from "./routes/oidc.mjs";
import { createStateStore } from "./state.mjs";

const owner = { id: "o-1", role: "owner" };
const sam = { id: "p-sam", role: "viewer" };
const kim = { id: "p-kim", role: "operator" };

describe("the rule", () => {
  const rules = accessRulesOf({ jellyfin: { people: ["p-sam"], clients: ["jellyfin-abc"] }, grafana: { people: [], clients: [] }, pihole: { people: null, clients: ["pihole-def"] } });

  it("is everyone without one, only the chosen with one, always the owner, never a disabled account", () => {
    expect(mayUse(rules, "immich", sam)).toBe(true);
    expect(mayUse(rules, "jellyfin", sam)).toBe(true);
    expect(mayUse(rules, "jellyfin", kim)).toBe(false);
    expect(mayUse(rules, "grafana", kim)).toBe(false);
    expect(mayUse(rules, "grafana", owner)).toBe(true);
    expect(mayUse(rules, "immich", { id: "p-x", role: "disabled" })).toBe(false);
    expect(mayUse(rules, "immich", null)).toBe(false);
    expect(mayUse(rules, "immich", { role: "owner" })).toBe(false);
  });

  it("reads a client by the app it is tied to, and an untied client as before", () => {
    expect(appOfClient(rules, "jellyfin-abc")).toBe("jellyfin");
    expect(maySignIn(rules, "jellyfin-abc", kim)).toBe(false);
    expect(maySignIn(rules, "jellyfin-abc", sam)).toBe(true);
    expect(maySignIn(rules, "pihole-def", kim)).toBe(true);
    expect(maySignIn(rules, "untied-123", kim)).toBe(true);
    expect(maySignIn(rules, "untied-123", { id: "p-x", role: "disabled" })).toBe(false);
  });

  it("does not trust what it did not write", () => {
    expect(accessRulesOf("junk")).toEqual({});
    expect(accessRulesOf({ "../x": { people: [] }, constructor: { people: ["a b", 7, "ok"] }, empty: { people: null, clients: [] }, bad: "x" })).toEqual({ constructor: { people: ["ok"], clients: [] } });
    // Inherited names are not rules.
    expect(mayUse({}, "constructor", sam)).toBe(true);
    expect(mayUse({}, "__proto__", sam)).toBe(true);
    expect(appOfClient(rules, ["jellyfin-abc"])).toBeNull();
  });

  it("refuses a change in words", () => {
    const known = { accounts: new Set(["p-sam"]), clients: new Set(["jellyfin-abc"]) };
    expect(appAccessProblem({ appId: "jellyfin", people: ["p-sam"], clients: ["jellyfin-abc"] }, known)).toBeNull();
    expect(appAccessProblem({ appId: "jellyfin", people: null }, known)).toBeNull();
    expect(appAccessProblem({ appId: "Jelly Fin" }, known)).toMatch(/which app/);
    expect(appAccessProblem({ appId: "jellyfin", people: "p-sam" }, known)).toMatch(/list/);
    expect(appAccessProblem({ appId: "jellyfin", people: ["p-nobody"] }, known)).toMatch(/no account/);
    expect(appAccessProblem({ appId: "jellyfin", clients: ["made-up"] }, known)).toMatch(/not registered/);
    expect(appAccessProblem({ appId: "jellyfin", people: Array.from({ length: 65 }, () => "p-sam") }, known)).toMatch(/at most 64/);
  });
});

describe("sign in with BoxPilot, held to the rule", () => {
  let dir; let store; let alex; let samAccount; let access; let oidc; let jellyfin; let grafana;
  const issuer = "https://boxpilot.lan:8443";
  const pkce = () => { const verifier = randomBytes(32).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "boxpilot-app-access-"));
    store = createStateStore({ databasePath: path.join(dir, "state.sqlite3") });
    alex = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "alex", passwordHash: "scrypt$1$1$1$x$y" });
    samAccount = store.createOwnerAccount({ username: "sam", passwordHash: "scrypt$1$1$1$x$y", role: "viewer", createdBy: alex.id });
    access = createAppAccess({ store });
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    oidc = createOidcService({ store, keys: { privateKey: pair.privateKey, publicKey: createPublicKey(pair.privateKey), kid: "k" }, allows: (clientId, account) => access.maySignIn(clientId, account) });
    jellyfin = oidc.registerClient({ name: "Jellyfin", redirectUris: ["https://app/cb"] });
    grafana = oidc.registerClient({ name: "Grafana", redirectUris: ["https://app/cb"] });
  });
  afterEach(() => { oidc?.close(); store?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  const signIn = (account, client) => {
    const { verifier, challenge } = pkce();
    const code = oidc.issueCode({ clientId: client.id, ownerId: account.id, redirectUri: "https://app/cb", codeChallenge: challenge, scope: "openid profile" });
    return () => oidc.exchangeCode({ code, codeVerifier: verifier, clientId: client.id, redirectUri: "https://app/cb", issuer });
  };

  it("refuses a code to someone the app's rule leaves out, and lets the chosen and the owner in", () => {
    access.set({ appId: "jellyfin", people: [], clients: [jellyfin.id] }, alex.id);
    expect(() => signIn(samAccount, jellyfin)).toThrow(/may not sign in to this app/);
    expect(signIn(alex, jellyfin)().token_type).toBe("Bearer");
    // Grafana is tied to no app: everyone with an account, as before.
    expect(signIn(samAccount, grafana)().token_type).toBe("Bearer");
    access.set({ appId: "jellyfin", people: [samAccount.id] }, alex.id);
    expect(signIn(samAccount, jellyfin)().token_type).toBe("Bearer");
  });

  it("holds a rule tightened between the code and its exchange, and between the token and userinfo", () => {
    const exchange = signIn(samAccount, jellyfin);
    access.set({ appId: "jellyfin", people: [], clients: [jellyfin.id] }, alex.id);
    expect(() => exchange()).toThrow(/may not sign in to this app/);

    access.set({ appId: "jellyfin", people: null }, alex.id);
    const tokens = signIn(samAccount, jellyfin)();
    expect(oidc.userinfo(tokens.access_token, issuer).sub).toBe(samAccount.id);
    access.set({ appId: "jellyfin", people: [] }, alex.id);
    expect(() => oidc.userinfo(tokens.access_token, issuer)).toThrow(/may not sign in to this app/);
  });

  it("ties a client to one app at a time, and keeps its tie when only the people change", () => {
    access.set({ appId: "jellyfin", people: null, clients: [jellyfin.id] }, alex.id);
    access.set({ appId: "emby", people: [], clients: [jellyfin.id] }, alex.id);
    expect(access.rules()).toEqual({ emby: { people: [], clients: [jellyfin.id] } });
    access.set({ appId: "emby", people: [samAccount.id] }, alex.id);
    expect(access.rules().emby).toEqual({ people: [samAccount.id], clients: [jellyfin.id] });
    expect(() => access.set({ appId: "emby", people: ["p-nobody"] }, alex.id)).toThrow(/no account/);
    expect(store.getSetting(appAccessKey, null)).toEqual({ emby: { people: [samAccount.id], clients: [jellyfin.id] } });
  });

  it("keeps who may use an app when a change does not name the people, and opens it to everyone only on null", () => {
    access.set({ appId: "jellyfin", people: [samAccount.id] }, alex.id);
    access.set({ appId: "jellyfin", clients: [jellyfin.id] }, alex.id);
    expect(access.rules().jellyfin).toEqual({ people: [samAccount.id], clients: [jellyfin.id] });
    access.set({ appId: "jellyfin", people: null }, alex.id);
    expect(access.rules().jellyfin).toEqual({ people: null, clients: [jellyfin.id] });
  });

  it("tells the person on the consent screen rather than offering an Approve that would fail", async () => {
    access.set({ appId: "jellyfin", people: [], clients: [jellyfin.id] }, alex.id);
    let who = samAccount;
    const auth = { requestSession: async () => ({ owner: { id: who.id, username: who.username, role: who.role }, csrfToken: "c" }) };
    const app = express();
    app.use(createOidcRouter({ oidc, auth, store }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const params = new URLSearchParams({ client_id: jellyfin.id, redirect_uri: "https://app/cb", response_type: "code", scope: "openid", code_challenge: "a".repeat(43), code_challenge_method: "S256" });
      const url = `http://127.0.0.1:${server.address().port}/oidc/authorize?${params}`;
      const refused = await fetch(url);
      expect(refused.status).toBe(403);
      const page = await refused.text();
      expect(page).toContain("sam may not sign in to Jellyfin");
      expect(page).not.toContain("Approve");
      who = alex;
      expect((await fetch(url)).status).toBe(200);
    } finally { server.close(); }
  });
});
