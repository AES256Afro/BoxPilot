import { afterEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { operatorRaisedAgents } from "./agent-admin.mjs";

/*
 * Where an agent's data goes is the owner's to choose (M72), like its leave to carry out operations:
 * an operator could point an agent of their own at Claude, as-is, with the owner's documents, and
 * every operator-gated read its tools made would leave the box unredacted.
 */

let h;
afterEach(async () => { await h?.close(); h = null; });

const forbidden = { status: 403, code: "forbidden", message: expect.stringMatching(/Only the owner chooses where an agent's data goes/) };

describe("an agent's model settings", () => {
  it("are raised only by the owner, on making, editing, rolling back and importing", async () => {
    h = await createAgentsHarness();
    const operator = h.caller("operator");
    const made = h.service.createAgent(operator, { template: "server-keeper" });
    expect(made.spec.model).toMatchObject({ route: "local", dataPolicy: "redacted", claudeReadsDocuments: false, claudeForViewers: false });
    const raises = [{ route: "auto" }, { route: "claude" }, { dataPolicy: "as-is" }, { claudeReadsDocuments: true }, { claudeForViewers: true }];
    for (const raise of raises) {
      const spec = { ...made.spec, model: { ...made.spec.model, ...raise } };
      expect(() => h.service.updateAgent(operator, made.id, { spec }), JSON.stringify(raise)).toThrow(expect.objectContaining(forbidden));
      expect(() => h.service.createAgent(operator, { spec: { ...spec, name: "Another keeper" } }), JSON.stringify(raise)).toThrow(expect.objectContaining(forbidden));
    }
    expect(h.service.getAgent(h.caller("owner"), made.id).spec.model.route).toBe("local");

    // The owner may; an operator then edits something else and the owner's choice stands.
    const owned = h.service.updateAgent(h.caller("owner"), made.id, { spec: { ...made.spec, model: { ...made.spec.model, route: "claude", dataPolicy: "as-is", claudeReadsDocuments: true } } });
    const edited = h.service.updateAgent(operator, made.id, { spec: { ...owned.spec, description: "Keeps the server tidy, every morning" } });
    expect(edited.spec.model).toMatchObject({ route: "claude", dataPolicy: "as-is", claudeReadsDocuments: true });
    // And lowers any of it.
    const lowered = h.service.updateAgent(operator, made.id, { spec: { ...edited.spec, model: { ...edited.spec.model, route: "auto", dataPolicy: "redacted" } } });
    expect(lowered.spec.model).toMatchObject({ route: "auto", dataPolicy: "redacted", claudeReadsDocuments: true });
    // Rolling back to the owner's version raises it again: the owner's to do.
    expect(() => h.service.rollbackAgent(operator, made.id, { version: owned.version })).toThrow(expect.objectContaining(forbidden));

    // A file says nothing a person could not: an operator's import that sends data to Claude is refused.
    const definition = h.service.exportAgent(h.caller("owner"), made.id);
    const imported = { ...definition, spec: { ...definition.spec, name: "Imported keeper", model: { ...definition.spec.model, route: "claude" } } };
    expect(() => h.service.importAgent(operator, { definition: imported })).toThrow(expect.objectContaining(forbidden));
    expect(h.service.importAgent(h.caller("owner"), { definition: imported }).spec.model.route).toBe("claude");
  });

  it("lets an operator keep what BoxPilot gives a new agent once Claude is connected", async () => {
    h = await createAgentsHarness({ serviceOptions: { cloud: { settings: () => ({ connected: true }) } } });
    const operator = h.caller("operator");
    const made = h.service.createAgent(operator, { template: "server-keeper" });
    expect(made.spec.model.route).toBe("auto");
    expect(() => h.service.createAgent(operator, { spec: { ...made.spec, name: "Always Claude", model: { ...made.spec.model, route: "claude" } } })).toThrow(expect.objectContaining(forbidden));
  });
});

/*
 * Audit S17: raises an operator made before 1.255.0 outlived checkModel, which lets a value left as
 * it was stand. Repair lists them and the owner lowers just those fields.
 */
describe("model settings an operator raised before 1.255.0", () => {
  /** What 1.254.0 let an operator save: the raise written straight to the store, in their name. */
  function raiseAsOperatorBefore(agent, operatorId, model) {
    const spec = { ...agent.spec, model: { ...agent.spec.model, ...model } };
    h.store.addVersion(agent.id, { spec, note: null, createdBy: operatorId, nextRunAt: null });
    return h.store.getAgent(agent.id);
  }

  it("are listed with who raised them, and lowered by the owner alone, leaving the rest", async () => {
    h = await createAgentsHarness();
    const operator = h.caller("operator");
    const owner = h.caller("owner");
    const made = h.service.createAgent(operator, { template: "server-keeper" });
    expect(h.service.agentsRaisedByOperators()).toEqual([]);

    raiseAsOperatorBefore(made, operator.id, { route: "claude", dataPolicy: "as-is", claudeReadsDocuments: true });
    // The operator's later edits keep the raise, as checkModel allows: it is still theirs.
    const edited = h.service.updateAgent(operator, made.id, { spec: { ...h.store.getAgent(made.id).spec, purpose: "Keeps the server tidy, every morning" } });
    expect(edited.spec.model).toMatchObject({ route: "claude", dataPolicy: "as-is", claudeReadsDocuments: true });
    expect(h.service.agentsRaisedByOperators()).toEqual([{ agentId: made.id, name: made.spec.name, fields: ["route", "dataPolicy", "claudeReadsDocuments"], raisedBy: "operator" }]);

    expect(() => h.service.lowerRaisedModel(operator, made.id)).toThrow(expect.objectContaining(forbidden));
    const lowered = h.service.lowerRaisedModel(owner, made.id);
    expect(lowered.lowered).toEqual(["route", "dataPolicy", "claudeReadsDocuments"]);
    expect(lowered.spec.model).toMatchObject({ route: "local", dataPolicy: "redacted", claudeReadsDocuments: false, claudeForViewers: false });
    expect(lowered.spec.purpose).toBe("Keeps the server tidy, every morning");
    expect(h.store.getVersion(made.id, lowered.version)).toMatchObject({ note: "Lowered: only the owner chooses where an agent's data goes", createdBy: owner.id });
    expect(h.service.agentsRaisedByOperators()).toEqual([]);
    // Nothing left to lower: no new version.
    expect(h.service.lowerRaisedModel(owner, made.id)).toMatchObject({ unchanged: true, version: lowered.version });
  });

  it("leave alone what the owner set, even when an operator edited the agent since", async () => {
    h = await createAgentsHarness();
    const operator = h.caller("operator");
    const made = h.service.createAgent(operator, { template: "server-keeper" });
    const owned = h.service.updateAgent(h.caller("owner"), made.id, { spec: { ...made.spec, model: { ...made.spec.model, route: "claude", dataPolicy: "as-is" } } });
    // Only the documents switch is the operator's.
    raiseAsOperatorBefore(h.store.getAgent(made.id), operator.id, { claudeReadsDocuments: true });
    h.service.updateAgent(operator, made.id, { spec: { ...h.store.getAgent(made.id).spec, purpose: "Edited again" } });
    expect(h.service.agentsRaisedByOperators()).toEqual([{ agentId: made.id, name: owned.spec.name, fields: ["claudeReadsDocuments"], raisedBy: "operator" }]);
    const lowered = h.service.lowerRaisedModel(h.caller("owner"), made.id);
    expect(lowered.spec.model).toMatchObject({ route: "claude", dataPolicy: "as-is", claudeReadsDocuments: false });
  });

  it("does not count auto, which BoxPilot gives a new agent once Claude is connected, nor a version BoxPilot made", () => {
    const versions = {
      a: [{ spec: { model: { route: "auto" } }, createdBy: "op" }],
      b: [{ spec: { model: { route: "local" } }, createdBy: "op" }, { spec: { model: { route: "claude" } }, createdBy: null }],
      c: [{ spec: { model: { route: "claude" } }, createdBy: "gone" }],
    };
    const agents = Object.entries(versions).map(([id, list]) => ({ id, name: id, version: list.length, spec: list.at(-1).spec }));
    const found = operatorRaisedAgents({ agents, versionOf: (id, version) => versions[id][version - 1] ?? null, accountOf: (id) => (id === "op" ? { username: "op", role: "operator" } : null) });
    // An account BoxPilot no longer knows is not the owner.
    expect(found).toEqual([{ agentId: "c", name: "c", fields: ["route"], raisedBy: "gone" }]);
  });

  // Review of M103: the owner saving the agent since, with Claude still chosen, has made it theirs.
  it("does not name an operator once the owner has saved the agent with the same choice", () => {
    const accountOf = (id) => ({ op: { username: "op", role: "operator" }, me: { username: "me", role: "owner" } })[id] ?? null;
    const versions = {
      kept: [{ spec: { model: { route: "claude" } }, createdBy: "op" }, { spec: { model: { route: "claude" } }, createdBy: "me" }],
      edited: [{ spec: { model: { route: "claude" } }, createdBy: "op" }, { spec: { model: { route: "claude" } }, createdBy: "op" }],
    };
    const agents = Object.entries(versions).map(([id, list]) => ({ id, name: id, version: list.length, spec: list.at(-1).spec }));
    expect(operatorRaisedAgents({ agents, versionOf: (id, version) => versions[id][version - 1] ?? null, accountOf }).map((entry) => entry.agentId)).toEqual(["edited"]);
  });
});
