/**
 * The Audit's operations (M117, ADR-021): saving a token is high and the owner's, a token that can
 * write is refused and the one saved before is put back, and the run and token list are internal
 * reads nothing else can schedule, flow or propose.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { registry } from "./index.mjs";
import { auditCredentials } from "../audit.mjs";
import { auditCollect, auditTokenCheck } from "../tasks/audit.mjs";
import { sampleCloudflare, sampleFetch, sampleGithub } from "../../packages/audit/src/sample.mjs";

function memoryStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    set: async ({ name, value }) => { values.set(name, value); return { name }; },
    remove: async ({ name }) => { if (!values.delete(name)) throw new Error(`No credential is named ${name}`); return { name, removed: true }; },
    read: async (name) => values.get(name) ?? null,
    listNames: async () => [...values.keys()].map((name) => ({ name, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z" })),
  };
}

const now = new Date("2026-12-20T12:00:00Z");
const cfToken = "cf-sample-token-0123456789abcdef";

describe("the audit's operations", () => {
  it("are owner-only, and only the token save is high", () => {
    for (const id of ["audit.tokens.inspect", "audit.collect", "audit.updates.collect", "audit.connect", "audit.disconnect"]) expect(registry.get(id)?.minimumRole, id).toBe("owner");
    expect(registry.get("audit.connect").risk).toBe("high");
    expect(registry.get("audit.disconnect").risk).toBe("medium");
    expect(registry.get("audit.collect")).toMatchObject({ risk: "low", readOnly: true, internal: true });
    expect(registry.get("audit.tokens.inspect")).toMatchObject({ risk: "low", readOnly: true, internal: true });
    expect(registry.get("audit.updates.collect")).toMatchObject({ risk: "low", readOnly: true, internal: true });
    expect(registry.validate("audit.updates.collect", { githubRepos: ["../etc"] })).toMatch(/owner\/repository/);
  });

  it("treat the token as a secret and accept only the three sources", () => {
    expect(registry.get("audit.connect").parameters.fields.token.secret).toBe(true);
    expect(registry.validate("audit.connect", { source: "aws", token: "x".repeat(30) })).toMatch(/must be one of cloudflare, github, google/);
    expect(registry.validate("audit.collect", { githubRepos: ["owner/repo", "../etc"] })).toMatch(/owner\/repository/);
    expect(registry.validate("audit.collect", { githubRepos: ["example-org/web-shop"] })).toBeNull();
  });

  it("list saved tokens by name and date, never their values", async () => {
    const credentials = memoryStore({ [auditCredentials.cloudflare]: cfToken });
    const answer = await registry.execute("audit.tokens.inspect", {}, { credentials });
    expect(answer.tokens.cloudflare).toMatchObject({ saved: true, savedAt: "2026-12-02T00:00:00.000Z" });
    expect(answer.tokens.github).toMatchObject({ saved: false });
    expect(JSON.stringify(answer)).not.toContain(cfToken);
  });

  it("keep a token the check accepts, and say what it could not confirm", async () => {
    const credentials = memoryStore();
    const runUnit = { runTask: vi.fn(async () => ({ ok: true, kind: "fine-grained", readOnly: null, expiresOn: "2027-06-01T00:00:00.000Z" })) };
    const answer = await registry.execute("audit.connect", { source: "github", token: "github_pat_0123456789abcdefghij" }, { credentials, runUnit, progress: () => {} });
    expect(credentials.values.get(auditCredentials.github)).toBe("github_pat_0123456789abcdefghij");
    expect(answer).toMatchObject({ saved: true, readOnly: null });
    expect(answer.warnings[0]).toMatch(/Read/);
    expect(runUnit.runTask).toHaveBeenCalledWith("audit.token.check", { source: "github" }, expect.any(Object));
    expect(JSON.stringify(runUnit.runTask.mock.calls)).not.toContain("github_pat_");
  });

  it("keep only the sign-in fields of a Google service account key, and refuse a key file given as a token", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const file = JSON.stringify({ type: "service_account", project_id: "audit-test", private_key_id: "abc", private_key: privateKey, client_email: "audit@audit-test.iam.gserviceaccount.com", client_id: "1", auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: "https://oauth2.googleapis.com/token", universe_domain: "googleapis.com" }, null, 2);
    expect(registry.validate("audit.connect", { source: "google", token: file })).toBeNull();
    const credentials = memoryStore();
    const runUnit = { runTask: vi.fn(async () => ({ ok: true, kind: "service-account", login: "audit@audit-test.iam.gserviceaccount.com", readOnly: null })) };
    const answer = await registry.execute("audit.connect", { source: "google", token: file }, { credentials, runUnit, progress: () => {} });
    const kept = JSON.parse(credentials.values.get(auditCredentials.google));
    expect(Object.keys(kept).sort()).toEqual(["client_email", "private_key", "private_key_id", "project_id", "type"]);
    expect(credentials.values.get(auditCredentials.google).length).toBeLessThan(4096);
    expect(answer).toMatchObject({ source: "google", saved: true, login: "audit@audit-test.iam.gserviceaccount.com" });
    expect(answer.warnings[0]).toMatch(/API Keys Viewer/);
    await expect(registry.execute("audit.connect", { source: "github", token: file }, { credentials, runUnit, progress: () => {} })).rejects.toThrow(/JSON file, not a GitHub token/);
    await expect(registry.execute("audit.connect", { source: "google", token: "github_pat_0123456789abcdefghij" }, { credentials, runUnit, progress: () => {} })).rejects.toThrow(/JSON key file/);
  });

  it("refuse a token that can write and put the one before back", async () => {
    const credentials = memoryStore({ [auditCredentials.cloudflare]: "the-old-read-only-token-000000" });
    const runUnit = { runTask: vi.fn(async () => ({ ok: false, readOnly: false, reason: "The token can change your account (DNS Write)." })) };
    await expect(registry.execute("audit.connect", { source: "cloudflare", token: "a-token-that-can-write-0000000" }, { credentials, runUnit, progress: () => {} })).rejects.toThrow(/DNS Write/);
    expect(credentials.values.get(auditCredentials.cloudflare)).toBe("the-old-read-only-token-000000");
  });

  it("forget a token", async () => {
    const credentials = memoryStore({ [auditCredentials.github]: "x" });
    expect(await registry.execute("audit.disconnect", { source: "github" }, { credentials })).toEqual({ source: "github", forgotten: true });
    expect(credentials.values.has(auditCredentials.github)).toBe(false);
  });
});

describe("the audit's root tasks", () => {
  it("run the audit with the saved tokens and return no token", async () => {
    const credentials = memoryStore({ [auditCredentials.cloudflare]: cfToken });
    const log = [];
    const run = await auditCollect({}, { credentials, fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now }), log }), now: () => now });
    expect(run.sources.cloudflare.ok).toBe(true);
    expect(run.results.length).toBeGreaterThan(20);
    expect(JSON.stringify(run)).not.toContain(cfToken);
    expect(log.every((entry) => entry.method === "GET")).toBe(true);
  });

  it("say so when there is no token, without asking anyone", async () => {
    const fetcher = vi.fn();
    const run = await auditCollect({}, { credentials: memoryStore(), fetcher });
    expect(run.error).toMatch(/No audit token/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("refuse a Cloudflare token that can write, and a classic GitHub token with repo", async () => {
    const credentials = memoryStore({ [auditCredentials.cloudflare]: cfToken, [auditCredentials.github]: "ghp_classic0123456789abcdef" });
    const writes = await auditTokenCheck({ source: "cloudflare" }, { credentials, fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now, selfCanWrite: true }) }) });
    expect(writes).toMatchObject({ ok: false, readOnly: false });
    expect(writes.reason).toMatch(/DNS Write/);
    const reads = await auditTokenCheck({ source: "cloudflare" }, { credentials, fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now }) }) });
    expect(reads).toMatchObject({ ok: true, readOnly: true, kind: "user" });
    const classic = await auditTokenCheck({ source: "github" }, { credentials, fetcher: sampleFetch({ github: sampleGithub({ now, classicScopes: ["repo"] }) }) });
    expect(classic).toMatchObject({ ok: false, readOnly: false });
    const fine = await auditTokenCheck({ source: "github" }, { credentials, fetcher: sampleFetch({ github: sampleGithub({ now }) }) });
    expect(fine).toMatchObject({ ok: true, readOnly: null, kind: "fine-grained", login: "example-org" });
  });
});
