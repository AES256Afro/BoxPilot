import { describe, expect, it, vi } from "vitest";
import { grantProblem } from "../agents/grants.mjs";
import { deployerCredential } from "../website-deployer.mjs";
import { registry } from "./index.mjs";
import { siteLimit } from "./website-updates.mjs";

const token = "cf-made-up-deploy-token-0123456789";
const account = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const site = `worker:${account}:shop-front`;
const at = "2026-12-30T10:00:00.000Z";

describe("the operations on the owner's websites", () => {
  it("are the owner's; saving the token and connecting a Worker are high, and connecting asks for a typed word", () => {
    const tier = (id) => { const { risk, minimumRole } = registry.get(id); return [risk, minimumRole]; };
    expect(["website.updates.connect", "website.updates.disconnect", "website.updates.deploy", "website.builds.connect", "repository.security.enable"].map(tier)).toEqual([["high", "owner"], ["medium", "owner"], ["medium", "owner"], ["high", "owner"], ["high", "owner"]]);
    expect(registry.get("website.builds.connect").confirm({})).toBe("connect");
  });

  it("take a website from the list, and no command, address or path", () => {
    const deploy = (sites) => registry.validate("website.updates.deploy", { sites });
    const workflow = ".github/workflows/deploy.yml";
    for (const fine of [{ site }, { site: `pages:${account}:recipes`, repository: null, workflow: null, asked: null }, { site, repository: "example-org/web-shop", workflow, asked: { what: "rerun", id: "12", at } }]) expect(deploy([fine])).toBeNull();
    for (const wrong of [
      [], [{ site }, { site }], [{ site: "worker:../x:y" }], [{ site: `worker:${account}:a/b` }], [{ site: `zone:${account}:x` }], [{ site, command: "rm" }], [{ site, repository: "example-org/web-shop" }], [{ site, workflow }],
      ...[".github/workflows/release-deploy.yml", ".github/workflows/ci.yml", "deploy.yml", ".github/workflows/../deploy.yml", ".github/workflows/deploy.yml?x"].map((name) => [{ site, repository: "example-org/web-shop", workflow: name }]),
      [{ site, asked: { what: "delete", id: "1", at } }], [{ site, asked: { what: "build", id: "../x", at } }], [{ site, asked: { what: "build", id: "1", at: "soon" } }], [{ site, asked: { what: "build", id: "1", at, more: 1 } }], [null], [site],
      Array.from({ length: siteLimit + 1 }, (_, index) => ({ site: `${site}${index}` })),
    ]) expect(deploy(wrong), JSON.stringify(wrong).slice(0, 120)).toMatch(/must be 1 to/);
    const connect = (more) => registry.validate("website.builds.connect", { sites: [{ site, repository: "example-org/web-shop", folder: "", ...more }] });
    expect(connect({})).toBeNull();
    expect(connect({ folder: "apps/site" })).toBeNull();
    for (const wrong of [{ folder: "../x" }, { folder: "/etc" }, { folder: "a b" }, { folder: null }, { repository: "../user" }, { site: `pages:${account}:recipes` }, { deploy_command: "sh" }]) expect(connect(wrong), JSON.stringify(wrong)).toMatch(/must be 1 to/);
  });

  it("take a fine-grained token for one run, and only names of repositories", () => {
    const enable = (parameters) => registry.validate("repository.security.enable", { token: `github_pat_${"a".repeat(40)}`, repositories: ["example-org/web-shop"], ...parameters });
    expect(enable({})).toBeNull();
    expect(enable({ token: `ghp_${"a".repeat(36)}` })).toMatch(/fine-grained/);
    for (const repositories of [[], ["example-org"], ["example-org/a", "Example-Org/A"], ["example-org/../x"], [1]]) expect(enable({ repositories })).toMatch(/must be 1 to/);
  });

  it("keep a token Cloudflare accepts, and put back the one before when it does not", async () => {
    const values = new Map([[deployerCredential, "the-one-before-0123456789"]]);
    const credentials = { set: async ({ name, value }) => { values.set(name, value); }, remove: async ({ name }) => { values.delete(name); }, read: async (name) => values.get(name) ?? null, listNames: async () => [...values.keys()].map((name) => ({ name, createdAt: at })) };
    const runUnit = { runTask: vi.fn(async () => /** @type {any} */ ({ ok: false, reason: "The token reaches no account" })) };
    const lines = [];
    const save = () => registry.execute("website.updates.connect", { token }, { credentials, runUnit, progress: (line) => lines.push(line) });
    await expect(save()).rejects.toThrow("reaches no account");
    expect(values.get(deployerCredential)).toBe("the-one-before-0123456789");
    values.clear();
    await expect(save()).rejects.toThrow();
    expect(values.size).toBe(0);
    runUnit.runTask.mockResolvedValue({ ok: true, expiresOn: null });
    expect(await save()).toEqual({ saved: true, expiresOn: null });
    expect(JSON.stringify(lines)).not.toContain(token);
    const listed = await registry.execute("audit.tokens.inspect", {}, { credentials });
    expect(listed.deployer).toEqual({ saved: true, savedAt: at });
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(await registry.execute("website.updates.disconnect", {}, { credentials })).toEqual({ forgotten: true });
  });

  it("none can be given to an agent to run without a person", () => {
    for (const id of ["website.updates.connect", "website.updates.disconnect", "website.updates.deploy", "website.builds.connect", "repository.security.enable"]) expect(grantProblem(registry.get(id), "run"), id).toEqual(expect.any(String));
    for (const id of ["website.updates.connect", "repository.security.enable"]) expect(grantProblem(registry.get(id), "ask"), id).toContain("secret");
  });
});
