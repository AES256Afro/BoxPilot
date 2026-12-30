import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJobService } from "./jobs.mjs";
import { createRepositoryRun, repositoryRunOwns, runWords } from "./repository-run.mjs";
import { createStateStore } from "./state.mjs";

/* Runs over the repositories against the real store and job service; the helper answers each round as the test says. */

const cleanups = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

const shop = "example-org/web-shop";
const pull = (number, more = {}) => ({ repository: shop, number, title: `Bump thing${number}`, url: `https://github.com/${shop}/pull/${number}`, package: `thing${number}`, from: "1.0.0", to: "1.0.1", count: 1, step: "patch", checks: "passing", ...more });

async function setup({ waiting = [pull(1), pull(2)], answer = (updates) => updates.map((update) => ({ ...update, state: "merged", reason: null, asked: null, url: null })), deploys = (sites) => sites.map((entry) => ({ ...entry, state: "done", reason: null, asked: null, url: null })) } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-repositories-"));
  const world = { at: new Date("2026-12-30T10:00:00.000Z"), waiting, answer, deploys, token: true, cloudflare: true, told: [], rounds: [], hold: null };
  const store = createStateStore({ stateDirectory: directory, now: () => world.at });
  cleanups.push(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "alex", passwordHash: "hash" });
  const helper = { request: vi.fn(async (operation, parameters) => {
    world.rounds.push([operation, structuredClone(parameters)]);
    if (world.hold) await world.hold;
    if (operation === "repository.updates.setup") return { results: parameters.repositories.map((repository, index) => ({ repository, number: 70 + index, url: `https://github.com/${repository}/pull/${70 + index}`, done: false, reason: null })) };
    if (operation === "website.updates.deploy") return { results: world.deploys(parameters.sites) };
    return { results: world.answer(parameters.updates) };
  }) };
  let run;
  const jobs = createJobService(store, helper, { operationRecordHooks: { "repository.updates.merge": (job, result) => run.record(job, result), "repository.updates.setup": (job, result) => run.record(job, result), "website.updates.deploy": (job, result) => run.record(job, result) } });
  const sources = { waiting: () => world.waiting, settled: vi.fn((_results) => {}), read: vi.fn(async () => {}), maySet: (name) => name === shop, writer: async () => world.token, deployer: async () => world.cloudflare, site: (id) => places[id] ?? null, sitesDeployed: vi.fn((_ids) => {}) };
  run = createRepositoryRun({ store, jobs, sources, alerts: { tell: async (notice) => { world.told.push(notice); } }, now: () => world.at });
  const quiet = () => vi.waitFor(() => expect(store.listActiveJobs()).toEqual([]));
  const later = async (count) => { world.at = new Date(world.at.getTime() + count * 60_000); await run.tick(); await quiet(); };
  return { store, owner, jobs, run, sources, world, quiet, later };
}
const cf = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const [front, blog, byHand] = [`worker:${cf}:shop-front`, `worker:${cf}:blog-api`, `worker:${cf}:old`];
const places = { [front]: { site: front, name: "shop.example", repository: shop, way: "build", workflow: null }, [blog]: { site: blog, name: "blog.example", repository: "example-org/blog", way: "workflow", workflow: ".github/workflows/deploy.yml" }, [byHand]: { site: byHand, name: "old.example", repository: null, way: null, workflow: null } };
const both = [{ repository: shop, number: 1 }, { repository: shop, number: 2 }];

