/**
 * An asked run is told the asker's role (Stage 3 U2.1, 2026-12-03): Tech Support says who may make a
 * change, and could not tell a viewer from the owner. Only the role reaches the model, never who.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";

let h;
beforeEach(async () => { h = await createAgentsHarness(); });
afterEach(async () => { await h.close(); });

const askedAs = async (role) => {
  h.enable();
  const agent = h.service.createAgent(h.caller("owner"), { template: "it-support" });
  const seen = [];
  h.fake.state.script = (body) => { seen.push(body.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n")); return { content: "Restart it from Apps." }; };
  h.service.startRun(h.caller(role), agent.id, { kind: "ask", question: "Jellyfin will not load." });
  await h.runNext();
  return seen.join("\n");
};

describe("who is asking", () => {
  it("tells the run a viewer is asking, by role alone", async () => {
    const text = await askedAs("viewer");
    expect(text).toContain("The person asking is a viewer: they may read BoxPilot's pages and change nothing.");
    expect(text).not.toContain(h.caller("viewer").id);
  });

  it("tells it the owner is asking when the owner asks", async () => {
    const text = await askedAs("owner");
    expect(text).toContain("The person asking is the owner");
    expect(text).not.toContain("is a viewer");
  });
});
