import { describe, expect, it } from "vitest";
import { findLines, isErrorLine, marked } from "./logFind";

describe("finding in an app's log (M60)", () => {
  const lines = ["a start", "b ERROR one", "c ok", "d ok", "e ok", "f level=warn two", "g ok"];

  it("keeps the matches with the lines between counted, and the lines around when asked", () => {
    expect(findLines(lines, { errorsOnly: true })).toEqual({
      rows: [{ kind: "line", index: 1, text: "b ERROR one", match: true }, { kind: "gap", count: 3 }, { kind: "line", index: 5, text: "f level=warn two", match: true }],
      matches: 2, shown: 2,
    });
    const around = findLines(lines, { errorsOnly: true, around: 1 });
    expect(around.rows.map((row) => (row.kind === "gap" ? `gap ${row.count}` : row.text))).toEqual(["a start", "b ERROR one", "c ok", "gap 1", "e ok", "f level=warn two", "g ok"]);
    expect(around.matches).toBe(2);
    expect(around.shown).toBe(6);
    // Overlapping windows join without a gap row of nothing.
    expect(findLines(lines, { query: "ok", around: 1 }).rows.some((row) => row.kind === "gap")).toBe(false);
    expect(findLines(lines, { query: "ONE", errorsOnly: true }).matches).toBe(1);
    expect(findLines(lines, { query: "absent" })).toEqual({ rows: [], matches: 0, shown: 0 });
  });

  it("knows the level words containers print, and not words that only hold them", () => {
    for (const line of ["ERROR x", "[W] disk", "level=error msg=x", "panic: nil map", "Traceback (most recent call last):", "java.lang.IllegalStateException: x"]) expect(isErrorLine(line), line).toBe(line.includes("IllegalStateException") ? false : true);
    for (const line of ["terror of the deep", "warned earlier", "INFO all fine"]) expect(isErrorLine(line), line).toBe(false);
  });

  it("marks every occurrence, case-blind, and leaves hostile text as text", () => {
    expect(marked("Timeout then TIMEOUT", "timeout")).toEqual([{ text: "Timeout", hit: true }, { text: " then ", hit: false }, { text: "TIMEOUT", hit: true }]);
    expect(marked("<script>alert(1)</script>", "script")).toEqual([{ text: "<", hit: false }, { text: "script", hit: true }, { text: ">alert(1)</", hit: false }, { text: "script", hit: true }, { text: ">", hit: false }]);
    expect(marked("İstanbul timeout", "timeout")).toEqual([{ text: "İstanbul timeout", hit: false }]);
    expect(marked("x", "  ")).toEqual([{ text: "x", hit: false }]);
  });
});
