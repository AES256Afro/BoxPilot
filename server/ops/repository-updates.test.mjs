import { describe, expect, it, vi } from "vitest";
import { grantProblem } from "../agents/grants.mjs";
import { writerCredential } from "../repository-writer.mjs";
import { registry } from "./index.mjs";
import { roundLimit } from "./repository-updates.mjs";

const token = "github_pat_made_up_0123456789abcdef";
const store = (initial = {}) => {
  const values = new Map(Object.entries(initial));
  return { values, set: async ({ name, value }) => { values.set(name, value); }, remove: async ({ name }) => { if (!values.delete(name)) throw new Error("none"); }, read: async (name) => values.get(name) ?? null, listNames: async () => [...values.keys()].map((name) => ({ name, createdAt: "2026-12-30T10:00:00.000Z" })) };
};
const sha = "a".repeat(40);

describe("the operations on the owner's repositories", () => {
  it("are the owner's, and only saving the token is high", () => {
    const tiers = Object.fromEntries(["connect", "disconnect", "merge", "skip", "setup"].map((name) => [name, registry.get(`repository.updates.${name}`)]).map(([name, operation]) => [name, [operation.risk, operation.minimumRole]]));
    expect(tiers).toEqual({ connect: ["high", "owner"], disconnect: ["medium", "owner"], merge: ["medium", "owner"], skip: ["medium", "owner"], setup: ["medium", "owner"] });
  });

  it("take names and numbers, and nothing that could be a path or text for GitHub", () => {
    const merge = (updates) => registry.validate("repository.updates.merge", { updates });
    const one = { repository: "example-org/web-shop", number: 41 };
    expect(merge([one])).toBeNull();
    expect(merge([{ ...one, unchecked: true, anyway: false, asked: { what: "checks", sha, at: "2026-12-30T10:00:00.000Z" } }])).toBeNull();
    for (const wrong of [
      [], [one, one], [one, { ...one, repository: "Example-Org/Web-Shop" }], [{ ...one, number: "41" }], [{ ...one, number: 0 }], [{ ...one, number: 1.5 }], [{ ...one, repository: "../user" }], [{ ...one, repository: "example-org/web-shop/../x" }], [{ ...one, repository: "example-org" }],
      [{ ...one, unchecked: "yes" }], [{ ...one, anyway: "yes" }], [{ ...one, method: "squash" }], [{ ...one, asked: { what: "merge", sha, at: "2026-12-30T10:00:00.000Z" } }], [{ ...one, asked: { what: "checks", sha: "x", at: "2026-12-30T10:00:00.000Z" } }], [{ ...one, asked: { what: "checks", sha, at: "soon" } }], [null], ["example-org/web-shop"],
      Array.from({ length: roundLimit + 1 }, (_, index) => ({ ...one, number: index + 1 })),
    ]) expect(merge(wrong), JSON.stringify(wrong).slice(0, 120)).toMatch(/must be 1 to/);
    expect(registry.validate("repository.updates.skip", { ...one, step: "major" })).toBeNull();
    expect(registry.validate("repository.updates.skip", { ...one, step: "this dependency" })).toMatch(/major, minor, patch/);
    expect(registry.validate("repository.updates.setup", { repositories: ["example-org/web-shop"] })).toBeNull();
    expect(registry.validate("repository.updates.setup", { repositories: ["example-org/web-shop", "Example-org/web-shop"] })).toMatch(/different names/);
  });

  it("keep a token GitHub accepts, and put back the one before when it does not", async () => {
    const credentials = store({ [writerCredential]: "the-one-before-0123456789" });
    const runUnit = { runTask: vi.fn(async () => /** @type {any} */ ({ ok: false, reason: "This is a classic token" })) };
    await expect(registry.execute("repository.updates.connect", { token }, { credentials, runUnit, progress: () => {} })).rejects.toThrow("classic token");
    expect(credentials.values.get(writerCredential)).toBe("the-one-before-0123456789");
    const empty = store();
    await expect(registry.execute("repository.updates.connect", { token }, { credentials: empty, runUnit, progress: () => {} })).rejects.toThrow();
    expect(empty.values.size).toBe(0);
    runUnit.runTask.mockResolvedValue({ ok: true, login: "alex", expiresOn: "2027-12-30T00:00:00.000Z" });
    const lines = [];
    const answer = await registry.execute("repository.updates.connect", { token }, { credentials, runUnit, progress: (line) => lines.push(line) });
    expect(answer).toEqual({ saved: true, login: "alex", expiresOn: "2027-12-30T00:00:00.000Z" });
    expect(credentials.values.get(writerCredential)).toBe(token);
    expect(JSON.stringify([answer, lines])).not.toContain(token);
    // The page asks which tokens there are, and gets no value of any.
    const listed = await registry.execute("audit.tokens.inspect", {}, { credentials });
    expect(listed.writer).toEqual({ saved: true, savedAt: "2026-12-30T10:00:00.000Z" });
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(await registry.execute("repository.updates.disconnect", {}, { credentials })).toEqual({ forgotten: true });
    expect(credentials.values.size).toBe(0);
  });

  it("hand the root task what was asked, and nothing else", async () => {
    const runUnit = { runTask: vi.fn(async () => ({ results: [] })) };
    const updates = [{ repository: "example-org/web-shop", number: 41 }];
    await registry.execute("repository.updates.merge", { updates }, { runUnit });
    await registry.execute("repository.updates.setup", { repositories: ["example-org/web-shop"] }, { runUnit });
    await registry.execute("repository.updates.skip", { repository: "example-org/web-shop", number: 41, step: "minor" }, { runUnit });
    expect(runUnit.runTask.mock.calls.map(([task, parameters]) => [task, parameters])).toEqual([["repository.updates.merge", { updates }], ["repository.updates.setup", { repositories: ["example-org/web-shop"] }], ["repository.updates.skip", { repository: "example-org/web-shop", number: 41, step: "minor" }]]);
  });

  it("none can be given to an agent to run without a person", () => {
    const all = registry.list().filter((operation) => operation.id.startsWith("repository.updates."));
    expect(all.length).toBe(5);
    for (const operation of all) expect(grantProblem(registry.get(operation.id), "run"), operation.id).toEqual(expect.any(String));
    // The token itself is never an agent's to hand over, also not with a person's approval.
    expect(grantProblem(registry.get("repository.updates.connect"), "ask")).toContain("secret");
  });
});
