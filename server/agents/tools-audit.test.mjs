// @vitest-environment node
/**
 * The agents' read of the audit (M117): audit.findings hands a run the last run's open findings as
 * text it can read. It gave an object, which reached the model as "[object Object]" (audit 2026-12-23).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { findingsForAgents } from "../audit.mjs";
import { registry } from "../ops/index.mjs";
import { createToolRunner } from "./tools.mjs";

const finding = {
  key: "k1", source: "cloudflare", check: "ssl-mode", status: "fail", severity: "high", subject: { kind: "zone", name: "shop.example" },
  title: "Cloudflare checks the origin's certificate", problem: "Traffic to the origin is not encrypted", detail: "The mode is Flexible.", fix: { summary: "Set the mode to Full (strict)." },
};
const run = { finishedAt: "2026-12-23T03:10:00.000Z", results: [finding, { ...finding, key: "k2", severity: "low", problem: "HSTS is off", detail: "", fix: null }, { ...finding, key: "k3", status: "pass" }] };
const context = { spec: {}, readRole: "owner", readAs: "person-1" };
const reads = (last) => createToolRunner({ state: {}, store: { listDocuments: () => [] }, registry, audit: { findingsForAgents: (options) => findingsForAgents(last, options) } }).run("audit.findings", {}, context);

let h;
afterEach(async () => { await h?.close(); h = null; });

describe("audit.findings", () => {
  it("gives a line a finding, the most serious first, with what to do", async () => {
    expect(await reads(run)).toBe([
      "The audit of 2026-12-23 03:10 UTC has 1 high, 1 low open:",
      "- high (cloudflare, shop.example): Traffic to the origin is not encrypted. The mode is Flexible. Fix: Set the mode to Full (strict).",
      "- low (cloudflare, shop.example): HSTS is off.",
    ].join("\n"));
    expect(await reads({ ...run, results: [] })).toBe("The audit of 2026-12-23 03:10 UTC found nothing open.");
    expect(await reads(null)).toMatch(/^No audit has run yet/);
  });

  it("reaches the model as those words", async () => {
    h = await createAgentsHarness({ serviceOptions: { audit: { findingsForAgents: (options) => findingsForAgents(run, options) } } });
    await h.enable();
    const agent = h.service.createAgent(h.caller("owner"), { template: "audit-advisor" });
    h.service.startRun(h.caller("owner"), agent.id, { kind: "ask", question: "What should I fix first?" });
    const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    const answer = await h.service.runnerTool(claim.run.id, claim.lease, "audit_findings", {});
    expect(answer).toMatchObject({ ok: true, content: expect.stringContaining("Traffic to the origin is not encrypted") });
    expect(answer.content).not.toContain("[object Object]");
  });

  it("fails, and says so, when a tool gives something that is not text", async () => {
    h = await createAgentsHarness({ serviceOptions: { appGlances: { digest: async () => ({ items: [] }), has: () => true, list: async () => ({ glances: [], liveKnown: true }) } } });
    await h.enable();
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    h.service.startRun(h.caller("owner"), agent.id, { kind: "ask", question: "What is in the BaselineWatch digest?" });
    const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(await h.service.runnerTool(claim.run.id, claim.lease, "baselinewatch_digest", {})).toMatchObject({ ok: false, content: expect.stringMatching(/nothing that can be read as text/) });
  });
});
