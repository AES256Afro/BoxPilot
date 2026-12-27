/**
 * What a plan is held to before it is a card (audit 2026-12-23). On the owner's server a plan to
 * replace a failing drive was saved as its one valid step, erasing it; three cards named an app or
 * a service that was not there; and "Replace failing USB drive" was the title over a format. And
 * (audit 2026-12-27) a card called "Backup" of a drive ran backup.sync, which copies no such drive.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { registry } from "../ops/index.mjs";
import { checkPlan } from "./card-checks.mjs";

const here = { apps: ["pi-hole", "jellyfin"], units: ["docker.service", "smartd.service"] };
const check = (steps, options = {}) => checkPlan(steps, { registry, role: "owner", allowed: "*", asked: true, here, ...options });
const ids = (steps) => steps.map((step) => step.operationId);
const format = { operationId: "storage.format", parameters: { device: "/dev/sdb" } };
const restart = (id) => ({ operationId: "app.action", parameters: { id, action: "restart" } });

describe("a plan with a step that cannot be proposed", () => {
  it("ends before that step: a backup left out never leaves the update standing alone", async () => {
    const { steps, dropped } = await check([{ operationId: "app.backup", parameters: { app: "jellyfin" } }, { operationId: "app.update", parameters: { id: "jellyfin" } }]);
    expect(steps).toEqual([]);
    expect(dropped.map((entry) => [entry.index, entry.operationId])).toEqual([[0, "app.backup"], [1, "app.update"]]);
    expect(dropped[1].reason).toBe("it comes after step 1, which was left out");
  });

  it("keeps the steps before it, and says each one left out by its own number", async () => {
    const { steps, dropped } = await check([{ operationId: "apt.refresh" }, { operationId: "storage.replace" }, format]);
    expect(ids(steps)).toEqual(["apt.refresh"]);
    expect(dropped).toEqual([
      { index: 1, operationId: "storage.replace", reason: "BoxPilot has no operation called storage.replace" },
      { index: 2, operationId: "storage.format", reason: "it comes after step 2, which was left out" },
    ]);
  });

  it("holds for a step outside the agent's list, and not for one said twice", async () => {
    const outside = await check([restart("jellyfin"), { operationId: "apt.refresh" }, restart("pi-hole")], { allowed: ["app.action"] });
    expect(outside.steps.map((step) => step.parameters.id)).toEqual(["jellyfin"]);
    expect(outside.dropped.map((entry) => entry.index)).toEqual([1, 2]);
    const twice = await check([restart("jellyfin"), restart("jellyfin"), restart("pi-hole")]);
    expect(twice.steps.map((step) => step.parameters.id)).toEqual(["jellyfin", "pi-hole"]);
    expect(twice.dropped).toEqual([{ index: 1, operationId: "app.action", reason: "It repeats step 1" }]);
  });

  it("is refused whole when there are no steps, or none that is one", async () => {
    for (const steps of [undefined, null, [], "restart", [null], [7]]) expect((await check(steps)).steps).toEqual([]);
  });
});

describe("a step's app or service", () => {
  it("is read as the app when the model gives its container's name", async () => {
    expect((await check([restart("bp-pi-hole")])).steps[0].parameters).toEqual({ id: "pi-hole", action: "restart" });
  });

  it("must be here: an app not installed, or a unit there is none of, is left out with what is", async () => {
    expect((await check([restart("nextcloud")])).dropped[0].reason).toBe('no app called "nextcloud" is installed here; the installed apps are pi-hole, jellyfin');
    expect((await check([restart("nextcloud")], { here: { ...here, nameable: ["jellyfin"] } })).dropped[0].reason).toMatch(/installed apps are jellyfin$/);
    const unit = (name) => ({ operationId: "service.action", parameters: { unit: name, action: "restart" } });
    expect((await check([unit("bp-jellyfin.service")])).dropped[0].reason).toMatch(/jellyfin is a BoxPilot app, which app\.action restarts with the id "jellyfin"/);
    expect((await check([unit("made-up.service")])).dropped[0].reason).toBe("this server has no service called made-up.service");
    expect(ids((await check([unit("smartd.service")])).steps)).toEqual(["service.action"]);
  });

  it("is not held against a list that could not be read, nor an install against the apps already here", async () => {
    expect((await check([restart("nextcloud")], { here: { apps: null, units: null } })).steps).toHaveLength(1);
    expect(ids((await check([{ operationId: "app.install", parameters: { id: "nextcloud" } }])).steps)).toEqual(["app.install"]);
  });

  it("may be an app that an earlier step of the plan installs, not one a later step does", async () => {
    const install = { operationId: "app.install", parameters: { id: "nextcloud" } };
    expect(ids((await check([install, restart("nextcloud")])).steps)).toEqual(["app.install", "app.action"]);
    expect((await check([restart("nextcloud"), install])).dropped[0].reason).toMatch(/no app called "nextcloud" is installed here/);
  });
});

describe("a step that takes a typed confirmation", () => {
  it("is proposed only when a person asked", async () => {
    const unasked = await check([format], { asked: false });
    expect(unasked.steps).toEqual([]);
    expect(unasked.dropped[0].reason).toMatch(/^Erase and format a disk takes a typed confirmation, so it is proposed only when a person asks/);
    expect((await check([format])).title).toBe("Erase and format a disk: /dev/sdb");
  });
});

describe("a card's title", () => {
  const titleOf = async (steps, options) => (await check(steps, options)).title;

  it("is what its steps do, with what they do it to", async () => {
    expect(await titleOf([{ operationId: "backup.sync" }])).toBe(registry.get("backup.sync").title);
    expect(await titleOf([restart("jellyfin")])).toBe("Restart jellyfin");
    expect(await titleOf([{ operationId: "app.update", parameters: { id: "jellyfin" } }])).toBe(`${registry.get("app.update").title}: jellyfin`);
    expect(await titleOf([{ operationId: "storage.copy-drive", parameters: { from: "media", to: "spare" } }])).toBe("Copy a drive to another drive: media to spare");
    expect(await titleOf([{ operationId: "firewall.set", parameters: { enabled: false } }])).toBe(`${registry.get("firewall.set").title}: off`);
  });

  it("names the steps in order, counts them past three, and leaves out one that did not stand", async () => {
    expect(await titleOf([restart("jellyfin"), restart("pi-hole")])).toBe("Restart jellyfin; then Restart pi-hole");
    const stop = (id) => ({ operationId: "app.action", parameters: { id, action: "stop" } });
    expect(await titleOf([stop("jellyfin"), stop("pi-hole"), restart("jellyfin"), restart("pi-hole")])).toBe("Stop jellyfin; then Stop pi-hole; then 2 more steps");
    expect(await titleOf([restart("jellyfin"), { operationId: "storage.replace" }])).toBe("Restart jellyfin");
    expect(await titleOf([{ operationId: "storage.replace" }])).toBe("");
  });
});

describe("an app the owner stopped", () => {
  const stopped = { ...here, stopped: { jellyfin: { at: "2026-09-28T10:00:00.000Z" } } };

  it("is not started or restarted unless a person asks", async () => {
    const start = { operationId: "app.action", parameters: { id: "jellyfin", action: "start" } };
    for (const step of [start, restart("bp-jellyfin")]) {
      const unasked = await check([step], { asked: false, here: stopped });
      expect(unasked.steps).toEqual([]);
      expect(unasked.dropped[0].reason).toBe("the owner stopped jellyfin on 2026-09-28, so it is started only when a person asks; it is not a fault");
    }
    expect((await check([start], { here: stopped })).steps).toHaveLength(1);
    expect((await check([restart("pi-hole")], { asked: false, here: stopped })).steps).toHaveLength(1);
  });
});

describe("in the service", () => {
  let h;
  beforeEach(async () => { h = await createAgentsHarness(); h.enable(); });
  afterEach(async () => { await h.close(); });
  const proposing = (steps) => { h.fake.state.script = (body) => (body.messages.some((message) => message.role === "tool") ? { content: "Said [T1]." } : { toolCalls: [{ name: "plan_propose", arguments: { title: "Replace failing drive", reason: "It has errors", steps } }] }); };
  const plans = () => h.store.listProposals().filter((proposal) => proposal.kind === "plan");
  const owner = () => h.caller("owner");

  it("a scheduled run cannot leave a card that erases a disk; the owner asking for it gets one that says so", async () => {
    const agent = h.service.createAgent(owner(), { template: "server-keeper" });
    const everything = { ...agent.spec, allow: { ...agent.spec.allow, operations: "*" } };
    h.service.updateAgent(owner(), agent.id, { spec: everything });
    proposing([{ operationId: "storage.replace" }, format]);
    h.store.setNextRun(agent.id, h.now().toISOString());
    h.service.startRun(owner(), agent.id, { kind: "ask", question: "What about the drive?" });
    const refused = await h.runNext();
    expect(refused.steps.find((step) => step.kind === "proposal")).toMatchObject({ state: "refused", output: expect.stringMatching(/step 1 \(storage\.replace\).*step 2 \(storage\.format\): it comes after step 1/) });
    expect(plans()).toEqual([]);
    proposing([format]);
    h.service.startRun(owner(), agent.id, { kind: "ask", question: "Erase sdb, please." });
    await h.runNext();
    expect(plans()).toEqual([expect.objectContaining({ title: "Erase and format a disk: /dev/sdb", reason: "Replace failing drive: It has errors" })]);
  });
});
