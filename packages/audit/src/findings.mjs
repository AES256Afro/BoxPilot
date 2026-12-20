/**
 * What an audit says, in one shape for every source (Cloudflare, GitHub, this server): a list of
 * check results. A result is `pass`, `fail`, `unknown` (it could not be read) or `unavailable` (the
 * plan or the token does not offer it). Only `fail` is a finding. A later run calls a finding fixed
 * only where it looked again and saw a pass; a check that turned `unknown` is "not checked", never
 * fixed.
 */
import { createHash } from "node:crypto";

export const severities = Object.freeze(["critical", "high", "medium", "low", "info"]);
export const statuses = Object.freeze(["pass", "fail", "unknown", "unavailable"]);
const severityRank = new Map(severities.map((name, index) => [name, index]));

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * One result. `subject` names what was looked at (a zone, a Worker, a token, a repository);
 * `fix` is what a person does about a failure, with a link to where they do it.
 * @param {{ source: string, check: string, subject: { kind: string, name: string, id?: string, parent?: string }, status: string, severity?: string, title: string, detail?: string, fix?: { summary: string, steps?: string[], link?: string }, evidence?: Record<string, unknown> }} input
 */
export function result({ source, check, subject, status, severity = "info", title, detail = "", fix = null, evidence = null }) {
  if (!statuses.includes(status)) throw new Error(`Unknown status ${status}`);
  if (!severityRank.has(severity)) throw new Error(`Unknown severity ${severity}`);
  const out = {
    source: text(source, 40),
    check: text(check, 80),
    subject: { kind: text(subject?.kind, 40), name: text(subject?.name, 253), ...(subject?.id ? { id: text(subject.id, 80) } : {}), ...(subject?.parent ? { parent: text(subject.parent, 253) } : {}) },
    status,
    severity: status === "fail" ? severity : "info",
    title: text(title, 200),
    detail: text(detail, 1200),
  };
  if (fix && status === "fail") {
    out.fix = { summary: text(fix.summary, 400), steps: (Array.isArray(fix.steps) ? fix.steps : []).slice(0, 12).map((step) => text(step, 400)), ...(typeof fix.link === "string" && /^https:\/\//.test(fix.link) ? { link: fix.link.slice(0, 500) } : {}) };
  }
  if (evidence && typeof evidence === "object") out.evidence = evidence;
  out.key = keyOf(out);
  return out;
}

/** What makes two results the same check on the same thing, across runs. */
export function keyOf({ source, check, subject }) {
  return createHash("sha256").update(`${source}\u0000${check}\u0000${subject.kind}\u0000${subject.id ?? subject.name}\u0000${subject.parent ?? ""}`).digest("hex").slice(0, 20);
}

export const findingsOf = (results) => results.filter((entry) => entry.status === "fail");

export function bySeverity(a, b) {
  return (severityRank.get(a.severity) ?? 9) - (severityRank.get(b.severity) ?? 9) || a.source.localeCompare(b.source) || a.subject.name.localeCompare(b.subject.name) || a.check.localeCompare(b.check);
}

export function countBySeverity(results) {
  const counts = Object.fromEntries(severities.map((name) => [name, 0]));
  for (const entry of findingsOf(results)) counts[entry.severity] += 1;
  return counts;
}

/**
 * How this run differs from the one before: new findings, fixed ones (fail before, pass now),
 * still open, and not checked this time (fail before, unknown or missing now).
 */
export function compareRuns(previous, current) {
  const before = new Map((previous ?? []).map((entry) => [entry.key, entry]));
  const now = new Map((current ?? []).map((entry) => [entry.key, entry]));
  const appeared = [];
  const fixed = [];
  const open = [];
  const unchecked = [];
  for (const entry of now.values()) {
    if (entry.status !== "fail") continue;
    if (before.get(entry.key)?.status === "fail") open.push(entry);
    else appeared.push(entry);
  }
  for (const entry of before.values()) {
    if (entry.status !== "fail") continue;
    const later = now.get(entry.key);
    if (later?.status === "pass") fixed.push(entry);
    else if (!later || later.status === "unknown" || later.status === "unavailable") unchecked.push(entry);
  }
  return { appeared: appeared.sort(bySeverity), fixed: fixed.sort(bySeverity), open: open.sort(bySeverity), unchecked: unchecked.sort(bySeverity) };
}

/** The worst severity among the findings, or null when there are none. */
export function worstOf(results) {
  const found = findingsOf(results);
  if (!found.length) return null;
  return [...found].sort(bySeverity)[0].severity;
}
