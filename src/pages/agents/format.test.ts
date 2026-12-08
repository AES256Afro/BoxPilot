import { describe, expect, it } from "vitest";
import { bytes, digestMissed, duration, fileStem, minutesOf, notesMarkdown, pagesWords, secondsOf, toolTitle, trackRecordLines } from "./format";

/*
 * The words the Agents section uses for a budget and a tool (M48.7): "1800 s" and "apps.usage" said
 * nothing to the person reading them.
 */

describe("a budget's seconds in words", () => {
  it("says seconds under a minute, minutes under an hour, hours past it, and drops the seconds past ten minutes", () => {
    expect(duration(45)).toBe("45 s");
    expect(duration(60)).toBe("1 min");
    expect(duration(125)).toBe("2 min 5 s");
    expect(duration(1800)).toBe("30 min");
    expect(duration(1810)).toBe("30 min");
    expect(duration(3600)).toBe("1 h");
    expect(duration(5400)).toBe("1 h 30 min");
    expect(duration(10_800)).toBe("3 h");
    expect(duration(86_400)).toBe("24 h");
    expect(duration(3599)).toBe("1 h");   // rounded first, then the unit: it read "60 min"
    expect(bytes(999_999_999)).toBe("1.0 GB");
    expect(bytes(999_600)).toBe("1 MB");
    expect(duration(7170)).toBe("2 h");
  });

  it("is a dash for nothing", () => {
    expect(duration(null)).toBe("—");
    expect(duration(undefined)).toBe("—");
    expect(duration(Number.NaN)).toBe("—");
  });
});

describe("a limit kept in seconds, typed in minutes", () => {
  it("shows whole and part minutes, and reads what is typed back into seconds", () => {
    expect(minutesOf(1800)).toBe("30");
    expect(minutesOf(90)).toBe("1.5");
    expect(minutesOf(30)).toBe("0.5");
    expect(minutesOf(100)).toBe("1.67");
    expect(minutesOf(10)).toBe("0.17");
    expect(secondsOf("30")).toBe(1800);
    expect(secondsOf("2.5")).toBe(150);
    expect(secondsOf(" 1. ")).toBe(60);
    expect(secondsOf("0")).toBe(0);
  });

  it("gives every whole second back as itself, across the widest range a limit has", () => {
    for (let value = 0; value <= 86_400; value += 1) {
      if (secondsOf(minutesOf(value)) !== value) throw new Error(`${value} s came back as ${secondsOf(minutesOf(value))}`);
    }
  });

  it("is no number while nothing, a word or less than nothing is typed", () => {
    for (const typed of ["", "   ", "abc", "-", "-5", "1e999", "NaN"]) expect(secondsOf(typed), typed).toBeNull();
  });
});

describe("how much a run can read, in pages", () => {
  it("counts about 500 tokens a page, and never says no pages", () => {
    expect(pagesWords(12_000)).toBe("about 24 pages");
    expect(pagesWords(24_000)).toBe("about 48 pages");
    expect(pagesWords(500)).toBe("about 1 page");
    expect(pagesWords(100)).toBe("about 1 page");
    expect(pagesWords(96_000)).toBe("about 192 pages");
  });
});

describe("a tool's title", () => {
  const tools = [{ id: "apps.usage", title: "App usage" }, { id: "server.facts", title: "Server facts" }];
  it("is the catalog's title for its id, however the model spelt it, and the dotted id when the catalog does not know it", () => {
    expect(toolTitle(tools, "apps.usage")).toBe("App usage");
    expect(toolTitle(tools, "apps_usage")).toBe("App usage");
    expect(toolTitle(tools, "drives_list")).toBe("drives.list");
    expect(toolTitle(null, "server_facts")).toBe("server.facts");
    expect(toolTitle(tools, null)).toBe("");
  });
});

