/**
 * Read-only API tokens (M64): the key itself is never kept, and a wrong, forged or revoked key
 * reads nothing.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createApiTokens } from "./api-tokens.mjs";

function memoryStore() {
  const settings = new Map();
  const audits = [];
  const roles = new Map();
  let writes = 0;
  const store = {
    getSetting: (key, fallback) => (settings.has(key) ? structuredClone(settings.get(key)) : fallback),
    setSetting: (key, value) => { writes += 1; settings.set(key, structuredClone(value)); return value; },
    recordAudit: (type, entry) => audits.push({ type, ...entry }),
    findOwnerById: (id) => ({ id, role: roles.get(id) ?? "owner" }),
  };
  return { store, settings, audits, roles, writes: () => writes };
}

const clock = (start = "2026-12-04T10:00:00Z") => {
  let at = Date.parse(start);
  return { now: () => new Date(at), advance: (ms) => { at += ms; } };
};

describe("making a token", () => {
  it("shows the key once and keeps only its digest", () => {
    const { store, settings, audits } = memoryStore();
    const tokens = createApiTokens({ store, now: clock().now });
    const { token, secret } = tokens.create({ name: "grafana", createdBy: "owner-1" });
    expect(secret).toMatch(/^bp_[A-Za-z0-9_-]{43}$/);
    expect(token).toEqual({ id: expect.any(String), name: "grafana", createdBy: "owner-1", createdAt: "2026-12-04T10:00:00.000Z", lastUsedAt: null, works: true });
    const saved = JSON.stringify(settings.get("apiTokens"));
    expect(saved).not.toContain(secret);
    expect(saved).toContain(createHash("sha256").update(secret).digest("hex"));
    expect(JSON.stringify(tokens.list())).not.toContain("digest");
    expect(audits).toEqual([{ type: "api-token.created", actorId: "owner-1", subjectId: token.id, details: { name: "grafana" } }]);
  });

  it("refuses a name it cannot show safely, a repeated one, and a twenty-first token", () => {
    const { store } = memoryStore();
    const tokens = createApiTokens({ store });
    for (const name of ["", "   ", "-starts-with-dash", "a".repeat(41), "<script>", "line\nbreak", "slash/name", 42, null, { name: "x" }]) {
      expect(() => tokens.create({ name, createdBy: "o" }), JSON.stringify(name)).toThrow(/Name the token/);
    }
    tokens.create({ name: "grafana", createdBy: "o" });
    expect(() => tokens.create({ name: " grafana ", createdBy: "o" })).toThrow(/already exists/);
    for (let index = 1; index < 20; index += 1) tokens.create({ name: `t${index}`, createdBy: "o" });
    expect(() => tokens.create({ name: "one more", createdBy: "o" })).toThrow(/already 20 tokens/);
  });
});

describe("reading with a token", () => {
  it("knows its own key and no other, whatever is sent", () => {
    const { store } = memoryStore();
    const tokens = createApiTokens({ store });
    const { token, secret } = tokens.create({ name: "prometheus", createdBy: "o" });
    expect(tokens.verify(secret)).toEqual({ id: token.id, name: "prometheus" });
    const flipped = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
    for (const wrong of [flipped, `${secret}x`, secret.slice(0, -1), secret.toUpperCase(), ` ${secret}`, `Bearer ${secret}`, "bp_", "", null, undefined, 123, [secret], { toString: () => secret }, createHash("sha256").update(secret).digest("hex")]) {
      expect(tokens.verify(wrong), String(wrong)).toBeNull();
    }
  });

  it("ignores a saved row that is not a token, rather than matching it", () => {
    const { store, settings } = memoryStore();
    settings.set("apiTokens", [{ id: "x", digest: "" }, { id: "y" }, null, "bp_", { id: "z", digest: "zz".repeat(32) }]);
    const tokens = createApiTokens({ store });
    expect(tokens.list()).toEqual([]);
    expect(tokens.verify(`bp_${"A".repeat(43)}`)).toBeNull();
  });

  it("notes when it was last used, at most once a minute", () => {
    const { store, writes } = memoryStore();
    const time = clock();
    const tokens = createApiTokens({ store, now: time.now });
    const { secret } = tokens.create({ name: "scraper", createdBy: "o" });
    const before = writes();
    tokens.verify(secret);
    expect(tokens.list()[0].lastUsedAt).toBe("2026-12-04T10:00:00.000Z");
    time.advance(15_000);
    tokens.verify(secret);
    time.advance(15_000);
    tokens.verify(secret);
    expect(writes() - before).toBe(1);
    time.advance(30_000);
    tokens.verify(secret);
    expect(writes() - before).toBe(2);
    expect(tokens.list()[0].lastUsedAt).toBe("2026-12-04T10:01:00.000Z");
  });
});

describe("revoking a token", () => {
  it("stops the key at once and says who revoked it", () => {
    const { store, audits } = memoryStore();
    const tokens = createApiTokens({ store });
    const kept = tokens.create({ name: "kept", createdBy: "o" });
    const gone = tokens.create({ name: "gone", createdBy: "o" });
    expect(tokens.revoke({ id: gone.token.id, actorId: "owner-1" })).toEqual({ revoked: true, id: gone.token.id });
    expect(tokens.verify(gone.secret)).toBeNull();
    expect(tokens.verify(kept.secret)).toEqual({ id: kept.token.id, name: "kept" });
    expect(audits.at(-1)).toEqual({ type: "api-token.revoked", actorId: "owner-1", subjectId: gone.token.id, details: { name: "gone" } });
    for (const id of [gone.token.id, "", null, { id: kept.token.id }]) expect(() => tokens.revoke({ id, actorId: "o" })).toThrow("Token not found");
    expect(tokens.list().map((token) => token.name)).toEqual(["kept"]);
  });
});

describe("a token whose maker is no longer an owner", () => {
  it("reads nothing while the account is off or demoted, and the list says so", () => {
    const { store, roles } = memoryStore();
    const tokens = createApiTokens({ store, now: clock().now });
    const { secret } = tokens.create({ name: "grafana", createdBy: "owner-2" });
    expect(tokens.verify(secret)).toMatchObject({ name: "grafana" });
    for (const role of ["disabled", "operator", "viewer"]) {
      roles.set("owner-2", role);
      expect(tokens.verify(secret), role).toBeNull();
      expect(tokens.list()[0].works, role).toBe(false);
    }
    roles.set("owner-2", "owner");
    expect(tokens.verify(secret)).toMatchObject({ name: "grafana" });
  });
});
