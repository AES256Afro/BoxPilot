/**
 * An agent that proposes is told the parameters of the operations on its list (audit 2026-12-03,
 * M108). Four templates have no docs.search, and a small model that guessed `app` for `id` twice
 * ran into the proposal cap with nothing on a card.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { registry } from "../ops/index.mjs";

let h;
beforeEach(async () => { h = await createAgentsHarness(); });
afterEach(async () => { await h.close(); });

const proposeTool = (body) => body.tools?.find((tool) => tool.function.name === "plan_propose")?.function;

describe("plan.propose for an agent with a list of operations", () => {
  it("names each operation with its parameters, enums written out and optional ones marked", async () => {
    h.enable();
    const agent = h.service.createAgent(h.caller("owner"), { template: "pihole-watcher" });
    let seen = null;
    h.fake.state.script = (body) => { seen ??= proposeTool(body); return { content: "Nothing to do." }; };
    h.service.startRun(h.caller("owner"), agent.id, { kind: "ask", question: "Should I restart Pi-hole?" });
    await h.runNext();
    expect(seen?.description).toContain("app.action(id: string, action: start|stop|restart|pause|unpause)");
    expect(seen?.description).toMatch(/app\.update\(id: string, checkpoint\?: boolean, devices\?: array or null, image\?: string\)/);
  });

  it("keeps a refused proposal from spending the run's cap, and the refusal names the parameters it takes", async () => {
    h.enable();
    const agent = h.service.createAgent(h.caller("owner"), { template: "pihole-watcher" });
    const wrong = (key) => ({ operationId: "app.action", parameters: { [key]: "pi-hole", action: "restart" } });
    const right = { operationId: "app.action", parameters: { id: "pi-hole", action: "restart" } };
    // Different each time: the loop answers a repeated identical call without running it again.
    const tries = [wrong("app"), wrong("name"), wrong("appId"), right];
    let turn = 0;
    h.fake.state.script = (body) => (!proposeTool(body) ? { content: "{}" } : turn < tries.length
      ? { toolCalls: [{ name: "plan_propose", arguments: { title: "Restart Pi-hole", reason: "It stopped answering.", steps: [tries[turn++]] } }] }
      : { content: "Proposed a restart." });
    h.service.startRun(h.caller("owner"), agent.id, { kind: "ask", question: "Pi-hole stopped answering. Fix it?" });
    const run = await h.runNext();
    const proposals = run.steps.filter((step) => step.kind === "proposal");
    expect(proposals.map((step) => step.state)).toEqual(["refused", "refused", "refused", "done"]);
    expect(proposals[0].output).toMatch(/does not accept parameter "app"; it takes "id", "action"/);
    expect(h.service.listProposals(h.caller("owner")).filter((entry) => entry.kind === "plan")).toHaveLength(1);
  });
});

describe("validateParameters", () => {
  it("names the accepted parameters when it refuses an unknown one", () => {
    expect(registry.validate("app.action", { name: "pi-hole", action: "restart" })).toMatch(/does not accept parameter "name"; it takes "id", "action"/);
  });
});
