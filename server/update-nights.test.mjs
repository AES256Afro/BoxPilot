import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJobService } from "./jobs.mjs";
import { createStateStore } from "./state.mjs";
import { createUpdateNights, nightWords, triesOf, windowOwns } from "./update-nights.mjs";

/*
 * Nights of the update window against the real store and job service. The helper is a fake that
 * holds each operation until the test ends it, and the plan is a list the test changes.
 */

const cleanups = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

const tool = (name, more = {}) => ({ id: `tool:npm:boxpilot:${name}`, kind: "tools", name, where: "Node.js 24", from: "6.0.2", to: "6.0.4", keys: [`tool:npm:boxpilot:${name}@6.0.4`], operationId: "runtime.npm.update", parameters: { target: "boxpilot", name, version: "6.0.4" }, ...more });
const wiki = { id: "app:wiki", kind: "apps", name: "Wiki", where: null, from: "1.0.0", to: "1.0.1", keys: ["app:wiki@1.0.1"], operationId: "app.update", parameters: { id: "wiki", checkpoint: true } };
const node = { id: "node", kind: "node", name: "Node.js 24", where: null, from: "24.24.0", to: "24.25.0", keys: ["node@24.25.0"], operationId: "runtime.node.update", parameters: { version: "24.25.0" }, restarts: true };

async function setup({ plan = [], busy = null, conditions = () => [] } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-nights-"));
  const world = { at: new Date("2026-12-23T20:00:00"), plan, busy, conditions, switch: null, told: [], running: new Map(), nightly: vi.fn(async (_by) => {}) };
  const store = createStateStore({ stateDirectory: directory, now: () => world.at });
  cleanups.push(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "alex", passwordHash: "hash" });
  const helper = { request: vi.fn((operation, parameters) => {
    if (operation === "system.busy.inspect") return world.busy instanceof Error ? Promise.reject(world.busy) : Promise.resolve({ busy: world.busy });
    return new Promise((resolve, reject) => { world.running.set(operation, { parameters, resolve, reject }); });
  }) };
  const jobs = createJobService(store, helper);
  const alerts = { tell: async (notice) => { world.told.push(notice); } };
  const make = () => createUpdateNights({ store, jobs, helper, alerts, now: () => world.at, conditions: () => world.conditions(), repositories: { nightly: world.nightly }, overview: { plan: async () => world.plan, choices: async () => world.plan }, runtimes: { inspect: async () => ({ switch: world.switch }) } });
  const nights = make();
  const clock = (text, day = 24) => { world.at = new Date(`2026-12-${day}T${text}:00`); };
  /** End the operation that runs and wait until its job is written down. */
  const finish = async (operation, error = null) => {
    await vi.waitFor(() => expect(world.running.has(operation)).toBe(true));
    const { resolve, reject } = world.running.get(operation);
    world.running.delete(operation);
    if (error) reject(new Error(error)); else resolve({ updated: true });
    await vi.waitFor(() => expect(store.listActiveJobs()).toEqual([]));
  };
  const started = () => store.listJobs(50).filter((job) => job.state !== "cancelled").map((job) => job.type.slice(3)).reverse();
  expect(nights.change({ enabled: true }, owner.id)).toBeNull();
  return { store, owner, jobs, helper, nights, world, clock, finish, started, make };
}

