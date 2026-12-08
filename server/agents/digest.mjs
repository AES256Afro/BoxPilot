/**
 * The morning digest as Home, Ops and the Agents page show it (M58): composed by BoxPilot from what
 * the run's tools found and the cards it left, with the model's words cut to two sentences on top.
 * The owner's page once showed a run's pasted tool output as its "Latest digest"; a digest made
 * here has the same shape whether the model answered or not, and never more than a line a tool.
 */
import { toolById } from "./tool-catalog.mjs";

// Reads that are the agent's own housekeeping or the house's fixed facts, not news of the morning.
const notNews = new Set(["server.facts", "memory.search", "notes.read", "notes.write", "docs.search", "document.read", "calc", "time.calc", "units.convert", "records.query", "where.runs", "help.where", "agents.handoff", "agents.first_answer", "plan.propose", "notify.owner"]);

const oneLine = (value, max) => {
  const line = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * A tool's output in one line: its first line, and when that only introduces a list ("Most recent
 * backups:"), the list's first item after it.
 * @param {string} output
 */
export function headline(output) {
  const lines = String(output ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const [first, second] = lines;
  const joined = first.endsWith(":") && second ? `${first} ${second.replace(/^[-*•]\s*/, "")}` : first;
  return oneLine(joined, 200);
}

/**
 * At most `count` sentences of the model's words, cut at a sentence's end. A citation such as [T2]
 * stays with the sentence it ends.
 * @param {string} text
 * @param {number} [count]
 */
export function leadSentences(text, count = 2) {
  const flat = oneLine(text, 2_000);
  if (!flat) return "";
  const sentences = flat.match(/[^.!?]+(?:[.!?]+(?:\s*\[T\d+\])*|$)/g)?.map((sentence) => sentence.trim()).filter(Boolean) ?? [flat];
  return oneLine(sentences.slice(0, count).join(" "), 400);
}

/**
 * @param {{
 *   answer?: string | null,
 *   fallback?: boolean,
 *   steps?: Array<{ kind?: string, name?: string, state?: string, output?: string | null }>,
 *   cards?: Array<{ title?: string, state?: string }>,
 * }} input
 */
export function composeDigest({ answer = null, fallback = false, steps = [], cards = [] }) {
  // The model's words, unless the answer is the tools' lines pasted for want of them.
  const lead = fallback ? "" : leadSentences(answer ?? "");
  const waiting = cards.filter((card) => card?.state === "open" && card.title).slice(0, 3).map((card) => `- Waiting for you: ${oneLine(card.title, 120)}`);
  const seen = new Set();
  const found = [];
  for (const step of steps) {
    if (step?.kind !== "tool" || step.state !== "done" || !step.name || notNews.has(step.name) || seen.has(step.name)) continue;
    const line = headline(step.output ?? "");
    if (!line) continue;
    seen.add(step.name);
    found.push(`- ${toolById(step.name)?.title ?? step.name}: ${line}`);
    if (found.length === 6) break;
  }
  const body = [...waiting, ...found];
  if (!lead && !body.length) return "";
  return [lead, body.join("\n")].filter(Boolean).join("\n\n");
}