describe("a run over the repositories", () => {
  it("merges what it can in one round, reads the repositories again, and tells the owner once", async () => {
    const { run, owner, quiet, later, world, sources, store } = await setup();
    expect(await run.begin({ updates: both, by: owner.id })).toBeNull();
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    expect(world.rounds[0]).toEqual(["repository.updates.merge", { updates: both.map((update) => ({ ...update, unchecked: false, anyway: false, asked: null })) }]);
    expect(store.listJobs(5)[0]).toMatchObject({ type: "op:repository.updates.merge", createdBy: owner.id, state: "completed" });
    expect(sources.settled).toHaveBeenCalledWith([expect.objectContaining({ number: 1 }), expect.objectContaining({ number: 2 })]);
    await later(0);
    expect(run.status()).toMatchObject({ open: false, stopped: null, items: [{ number: 1, state: "merged" }, { number: 2, state: "merged" }] });
    expect(sources.read).toHaveBeenCalledTimes(1);
    expect(world.told).toEqual([expect.objectContaining({ key: "repositories.update", title: "2 updates merged in your repositories", message: expect.stringContaining("thing1 1.0.1") })]);
    await later(5);
    expect(world.rounds).toHaveLength(1);
  });

  it("asks again with longer waits for what still waits, and hands back what was asked before", async () => {
    const asked = { what: "checks", sha: "a".repeat(40), at: "2026-12-30T10:00:00.000Z" };
    const { run, owner, quiet, later, world } = await setup({ answer: (updates) => updates.map((update) => (update.number === 1 ? { ...update, state: "merged", asked: null } : { ...update, state: "waiting", reason: "Its failed checks run again", asked })) });
    await run.begin({ updates: both, by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    await later(0);
    expect(world.rounds).toHaveLength(1);
    await later(1);
    expect(world.rounds[1][1]).toEqual({ updates: [{ repository: shop, number: 2, unchecked: false, anyway: false, asked }] });
    await later(1);
    expect(world.rounds).toHaveLength(2);
    await later(1);
    expect(world.rounds).toHaveLength(3);
    world.answer = (updates) => updates.map((update) => ({ ...update, state: "failing", reason: 'build stops at "npm test"' }));
    await later(3);
    await later(0);
    expect(run.status()).toMatchObject({ open: false, items: [{ state: "merged" }, { state: "failing", reason: 'build stops at "npm test"' }] });
    expect(world.told[0].message).toContain('build stops at "npm test"');
  });

  it("gives up after six hours, and says what is left", async () => {
    const { run, owner, quiet, later, world } = await setup({ waiting: [pull(1)], answer: (updates) => updates.map((update) => ({ ...update, state: "waiting", reason: "Its checks run" })) });
    await run.begin({ updates: [both[0]], by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    for (let index = 0; index < 20; index += 1) await later(30);
    expect(run.status()).toMatchObject({ open: false, stopped: null, items: [{ state: "waiting" }] });
    expect(world.rounds.length).toBeLessThan(16);
    expect(world.told[0]).toMatchObject({ title: "1 repository update not merged", message: expect.stringContaining("Still waiting after six hours") });
  });

  it("sets repositories up first, then merges the pull requests that came of it", async () => {
    const { run, owner, quiet, later, world } = await setup();
    await run.begin({ setup: [shop], by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    await later(0);
    expect(world.rounds.map(([operation]) => operation)).toEqual(["repository.updates.setup", "repository.updates.merge"]);
    expect(world.rounds[1][1].updates).toEqual([{ repository: shop, number: 70, unchecked: true, anyway: false, asked: null }]);
    await later(0);
    expect(run.status()).toMatchObject({ open: false, setup: [{ name: shop, state: "done", number: 70 }], items: [{ number: 70, state: "merged" }] });
  });

  it("adds what is chosen while it runs, and keeps where the others stand", async () => {
    const { run, owner, quiet, world } = await setup({ answer: (updates) => updates.map((update) => ({ ...update, state: "waiting", reason: "Its checks run" })) });
    await run.begin({ updates: [both[0]], by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    await run.begin({ updates: [both[1]], by: owner.id });
    expect(run.status().items.map((item) => [item.number, item.reason])).toEqual([[1, "Its checks run"], [2, null]]);
  });
});

describe("websites in a run", () => {
  it("are deployed after their repository's updates are merged, and shown as deployed at once", async () => {
    const { run, owner, quiet, later, world, sources } = await setup();
    expect(await run.begin({ updates: both, sites: [front, blog], by: owner.id })).toBeNull();
    await vi.waitFor(() => expect(world.rounds.length).toBeGreaterThan(0));
    await quiet();
    await later(0);
    await later(0);
    await later(0);
    const deployed = world.rounds.filter(([operation]) => operation === "website.updates.deploy");
    expect(deployed.flatMap(([, { sites }]) => sites)).toEqual(expect.arrayContaining([{ site: front, repository: null, workflow: null, asked: null }, { site: blog, repository: "example-org/blog", workflow: ".github/workflows/deploy.yml", asked: null }]));
    const order = world.rounds.map(([operation, { sites = [] }]) => (operation === "repository.updates.merge" ? "merge" : sites.some((entry) => entry.site === front) ? "front" : "other"));
    expect(order.indexOf("merge")).toBeLessThan(order.indexOf("front"));
    expect(sources.sitesDeployed.mock.calls.flatMap(([ids]) => ids).sort()).toEqual([blog, front]);
    expect(run.status()).toMatchObject({ open: false, sites: [{ name: "shop.example", state: "done" }, { name: "blog.example", state: "done" }] });
    expect(world.told).toEqual([expect.objectContaining({ title: "2 updates merged in your repositories", message: expect.stringMatching(/Deployed: shop\.example, blog\.example/) })]);
  });

  it("do not wait more than an hour for an update that hangs, and ask how a started build stands", async () => {
    const asked = { what: "build", id: "77777777-7777-7777-7777-777777777777", at: "2026-12-30T11:05:00.000Z" };
    const { run, owner, quiet, later, world } = await setup({ waiting: [pull(1)], answer: (updates) => updates.map((update) => ({ ...update, state: "waiting", reason: "Its checks run" })), deploys: (sites) => sites.map((entry) => (entry.asked ? { ...entry, state: "failing", reason: "Cloudflare's build ended with \"failure\"" } : { ...entry, state: "waiting", reason: "Cloudflare builds it", asked })) });
    await run.begin({ updates: [both[0]], sites: [front], by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    for (let index = 0; index < 10; index += 1) await later(5);
    expect(world.rounds.every(([operation]) => operation === "repository.updates.merge")).toBe(true);
    for (let index = 0; index < 14; index += 1) await later(10);
    const deploys = world.rounds.filter(([operation]) => operation === "website.updates.deploy");
    expect(deploys.map(([, { sites }]) => sites[0].asked)).toEqual([null, asked]);
    expect(run.status().sites).toEqual([expect.objectContaining({ state: "failing" })]);
  });

  it("alone say in the message what was deployed and what was not", async () => {
    const { run, owner, quiet, later, world } = await setup({ deploys: (sites) => sites.map((entry) => ({ ...entry, state: "blocked", reason: "The token may not do this." })) });
    await run.begin({ sites: [front], by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    await later(0);
    expect(world.told).toEqual([expect.objectContaining({ title: "1 website not deployed", message: expect.stringContaining("Not deployed: shop.example. The token may not do this.") })]);
  });

  it("need the token of the place they are deployed from, and a way to deploy them", async () => {
    const { run, owner, world } = await setup();
    expect(await run.begin({ sites: [byHand], by: owner.id })).toMatch(/no way to deploy old\.example/);
    expect(await run.begin({ sites: ["worker:unknown"], by: owner.id })).toMatch(/no way to deploy/);
    world.cloudflare = false;
    expect(await run.begin({ sites: [front], by: owner.id })).toMatch(/no Cloudflare token/);
    world.token = false;
    expect(await run.begin({ sites: [blog], by: owner.id })).toMatch(/no GitHub token/);
    expect(world.rounds).toEqual([]);
  });

  it("go on from a run an older version kept", async () => {
    const { run, owner, store, quiet, later, world } = await setup();
    store.setSetting("repositoryRun", { by: owner.id, startedAt: world.at.toISOString(), closedAt: null, stopped: null, running: null, rounds: 0, failedRounds: 0, nightly: false, nextAt: world.at.toISOString(), setup: [], items: [{ ...pull(1), unchecked: false, state: "waiting", reason: null, asked: null, page: null, lookedAt: null }] }, { updatedBy: null });
    await later(0);
    await quiet();
    await later(0);
    expect(run.status()).toMatchObject({ open: false, items: [{ state: "merged" }], sites: [] });
    expect(world.told).toHaveLength(1);
  });
});

it("keeps what a failed check says, and passes on the owner's press to merge anyway", async () => {
  const { run, owner, quiet, world } = await setup({ waiting: [pull(1)], answer: (updates) => updates.map((update) => ({ ...update, state: "failing", reason: "It fails on main too", log: "expected 2 to be 3", anyway: true })) });
  await run.begin({ updates: [{ ...both[0], anyway: true }], by: owner.id });
  await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
  await quiet();
  expect(world.rounds[0][1].updates[0].anyway).toBe(true);
  expect(run.status().items[0]).toMatchObject({ state: "failing", log: "expected 2 to be 3", mayPass: true });
});

describe("what it refuses", () => {
  it("starts nothing without the token, for an update that does not wait, or when the password is always asked", async () => {
    const { run, owner, world, store } = await setup();
    expect(await run.begin({ updates: [{ repository: shop, number: 99 }], by: owner.id })).toMatch(/is not one of the updates that wait/);
    expect(await run.begin({ setup: ["example-org/unseen"], by: owner.id })).toMatch(/has not read example-org\/unseen/);
    world.token = false;
    expect(await run.begin({ updates: both, by: owner.id })).toMatch(/no GitHub token/);
    world.token = true;
    expect(await run.begin({ updates: both, by: "somebody" })).toMatch(/owner/);
    store.setSetting("approvalMode", "always-password", { updatedBy: owner.id });
    expect(await run.begin({ updates: both, by: owner.id })).toMatch(/always ask for your password/);
    expect(world.rounds).toEqual([]);
    expect(run.status()).toBeNull();
  });

  it("stops after the round under way, and keeps what that round merged", async () => {
    let release;
    const { run, owner, quiet, later, world, store } = await setup({ answer: (updates) => updates.map((update) => ({ ...update, state: update.number === 1 ? "merged" : "waiting" })) });
    world.hold = new Promise((resolve) => { release = resolve; });
    await run.begin({ updates: both, by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    expect(repositoryRunOwns(store, store.listActiveJobs()[0].id)).toBe(true);
    await run.stop();
    expect(run.status()).toMatchObject({ open: true, stopping: true });
    release();
    await quiet();
    await later(0);
    await later(60);
    expect(run.status()).toMatchObject({ open: false, stopped: "You stopped it", items: [{ state: "merged" }, { state: "waiting" }] });
    expect(world.rounds).toHaveLength(1);
  });

  it("ends with the reason after three rounds that failed", async () => {
    const { run, owner, quiet, later, world } = await setup({ answer: () => { throw new Error("the root task did not start"); } });
    await run.begin({ updates: both, by: owner.id });
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    for (let index = 0; index < 8; index += 1) await later(2);
    expect(world.rounds).toHaveLength(3);
    expect(run.status()).toMatchObject({ open: false, stopped: expect.stringContaining("the root task did not start") });
  });
});

describe("in the update window", () => {
  it("takes patches whose checks pass or still run, and nothing else", async () => {
    const { run, owner, quiet, world } = await setup({ waiting: [pull(1), pull(2, { checks: "failing" }), pull(3, { checks: "none" }), pull(4, { step: "minor" }), pull(5, { step: null }), pull(6, { checks: "pending" })] });
    await run.nightly(owner.id);
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    expect(world.rounds[0][1].updates.map((update) => [update.number, update.unchecked])).toEqual([[1, false], [6, false]]);
  });

  it("does nothing without the token, and is quiet about a night in which nothing merged", async () => {
    const { run, owner, quiet, later, world } = await setup({ answer: (updates) => updates.map((update) => ({ ...update, state: "blocked", reason: "It is a draft" })) });
    world.token = false;
    await run.nightly(owner.id);
    expect(run.status()).toBeNull();
    world.token = true;
    await run.nightly(owner.id);
    await vi.waitFor(() => expect(world.rounds).toHaveLength(1));
    await quiet();
    await later(0);
    expect(run.status().open).toBe(false);
    expect(world.told).toEqual([]);
  });
});

it("the summary shortens a long list, and is silent about nothing", () => {
  const items = Array.from({ length: 12 }, (_, index) => ({ ...pull(index + 1), state: "merged" }));
  expect(runWords({ items: [], stopped: null })).toBeNull();
  expect(runWords({ items, stopped: null })).toMatchObject({ title: "12 updates merged in your repositories", message: expect.stringContaining("and 4 more") });
});