describe("a night of the update window", () => {
  it("starts nothing before it opens, then one update at a time, and tells the owner once", async () => {
    const { nights, world, clock, finish, started, store, owner } = await setup({ plan: [tool("typescript"), wiki] });
    clock("04:29"); await nights.tick();
    expect(started()).toEqual([]);
    clock("04:30"); await nights.tick();
    clock("04:31"); await nights.tick();
    expect(started()).toEqual(["runtime.npm.update"]);
    expect(nights.status().open.running).toMatchObject({ name: "typescript", from: "6.0.2", to: "6.0.4" });
    const [job] = store.listActiveJobs();
    expect(job.createdBy).toBe(owner.id);
    expect(store.getJob(job.id).steps.map((step) => step.name)).toContain("window");
    expect(windowOwns(store, job.id)).toBe(true);
    await finish("runtime.npm.update");
    world.plan = [wiki];
    clock("04:32"); await nights.tick();
    expect(started()).toEqual(["runtime.npm.update", "app.update"]);
    await finish("app.update");
    world.plan = [];
    clock("04:34"); await nights.tick();
    clock("04:35"); await nights.tick();
    expect(nights.status()).toMatchObject({ open: null, nights: [{ stopped: null, left: [], done: [{ name: "typescript", result: "updated" }, { name: "Wiki", result: "updated" }] }] });
    // The rest of the window is over: the next one is tomorrow's.
    expect(new Date(nights.status().next.startsAt).getDate()).toBe(25);
    expect(world.told).toEqual([expect.objectContaining({ key: "updates.window", title: "2 updates installed", message: expect.stringContaining("typescript 6.0.2 to 6.0.4, Wiki 1.0.0 to 1.0.1") })]);
  });

  it("says nothing of a night with nothing to do", async () => {
    const { nights, world, clock } = await setup();
    clock("04:30"); await nights.tick();
    expect(nights.status().nights).toHaveLength(1);
    expect(world.told).toEqual([]);
  });

  it("goes on after an update that did not hold, keeps why, and stops at the second", async () => {
    const { nights, world, clock, finish, started, store } = await setup({ plan: [wiki, tool("eslint"), tool("typescript")] });
    clock("04:30"); await nights.tick();
    await finish("app.update", "Wiki update failed; the previous image was restored. It did not become healthy");
    clock("04:40"); await nights.tick();
    expect(started()).toEqual(["app.update", "runtime.npm.update"]);
    await finish("runtime.npm.update", "npm answered 500");
    clock("04:50"); await nights.tick();
    const [night] = nights.status().nights;
    expect(night).toMatchObject({ stopped: "Two updates did not hold", left: [{ name: "typescript" }] });
    expect(night.done[0]).toMatchObject({ result: "failed", reason: expect.stringContaining("the previous image was restored") });
    expect(world.told).toEqual([expect.objectContaining({ priority: "high", title: "2 updates did not hold", message: expect.stringMatching(/previous image was restored.*Two updates did not hold, so this was left: typescript/) })]);
    expect(triesOf(store)["app:wiki@1.0.1"].count).toBe(1);
  });

  it("starts nothing that may not fit before the window closes, and says what was left", async () => {
    const { nights, world, clock, started } = await setup({ plan: [wiki] });
    clock("06:05"); await nights.tick();
    expect(started()).toEqual([]);
    expect(nights.status().nights[0].left).toEqual([expect.objectContaining({ name: "Wiki" })]);
    expect(world.told).toEqual([]);
  });
});

describe("other work on the server", () => {
  it("waits for a running job, a person at an approval, and whatever runs outside jobs", async () => {
    const { nights, world, clock, started, store, jobs, owner } = await setup({ plan: [wiki] });
    const waits = async (text) => { clock(text); await nights.tick(); return nights.status().open.waitingFor; };
    const backup = await jobs.createOperationJob("app.backup", { id: "wiki" }, owner.id);
    store.transitionJob(backup.id, "awaiting_approval", "applying");
    expect(await waits("04:30")).toBe(`${backup.title} is running`);
    store.transitionJob(backup.id, "applying", "failed", { error: "stopped" });
    // The dialog of BoxPilot's own update is open on somebody's screen.
    const update = await jobs.createOperationJob("system.update", { tag: "v9.9.9", expectedCommit: "a".repeat(40) }, owner.id);
    expect(await waits("04:31")).toContain(update.title);
    jobs.cancelJob(update.id, owner.id);
    world.busy = "BoxPilot is being upgraded";
    expect(await waits("04:32")).toBe("BoxPilot is being upgraded");
    world.busy = new Error("no socket");
    expect(await waits("04:33")).toContain("does not answer");
    expect(started().filter((type) => type === "app.update")).toEqual([]);
    world.busy = null;
    expect(await waits("04:34")).toBeNull();
    expect(started()).toContain("app.update");
  });

  it("steps back when a job started in the same moment", async () => {
    const { nights, clock, started, store, jobs, owner } = await setup({ plan: [wiki] });
    const create = jobs.createOperationJob;
    jobs.createOperationJob = async (...given) => {
      const job = await create(...given);
      const other = await create("app.backup", { id: "wiki" }, owner.id);
      store.transitionJob(other.id, "awaiting_approval", "applying");
      return job;
    };
    clock("04:30"); await nights.tick();
    expect(started()).toEqual(["app.backup"]);
    expect(nights.status().open).toMatchObject({ running: null, done: [] });
    // It was no try of that version.
    expect(triesOf(store)).toEqual({});
  });

  it("installs nothing while the server is unwell, and tells the same reason one night only", async () => {
    const { nights, world, clock } = await setup({ plan: [wiki], conditions: () => null });
    clock("04:30"); await nights.tick();
    expect(nights.status().open.waitingFor).toContain("just started");
    world.conditions = () => ["hosted.down:blog.example", "storage.root.full"];
    for (const day of [24, 25]) { clock("05:00", day); await nights.tick(); clock("06:31", day); await nights.tick(); }
    expect(nights.status().nights.map((night) => night.stopped)).toEqual(["The system disk is nearly full", "The system disk is nearly full"]);
    expect(world.told).toEqual([expect.objectContaining({ title: "The update window did not run", message: expect.stringContaining("The system disk is nearly full, so this was left: Wiki 1.0.0 to 1.0.1") })]);
  });
});

