/**
 * A run as Markdown: what changed since the last run, then every open finding by severity with its
 * fix. The same text is what an agent reads as the suggested fixes, so every value from outside is
 * kept on one line and escaped for Markdown.
 */
import { compareRuns, countBySeverity, findingsOf, severities } from "./findings.mjs";

const md = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").replace(/([\\`*_[\]<>|#])/g, "\\$1");

function findingLines(entry) {
  const where = entry.subject.parent ? `${entry.subject.name} (${entry.subject.parent})` : entry.subject.name;
  const lines = [`- **${entry.severity}** · ${md(entry.source)} · ${md(where)}: ${md(entry.title)}`];
  if (entry.detail) lines.push(`  - ${md(entry.detail)}`);
  if (entry.fix?.summary) lines.push(`  - Fix: ${md(entry.fix.summary)}`);
  for (const step of entry.fix?.steps ?? []) lines.push(`    - ${md(step)}`);
  if (entry.fix?.link) lines.push(`  - Where: <${entry.fix.link.replace(/[<>\s]/g, "")}>`);
  return lines;
}

/**
 * @param {{ startedAt: string, finishedAt: string, sources: Record<string, any>, results: any[] }} run
 * @param {{ previous?: { results: any[] } | null, title?: string }} [options]
 */
export function renderMarkdown(run, { previous = null, title = "Audit report" } = {}) {
  const counts = countBySeverity(run.results);
  const lines = [`# ${md(title)}`, "", `Run ${md(run.startedAt)} to ${md(run.finishedAt)}.`, ""];
  for (const [name, source] of Object.entries(run.sources)) {
    lines.push(`- ${md(name)}: ${source.ok ? `read (${source.requests} requests)` : `not read: ${md(source.message)}`}`);
  }
  lines.push("", `Open findings: ${severities.map((name) => `${counts[name]} ${name}`).join(", ")}.`, "");
  if (previous) {
    const diff = compareRuns(previous.results, run.results);
    lines.push("## Since the last run", "", `${diff.appeared.length} new, ${diff.fixed.length} fixed, ${diff.open.length} still open, ${diff.unchecked.length} not checked this time.`, "");
    if (diff.appeared.length) lines.push("### New", "", ...diff.appeared.flatMap(findingLines), "");
    if (diff.fixed.length) lines.push("### Fixed", "", ...diff.fixed.map((entry) => `- ${md(entry.subject.name)}: ${md(entry.title)}`), "");
  }
  lines.push("## Open findings", "");
  const open = findingsOf(run.results);
  if (!open.length) lines.push("None.");
  for (const entry of open) lines.push(...findingLines(entry));
  const unread = run.results.filter((entry) => entry.status === "unknown" || entry.status === "unavailable");
  if (unread.length) {
    lines.push("", "## Not checked", "");
    for (const entry of unread) lines.push(`- ${md(entry.source)} · ${md(entry.subject.name)}: ${md(entry.title)} (${md(entry.detail)})`);
  }
  return `${lines.join("\n")}\n`;
}