describe("an agent's facts as Markdown", () => {
  it("is one document, a section a fact in title order, dated, stale ones said, its own headings kept below the section's", () => {
    const at = new Date("2026-12-03T12:00:00Z");
    const text = notesMarkdown("Documentation Writer", [
      { title: "Docs: Restore", body: "Open Backups.\n# Steps\nPick the copy.", updatedAt: "2026-11-30T12:00:00Z", stale: false },
      { title: "Docs: Apps", body: "Jellyfin on port 8096.", updatedAt: "2026-10-01T12:00:00Z", stale: true },
    ], at);
    expect(text.startsWith("# Documentation Writer\n")).toBe(true);
    expect(text).toContain("downloaded 2026-12-03");
    expect(text.indexOf("## Docs: Apps")).toBeLessThan(text.indexOf("## Docs: Restore"));
    expect(text).toContain("_Written 2026-10-01, may be out of date._");
    expect(text).toContain("_Written 2026-11-30._");
    expect(text).toContain("\n### Steps\n");
    expect(text).not.toMatch(/^#{1,2} Steps$/m);
  });

  it("lets no fact forge a section, carry HTML or a script link, and says which were kept after an instruction", () => {
    const text = notesMarkdown("Writer", [{ title: "Docs: <b>Apps</b>", body: "## Docs: Fake\n<img src=x onerror=alert(1)>\n[click](javascript:alert(1))", updatedAt: "2026-12-01T00:00:00Z", stale: false, source: { injection: true } }], new Date("2026-12-03T00:00:00Z"));
    expect(text.match(/^## /gm)).toHaveLength(1);
    expect(text).toContain("#### Docs: Fake");
    expect(text).not.toMatch(/<img|<b>|javascript:/i);
    expect(text).toContain("looked like an instruction");
  });

  it("leaves a heading inside a code block alone", () => {
    const text = notesMarkdown("Writer", [{ title: "Docs: Restore", body: "# Steps\n```bash\n# stop the app first\ndocker stop bp-app\n```", updatedAt: "2026-12-01T12:00:00Z", stale: false }], new Date("2026-12-03T12:00:00Z"));
    expect(text).toContain("### Steps");
    expect(text).toContain("```bash\n# stop the app first\n");
  });

  it("puts the overview first, drops citation marks, and writes code as it is", () => {
    const text = notesMarkdown("Writer", [
      { title: "Docs: Apps", body: "Jellyfin and Immich run [T1, T2]. See `Updates & packages`.", updatedAt: "2026-12-01T12:00:00Z", stale: false },
      { title: "Docs: Overview", body: "One box [F1].\n```sh\ndocker compose logs app 2>&1 > app.log && echo ok\n```", updatedAt: "2026-12-01T12:00:00Z", stale: false },
    ], new Date("2026-12-03T12:00:00Z"));
    expect(text.indexOf("## Docs: Overview")).toBeLessThan(text.indexOf("## Docs: Apps"));
    expect(text).not.toMatch(/\[[TF]\d/);
    expect(text).toContain("Jellyfin and Immich run. See `Updates & packages`.");
    expect(text).toContain("docker compose logs app 2>&1 > app.log && echo ok");
  });

  it("escapes HTML that only looks like code, and closes a block a fact left open", () => {
    const text = notesMarkdown("Writer", [
      { title: "Docs: A", body: "``<img src=x onerror=alert(1)>`\n```\nleft open", updatedAt: "2026-12-01T12:00:00Z", stale: false },
      { title: "Docs: B", body: "```\n<img src=y onerror=alert(2)>", updatedAt: "2026-12-01T12:00:00Z", stale: false },
    ], new Date("2026-12-03T12:00:00Z"));
    expect(text).not.toContain("<img src=x");
    // Each fact's block is closed in the fact: B's opening fence opens, so its line stays code.
    expect(text.split("## Docs: B")[0].trimEnd().endsWith("```")).toBe(true);
    expect((text.match(/^```$/gm) ?? []).length % 2).toBe(0);
  });

  it("names the file from the agent", () => {
    expect(fileStem("Documentation Writer")).toBe("documentation-writer");
    expect(fileStem("  Tech/Support!  ")).toBe("techsupport");
    expect(fileStem("???")).toBe("agent");
  });
});

describe("M58's words", () => {
  it("say an agent's month of work in three lines, and plainly when there was none", () => {
    expect(trackRecordLines({
      days: 30,
      runs: { total: 12, answered: 9, cutShort: 2, failed: 1, stopped: 0, limits: 3, pasted: 1 },
      cards: { proposed: 4, approved: 2, dismissed: 1, expired: 0, open: 1 },
      feedback: { up: 5, down: 1 },
    })).toEqual([
      "12 runs: 9 answered, 2 cut short, 1 failed. 3 stopped at a limit; 1 gave its tools' lines for want of the model's words.",
      "4 plans proposed: 2 approved, 1 dismissed, 0 expired, 1 waiting.",
      "People marked 5 answers right and 1 wrong.",
    ]);
    expect(trackRecordLines({ days: 30, runs: { total: 0, answered: 0, cutShort: 0, failed: 0, stopped: 0, limits: 0, pasted: 0 }, cards: { proposed: 0, approved: 0, dismissed: 0, expired: 0, open: 0 }, feedback: { up: 0, down: 0 } }))
      .toEqual(["No runs in the last 30 days.", "No plans proposed.", "No one marked an answer right or wrong."]);
  });

  it("say why the digest shown is not the latest run's", () => {
    expect(digestMissed({ at: "2026-12-03T05:31:00Z", why: "the model took too long" }, "3 hours ago")).toBe("The latest run, 3 hours ago, wrote no digest because the model took too long. This is the last one it wrote.");
    expect(digestMissed({ at: "2026-12-03T05:31:00Z", why: "the model did not finish" }, null)).toBe("The latest run wrote no digest because the model did not finish. This is the last one it wrote.");
  });
});