describe("a restart of BoxPilot in the middle", () => {
  it("goes on where the night stood, with the job that was cut off written down", async () => {
    const { nights, world, clock, started, store, make } = await setup({ plan: [wiki, tool("typescript")] });
    clock("04:30"); await nights.tick();
    await vi.waitFor(() => expect(world.running.has("app.update")).toBe(true));
    store.recoverInterruptedJobs();
    const after = make();
    clock("04:33"); await after.tick();
    expect(after.status().open.done).toEqual([expect.objectContaining({ name: "Wiki", result: "failed", reason: expect.stringContaining("BoxPilot restarted while this job was running") })]);
    expect(started()).toEqual(["app.update", "runtime.npm.update"]);
  });

  it("starts again what had not begun, and counts no try for it", async () => {
    const { nights, world, clock, started, store, make } = await setup({ plan: [wiki] });
    clock("04:30"); await nights.tick();
    await vi.waitFor(() => expect(world.running.has("app.update")).toBe(true));
    store.addJobStep(store.listActiveJobs()[0].id, "queue", "waiting", "Waiting for earlier work");
    store.recoverInterruptedJobs();
    clock("04:33"); await make().tick();
    expect(started()).toEqual(["app.update", "app.update"]);
    expect(triesOf(store)["app:wiki@1.0.1"].count).toBe(1);
  });

  it("waits for the switch of BoxPilot's own Node.js, and never tries one that was put back again", async () => {
    const { nights, world, clock, finish, store } = await setup({ plan: [node] });
    clock("04:30"); await nights.tick();
    world.switch = { state: "staged", from: "24.24.0", to: "24.25.0", reason: null };
    await finish("runtime.node.update");
    // Its job ended, the night did not.
    clock("04:35"); await nights.tick();
    expect(nights.status().open).toMatchObject({ running: { name: "Node.js 24" }, done: [] });
    clock("04:36");
    world.switch = { state: "rolled-back", from: "24.24.0", to: "24.25.0", reason: "the web page did not answer" };
    await nights.tick();
    expect(nights.status().nights[0].done).toEqual([expect.objectContaining({ result: "failed", reason: "BoxPilot stays on Node.js 24.24.0: the web page did not answer" })]);
    expect(triesOf(store)["node@24.25.0"].count).toBeGreaterThanOrEqual(2);
  });
});

