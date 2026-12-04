/**
 * What a limit card offers to raise a limit to, and what the last runs used against each limit
 * (M67.2), held against hostile figures: a run's usage is the runner's report.
 */
import { describe, expect, it } from "vitest";
import { limitUse, stoppedAt } from "./limit-use.mjs";
import { budgetCeilings, budgetRaise } from "./spec.mjs";

describe("the raise a limit card offers", () => {
  it("is half as much again, rounded up to a step a person would type", () => {
    expect(budgetRaise("stepsPerRun", 8)).toBe(12);
    expect(budgetRaise("stepsPerRun", 1)).toBe(2);
    expect(budgetRaise("stepsPerRun", 3)).toBe(5);
    expect(budgetRaise("tokensPerRun", 24_000)).toBe(36_000);
    expect(budgetRaise("tokensPerRun", 500)).toBe(1_500);
    expect(budgetRaise("runSeconds", 900)).toBe(1_500);
    expect(budgetRaise("runSeconds", 30)).toBe(330);
    expect(budgetRaise("modelSecondsPerDay", 3_600)).toBe(5_400);
    expect(budgetRaise("runsPerDay", 12)).toBe(18);
  });

  it("stops at the ceiling, and offers nothing there", () => {
    expect(budgetRaise("stepsPerRun", 16)).toBe(20);
    expect(budgetRaise("stepsPerRun", 20)).toBeNull();
    expect(budgetRaise("tokensPerRun", 90_000)).toBe(96_000);
    expect(budgetRaise("runSeconds", 3_600)).toBeNull();
    for (const [field, ceiling] of Object.entries(budgetCeilings)) {
      for (let from = ceiling.min; from < ceiling.max; from = budgetRaise(field, from)) expect(budgetRaise(field, from)).toBeGreaterThan(from);
      expect(budgetRaise(field, ceiling.max)).toBeNull();
    }
  });

  it("offers nothing for what is no limit or no number", () => {
    for (const [field, from] of [["context", 16_384], ["__proto__", 8], ["toString", 8], ["stepsPerRun", "8"], ["stepsPerRun", Number.NaN], ["stepsPerRun", Infinity], ["stepsPerRun", -4], ["stepsPerRun", 0], ["stepsPerRun", null], ["stepsPerRun", undefined]]) {
      expect(budgetRaise(field, from), `${field} ${String(from)}`).toBeNull();
    }
  });
});

describe("which limit a run stopped at", () => {
  it("is the field that sets it", () => {
    expect(stoppedAt({ limitReached: true, limit: "steps" })).toBe("stepsPerRun");
    expect(stoppedAt({ limitReached: true, limit: "toolCalls" })).toBe("stepsPerRun");
    expect(stoppedAt({ limitReached: true, limit: "tokens" })).toBe("tokensPerRun");
    expect(stoppedAt({ limitReached: true, degraded: "timeout" })).toBe("runSeconds");
    expect(stoppedAt({ limitReached: true, degraded: "budget" })).toBe("modelSecondsPerDay");
    expect(stoppedAt({ limitReached: true, limit: "context" })).toBe("context");
  });

  it("is none for a run that reached no limit, or one no field sets", () => {
    expect(stoppedAt(null)).toBeNull();
    expect(stoppedAt({})).toBeNull();
    expect(stoppedAt({ limit: "steps" })).toBeNull();
    for (const limit of ["repeat", "answer", "time", "__proto__"]) expect(stoppedAt({ limitReached: true, limit })).toBeNull();
  });
});

describe("what the last runs used", () => {
  const run = (usage, flags = {}) => ({ usage, flags });

  it("gives the most, the typical and how many stopped at each limit", () => {
    const use = limitUse([
      run({ rounds: 8, readTokens: 9_000, completionTokens: 1_000, wallMs: 300_000, contextPeak: 12_000, contextTokens: 16_384 }, { limitReached: true, limit: "steps" }),
      run({ rounds: 3, readTokens: 4_000, completionTokens: 500, wallMs: 90_400, contextPeak: 6_000, contextTokens: 16_384 }),
      run({ rounds: 2, readTokens: 2_500, completionTokens: 300, wallMs: 60_000, contextPeak: 4_000, contextTokens: 16_384 }),
      run({ rounds: 5, readTokens: 6_000, completionTokens: 700, wallMs: 120_000, contextPeak: 16_000, contextTokens: 16_384 }, { limitReached: true, limit: "context" }),
    ]);
    expect(use.runs).toBe(4);
    expect(use.stepsPerRun).toEqual({ most: 8, typical: 4, stopped: 1, of: 4 });
    expect(use.tokensPerRun).toEqual({ most: 10_000, typical: 5_600, stopped: 0, of: 4 });
    expect(use.runSeconds).toEqual({ most: 300, typical: 105, stopped: 0, of: 4 });
    expect(use.context).toEqual({ most: 16_000, typical: 9_000, stopped: 1, of: 4, size: 16_384 });
  });

  it("leaves out a run that does not report a figure, and says so in how many it read", () => {
    const use = limitUse([run({ rounds: 4, wallMs: 30_000 }), run({ readTokens: 2_000, completionTokens: 100, wallMs: 60_000 }), run(null), run({ contextPeak: 9_000 })]);
    expect(use.runs).toBe(4);
    expect(use.stepsPerRun).toEqual({ most: 4, typical: 4, stopped: 0, of: 1 });
    expect(use.tokensPerRun).toEqual({ most: 2_100, typical: 2_100, stopped: 0, of: 1 });
    expect(use.runSeconds).toEqual({ most: 60, typical: 45, stopped: 0, of: 2 });
    // A context filled with no size to hold it against (a run on Claude) is not drawn.
    expect(use.context).toBeNull();
  });

  it("draws nothing from no runs, and nothing from figures that are not counts", () => {
    expect(limitUse([])).toEqual({ runs: 0, stepsPerRun: null, tokensPerRun: null, runSeconds: null, context: null });
    expect(limitUse(/** @type {any} */ (null)).runs).toBe(0);
    const hostile = limitUse([run({ rounds: "9", readTokens: -5, completionTokens: 10, wallMs: Number.NaN, contextPeak: Infinity, contextTokens: 16_384 }), run({ rounds: -1, wallMs: "60000", contextPeak: 5_000, contextTokens: -1 }), run({ rounds: { valueOf: () => 7 }, readTokens: null })]);
    expect(hostile).toEqual({ runs: 3, stepsPerRun: null, tokensPerRun: null, runSeconds: null, context: null });
  });
});
