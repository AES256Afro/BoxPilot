import { describe, expect, it } from "vitest";
import { comparePython, compareSemver, majorOf, nodeFits, pythonFits, stepBetween } from "./tool-versions.mjs";

describe("tool versions", () => {
  it("orders npm's and PyPI's versions, and answers null rather than guessing", () => {
    expect(compareSemver("5.9.2", "5.10.0")).toBe(-1);
    expect(compareSemver("6.0.0-rc.1", "6.0.0")).toBe(-1);
    expect(compareSemver("1.2.3+build", "1.2.3")).toBe(0);
    expect(compareSemver("next", "1.2.3")).toBeNull();
    expect(comparePython("2026.11.12", "2026.12.12")).toBe(-1);
    expect(comparePython("6.0", "6.0.0")).toBe(0);
    expect(comparePython("1.0", "1.0.post1")).toBe(-1);
    expect(comparePython("1.0rc1", "1.0")).toBeNull();
    expect(majorOf("12.2.3")).toBe(12);
    expect(majorOf("12")).toBeNull();
  });

  it("calls a step by its size, with 0.x as npm does", () => {
    expect(stepBetween("5.9.2", "5.9.3")).toBe("patch");
    expect(stepBetween("5.9.2", "5.10.0")).toBe("minor");
    expect(stepBetween("5.9.2", "7.1.2")).toBe("major");
    expect(stepBetween("0.25.1", "0.28.2")).toBe("major");
    expect(stepBetween("6.0", "6.1")).toBe("minor");
    expect(stepBetween("", "1.0")).toBeNull();
  });

  it.each([
    ["^22.22.2 || ^24.15.0 || >=26.0.0", "24.24.0", true], ["^22.22.2 || ^24.15.0 || >=26.0.0", "24.14.9", false], ["^22.22.2 || ^24.15.0 || >=26.0.0", "25.1.0", false],
    [">=18", "24.24.0", true], [">= 14.17", "14.16.9", false], ["18 || 20 || >=22", "21.0.0", false], ["18.x", "18.20.1", true], [">=18.0.0 <25", "25.0.0", false],
    ["16 - 24", "24.24.0", true], ["16 - 24", "25.0.0", false], ["~24.3", "24.4.0", false], ["^0.2.3", "0.3.0", false], ["<=24", "24.24.0", true], [">24", "24.24.0", false],
    ["*", "24.24.0", true], ["", "24.24.0", true], [null, "24.24.0", true], ["lts/*", "24.24.0", null], [">=18", "unknown", null],
  ])("Node.js range %s with %s: %s", (range, version, fits) => { expect(nodeFits(range, version)).toBe(fits); });

  it.each([
    [">=3.10", "Python 3.14.4", true], [">=3.15", "3.14.4", false], [">=3.10,<4,!=3.14.*", "3.14.4", false], ["~=3.8", "3.14.4", true], ["~=3.8.1", "3.14.4", false],
    ["==3.*", "3.14.4", true], ["", "3.14.4", true], [null, "3.14.4", true], ["three", "3.14.4", null], [">=3.10", null, null],
  ])("Python %s with %s: %s", (spec, version, fits) => { expect(pythonFits(spec, version)).toBe(fits); });
});