describe("whose name it runs in", () => {
  it("stops when that account is no longer an owner, or approvals always ask for the password", async () => {
    const { nights, world, clock, started, store } = await setup({ plan: [wiki] });
    store.setSetting("approvalMode", "always-password");
    expect(nights.status().blocked).toContain("always ask");
    clock("04:30"); await nights.tick();
    expect(started()).toEqual([]);
    expect(world.told[0].message).toContain("Approvals are set to always ask for your password, so this was left: Wiki");
    store.setSetting("approvalMode", "tiered");
    store.setSetting("updateWindow", { ...store.getSetting("updateWindow", null), by: "somebody-gone" });
    clock("04:30", 25); await nights.tick();
    expect(started()).toEqual([]);
    expect(nights.status().nights[0].stopped).toContain("no longer an owner");
  });

  it("ends without a switch that never came", async () => {
    const { nights, world, clock, finish } = await setup({ plan: [node] });
    clock("04:30"); await nights.tick();
    await finish("runtime.node.update");
    world.switch = { state: "staged", from: "24.24.0", to: "24.25.0", reason: null };
    clock("05:29"); await nights.tick();
    expect(nights.status().open.running).not.toBeNull();
    clock("05:31"); await nights.tick();
    expect(nights.status().open?.done ?? nights.status().nights[0].done).toEqual([expect.objectContaining({ result: "failed", reason: expect.stringContaining("no quiet moment") })]);
  });

  it("lets what runs finish when it is turned off, and starts nothing more", async () => {
    const { nights, clock, finish, started, owner } = await setup({ plan: [wiki, tool("typescript")] });
    clock("04:30"); await nights.tick();
    nights.change({ enabled: false }, owner.id);
    clock("04:31"); await nights.tick();
    expect(nights.status().open.running.name).toBe("Wiki");
    await finish("app.update");
    clock("04:32"); await nights.tick();
    expect(started()).toEqual(["app.update"]);
    expect(nights.status()).toMatchObject({ next: null, nights: [{ stopped: "You turned the window off", done: [{ result: "updated" }] }] });
  });

  it("leaves a tool in somebody's home out for who may not read it", async () => {
    const { nights, clock, finish } = await setup({ plan: [tool("cowsay", { id: "tool:pipx:alex:cowsay", where: "pipx, for alex" })] });
    clock("04:30"); await nights.tick();
    await finish("runtime.npm.update");
    clock("04:31"); await nights.tick();
    expect(nights.status().nights[0].done).toHaveLength(1);
    expect(JSON.stringify(nights.status({ people: false }))).not.toContain("cowsay");
    // An operator reads the tool, and not whose job it was.
    const read = nights.status({ people: true, owner: false });
    expect([read.settings.by, read.nights[0].done[0].jobId]).toEqual([null, null]);
  });
});

