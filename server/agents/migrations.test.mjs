/**
 * The startup migrations as an ordered list (M114, code audit 4.2 and 6.1): each runs once, in
 * order; one that throws is said by its key, is not marked done, and does not stop the ones after
 * it; the done flags are saved whenever any key ran, with no list of keys kept by hand.
 */
import { describe, expect, it } from "vitest";
import { createAgentMigrations } from "./migrations.mjs";

const at = new Date("2026-12-03T12:00:00Z");

function world({ seed = () => 0, agents = [] } = {}) {
  const settings = new Map();
  const failures = [];
  const migrations = createAgentMigrations({
    store: { listAgents: () => agents, addVersion: () => 2, getAgent: () => null },
    state: { getSetting: (key, fallback) => settings.get(key) ?? fallback, setSetting: (key, value) => settings.set(key, value) },
    now: () => at, audit: () => {}, nextRunFor: () => null, sharingFor: () => ({ shareFindings: true, useFindings: true }),
    seedAgentExamples: seed,
    logFailure: (key, error) => failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`),
  });
  return { ...migrations, settings, failures };
}

describe("startup migrations", () => {
  it("runs each once, saves every key it ran, and runs none the second time", () => {
    const w = world();
    w.migrateDefaults();
    const done = w.settings.get("agentsMigrations");
    expect(Object.keys(done)).toEqual(["runSeconds", "sharing", "eyes", "surveyWide", "eyesMore", "headroom", "wording", "techSupport", "examples", "templatesHold", "helpWhere"]);
    expect(done.examples).toEqual({ at: at.toISOString(), seeded: 0 });
    w.settings.set("agentsMigrations", { ...done });
    const before = w.settings.get("agentsMigrations");
    w.migrateDefaults();
    expect(w.settings.get("agentsMigrations")).toBe(before);
    expect(w.failures).toEqual([]);
  });

  it("says one that throws by its key, leaves it to run again, and still runs the ones after it", () => {
    // Seeding examples fails: every migration that seeds throws; the others still run.
    const w = world({ seed: () => { throw new Error("examples table is locked"); }, agents: [{ id: "a1", template: "server-keeper", spec: { budget: {}, tools: {}, prompt: { rules: [], steps: [] }, sharing: { shareFindings: true, useFindings: true } } }] });
    w.migrateDefaults();
    expect(w.failures).toEqual([
      "surveyWide: examples table is locked",
      "eyesMore: examples table is locked",
      "examples: examples table is locked",
    ]);
    const done = w.settings.get("agentsMigrations");
    expect(Object.keys(done).sort()).toEqual(["eyes", "headroom", "helpWhere", "runSeconds", "sharing", "techSupport", "templatesHold", "wording"]);
  });
});
