import { describe, expect, it } from "vitest";
import { changeEntry, changeWords, isQuiet, lookWindowMs, readChanges, takeLook } from "./change-log.mjs";
import { createStateStore } from "./state.mjs";

/*
 * The Changes page and Today's "since you last looked" (M60), over the real audit table: paging by
 * time, routine entries left out unless asked for, the job's own title, whose change it was, and a
 * look that holds for an hour.
 */

function setup() {
  let at = Date.parse("2026-12-01T08:00:00.000Z");
  const store = createStateStore({ databasePath: ":memory:", now: () => new Date(at) });
  const owner = store.consumeBootstrapToken(store.createBootstrapToken().token, { username: "alex", passwordHash: "not-checked-here" });
  const tick = (minutes = 1) => { at += minutes * 60_000; };
  return { store, owner, tick, now: () => new Date(at) };
}
const titleOf = (id) => ({ "app.update": "Update an app", "system.timezone.set": "Change the time zone" })[id] ?? null;

describe("the change log", () => {
  it("words a job by its own title, names who did it, and says which page it belongs to", () => {
    const { store, owner, tick } = setup();
    const job = store.createJob({ type: "op:app.update", title: "Update Jellyfin", createdBy: owner.id, parameters: { id: "jellyfin" } });
    tick();
    store.recordAudit("job.approved", { actorId: owner.id, subjectId: job.id, details: { type: "op:app.update" } });
    tick();
    store.recordAudit("job.failed", { actorId: owner.id, subjectId: job.id, details: { type: "op:app.update" } });
    tick();
    store.recordAudit("session.created", { actorId: owner.id });
    store.recordAudit("schedule.created", { actorId: "gone-account", details: { title: "Nightly backup" } });

    const { entries, next } = readChanges(store, { titleOf });
    expect(entries.map((entry) => entry.words)).toEqual(["Schedule created: Nightly backup", "Failed: Update Jellyfin", "Owner bootstrapped: alex"]);
    expect(entries[1]).toMatchObject({ who: "alex", failed: true, jobId: job.id, view: "catalog", routine: false });
    expect(entries[0]).toMatchObject({ who: "an account no longer here", view: "automations" });
    expect(next).toBeNull();

    // Everything: the sign-in, the queueing and the approval are there too, marked routine.
    const all = readChanges(store, { titleOf, everything: true }).entries;
    expect(all.map((entry) => entry.type)).toEqual(["schedule.created", "session.created", "job.failed", "job.approved", "job.created", "owner.bootstrapped"]);
    expect(all.filter((entry) => entry.routine).map((entry) => entry.type)).toEqual(["session.created", "job.approved", "job.created"]);
  });

  it("pages from the oldest entry read, and reads past runs of routine entries", () => {
    const { store, owner, tick } = setup();
    for (let index = 0; index < 5; index += 1) { store.recordAudit("schedule.created", { actorId: owner.id, details: { title: `s${index}` } }); tick(); }
    for (let index = 0; index < 450; index += 1) { store.recordAudit("job.approved", { actorId: owner.id }); tick(); }
    store.recordAudit("schedule.deleted", { actorId: owner.id, details: { title: "newest" } });

    const first = readChanges(store, { titleOf, limit: 3 });
    expect(first.entries.map((entry) => entry.words)).toEqual(["Schedule deleted: newest", "Schedule created: s4", "Schedule created: s3"]);
    expect(first.next).toBe(first.entries[2].cursor);
    const second = readChanges(store, { titleOf, limit: 3, before: first.next });
    expect(second.entries.map((entry) => entry.words)).toEqual(["Schedule created: s2", "Schedule created: s1", "Schedule created: s0"]);
    // The bootstrap shares s0's minute: a cursor of time alone would lose it at the page's edge.
    const third = readChanges(store, { titleOf, limit: 3, before: second.next });
    expect(third.entries.map((entry) => entry.words)).toEqual(["Owner bootstrapped: alex"]);
    expect(third.next).toBeNull();
    // A read that gives up before the end says where to go on.
    const bounded = readChanges(store, { titleOf, limit: 3, maxRead: 200 });
    expect(bounded.entries.map((entry) => entry.words)).toEqual(["Schedule deleted: newest"]);
    expect(bounded.next).not.toBeNull();
  });

  it("does not let the agents' own entries use up a read: a thousand of them, and the change under them is still found", () => {
    const { store, owner, tick } = setup();
    store.recordAudit("schedule.created", { actorId: owner.id, details: { title: "Nightly backup" } });
    tick();
    for (let index = 0; index < 1_200; index += 1) store.recordAudit("agents.run.finished", {});
    expect(readChanges(store, { titleOf, limit: 1 }).entries.map((entry) => entry.words)).toEqual(["Schedule created: Nightly backup"]);
    expect(store.listAudit(5, { except: ["agents."] }).map((event) => event.type)).toEqual(["schedule.created", "owner.bootstrapped"]);
    expect(readChanges(store, { titleOf, limit: 1, everything: true }).entries[0].type).toBe("agents.run.finished");
  });

  it("gives an account that is not the owner its own entries only", () => {
    const { store, owner, tick } = setup();
    const operator = store.createOwnerAccount({ username: "olly", passwordHash: "x", role: "operator", createdBy: owner.id });
    store.recordAudit("schedule.created", { actorId: owner.id, details: { title: "the owner's" } });
    tick();
    store.recordAudit("schedule.created", { actorId: operator.id, details: { title: "olly's" } });
    expect(readChanges(store, { titleOf, actorId: operator.id }).entries.map((entry) => entry.words)).toEqual(["Schedule created: olly's"]);
  });

  it("keeps someone else's words as plain text, bounded", () => {
    const hostile = `<img src=x onerror=alert(1)>\u0000\u001b[31m${"x".repeat(400)}`;
    const words = changeWords({ type: "settings.changed", details: { name: hostile } }, { titleOf });
    expect(words).not.toMatch(/[\u0000-\u001f]/);
    expect(words.length).toBeLessThan(120);
    expect(changeWords({ type: "job.completed", details: { type: "op:system.timezone.set" } }, { titleOf })).toBe("Done: Change the time zone");
    expect(changeWords({ type: "job.cancelled", details: {} }, { titleOf })).toBe("Canceled: a job");
    expect(changeEntry({ id: "1", type: "job.completed", subjectId: "j", details: { type: "op:mystery.op" }, createdAt: "x" }, { titleOf, people: new Map() })).toMatchObject({ words: "Done: mystery.op", jobId: null, view: null });
  });

  it("leaves the agents' quiet entries out, as it always has", () => {
    for (const type of ["session.created", "notifications.sent", "health.alert.sent", "job.created", "auth.failed", "operation.elevated-read"]) expect(isQuiet(type), type).toBe(true);
    for (const type of ["job.failed", "job.completed", "schedule.created", "people.added"]) expect(isQuiet(type), type).toBe(false);
  });
});

describe("since you last looked", () => {
  it("shows the last day on a first look, then what changed since the look before, the same for an hour", () => {
    const { store, owner, tick, now } = setup();
    expect(takeLook(store, owner.id, now())).toEqual({ since: null, first: true });
    const firstLook = now().toISOString();
    tick(30);
    // Within the hour: the same window (still the first look's).
    expect(takeLook(store, owner.id, now())).toEqual({ since: null, first: true });
    tick(lookWindowMs / 60_000);
    const second = takeLook(store, owner.id, now());
    expect(second).toEqual({ since: firstLook, first: false });
    tick(10);
    expect(takeLook(store, owner.id, now())).toEqual(second);
  });

  it("keeps each account's look apart", () => {
    const { store, owner, tick, now } = setup();
    takeLook(store, owner.id, now());
    const at = now().toISOString();
    tick(120);
    takeLook(store, "someone-else", now());
    tick(5);
    expect(takeLook(store, owner.id, now()).since).toBe(at);
  });
});