describe("a run the owner starts", () => {
  const ids = (...items) => items.map((item) => item.id);
  it("installs what was chosen, one after another, outside the window's hours, and tells how it went", async () => {
    const { nights, world, clock, finish, started, store, owner } = await setup({ plan: [tool("typescript"), tool("eslint"), wiki] });
    clock("14:00");
    expect(await nights.run(ids(tool("typescript"), wiki), owner.id)).toBeNull();
    await vi.waitFor(() => expect(started()).toEqual(["runtime.npm.update"]));
    expect(nights.status().run).toMatchObject({ closedAt: null, running: { name: "typescript" }, wanted: [{ name: "typescript" }, { name: "Wiki" }] });
    const [job] = store.listActiveJobs();
    expect([job.createdBy, windowOwns(store, job.id)]).toEqual([owner.id, true]);
    expect(await nights.run(ids(wiki), owner.id)).toMatch(/being installed already/);
    await finish("runtime.npm.update");
    world.plan = [tool("eslint"), wiki];
    await nights.tick();
    await finish("app.update", "it did not become healthy");
    await nights.tick();
    expect(started()).toEqual(["runtime.npm.update", "app.update"]);
    expect(nights.status()).toMatchObject({ open: null, nights: [], run: { closedAt: expect.any(String), stopped: null, left: [], done: [{ name: "typescript", result: "updated" }, { name: "Wiki", result: "failed", reason: expect.stringContaining("did not become healthy") }] } });
    expect(world.told).toEqual([expect.objectContaining({ key: "updates.run", title: "1 update did not hold" })]);
  });

  it("does not install another version than the one that was chosen", async () => {
    const { nights, world, clock, finish, started, owner } = await setup({ plan: [tool("typescript"), wiki] });
    clock("14:00");
    await nights.run(ids(tool("typescript"), wiki), owner.id);
    await vi.waitFor(() => expect(started()).toHaveLength(1));
    world.plan = [{ ...wiki, to: "2.0.0", keys: ["app:wiki@2.0.0"] }];
    await finish("runtime.npm.update");
    await nights.tick(); await nights.tick();
    expect(started()).toEqual(["runtime.npm.update"]);
    expect(nights.status().run).toMatchObject({ closedAt: expect.any(String), done: [{ result: "updated" }, { name: "Wiki", result: "not-started", reason: expect.stringContaining("2.0.0 came out meanwhile") }] });
  });

  it("stops after what is being installed, and names what was left", async () => {
    const { nights, world, clock, finish, started, owner } = await setup({ plan: [tool("typescript"), wiki] });
    clock("14:00");
    await nights.run(ids(tool("typescript"), wiki), owner.id);
    await vi.waitFor(() => expect(started()).toHaveLength(1));
    nights.stopRun();
    expect(nights.status().run.stopping).toBe(true);
    await finish("runtime.npm.update");
    world.plan = [wiki];
    await nights.tick();
    expect(started()).toHaveLength(1);
    expect(nights.status().run).toMatchObject({ stopped: "You stopped it", left: [{ name: "Wiki" }], done: [{ result: "updated" }] });
    // The next run is not stopped by it.
    clock("14:10");
    expect(await nights.run(ids(wiki), owner.id)).toBeNull();
    await vi.waitFor(() => expect(started()).toHaveLength(2));
  });

  it("starts nothing beside an open night, on a server in trouble, or for who is no owner", async () => {
    const { nights, world, clock, owner, started, finish } = await setup({ plan: [wiki] });
    clock("14:00");
    expect(await nights.run([], owner.id)).toBeNull();
    expect(await nights.run(["app:gone"], owner.id)).toMatch(/None of these wait/);
    expect(await nights.run(ids(wiki), "somebody")).toMatch(/owner/);
    world.conditions = () => ["storage.root.full"];
    expect(await nights.run(ids(wiki), owner.id)).toMatch(/nearly full/);
    world.conditions = () => [];
    clock("04:30", 25); await nights.tick();
    expect(await nights.run(ids(wiki), owner.id)).toMatch(/update window is installing/);
    expect(started()).toEqual(["app.update"]);
    await finish("app.update");
  });

  it("holds a night back until it is done", async () => {
    const { nights, world, clock, finish, owner } = await setup({ plan: [wiki] });
    clock("04:29"); await nights.run(ids(wiki), owner.id);
    await vi.waitFor(() => expect(world.running.has("app.update")).toBe(true));
    clock("04:30"); await nights.tick();
    expect(nights.status().open).toBeNull();
    await finish("app.update");
    world.plan = [];
    await nights.tick(); await nights.tick();
    expect(nights.status().nights).toHaveLength(1);
  });
});

describe("the repositories", () => {
  it("are given their patches once, as the window opens, once that kind is ticked", async () => {
    const { nights, world, clock, owner } = await setup();
    clock("04:30", 22); await nights.tick();
    expect(world.nightly).not.toHaveBeenCalled();
    nights.change({ kinds: ["security", "tools", "apps", "node", "repositories"] }, owner.id);
    clock("04:30"); await nights.tick(); await nights.tick();
    expect(world.nightly.mock.calls).toEqual([[owner.id]]);
    nights.change({ kinds: ["apps"] }, owner.id);
    clock("04:30", 25); await nights.tick();
    expect(world.nightly).toHaveBeenCalledTimes(1);
  });
});

describe("the summary", () => {
  it("counts packages, and shortens a long list", () => {
    const done = [{ name: "Ubuntu's security updates", count: 1, result: "updated" }, ...Array.from({ length: 9 }, (_, index) => ({ name: `tool${index}`, from: "1.0.0", to: "1.0.1", result: "updated" }))];
    expect(nightWords({ done, left: [], stopped: null })).toMatchObject({ title: "10 updates installed", message: expect.stringMatching(/security updates \(1 package\), .* and 2 more\.$/) });
    expect(nightWords({ done: [], left: [], stopped: null })).toBeNull();
  });
});
