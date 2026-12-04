/*
 * Finding in an app's log (M60, mockup two in docs/mockups/2026-11-sweep-four.html): the lines that
 * hold the words typed, or only errors and warnings, with the count of lines left out between them
 * and, when asked, the lines around each match. Read in the browser over the lines already read.
 */

/** A level word as containers print it: "ERROR", "level=warn", "[W]", "Exception", "panic:". */
const errorPattern = /\b(?:error|err|errors|warn|warning|fatal|crit|critical|panic|exception|failed|failure|traceback)\b|\blevel=(?:error|warn|warning|fatal)\b|\[(?:E|W|ERR|WRN)\]/i;

export const isErrorLine = (line: string) => errorPattern.test(line);

export type FoundRow = { kind: "line"; index: number; text: string; match: boolean } | { kind: "gap"; count: number };

export interface Found { rows: FoundRow[]; matches: number; shown: number }

/**
 * The lines to show: every match, and `around` lines either side when asked, with a gap row for the
 * lines left out between two shown ones. Lines before the first and after the last are left out
 * without a row: the count beside the box says how many matched of how many.
 */
export function findLines(lines: string[], { query = "", errorsOnly = false, around = 0 }: { query?: string; errorsOnly?: boolean; around?: number }): Found {
  const needle = query.trim().toLowerCase();
  const matched = lines.map((line) => (!needle || line.toLowerCase().includes(needle)) && (!errorsOnly || isErrorLine(line)));
  const keep = new Set<number>();
  matched.forEach((match, index) => {
    if (!match) return;
    for (let at = Math.max(0, index - around); at <= Math.min(lines.length - 1, index + around); at += 1) keep.add(at);
  });
  const rows: FoundRow[] = [];
  let last = -1;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && index - last > 1) rows.push({ kind: "gap", count: index - last - 1 });
    rows.push({ kind: "line", index, text: lines[index], match: matched[index] });
    last = index;
  }
  return { rows, matches: matched.filter(Boolean).length, shown: keep.size };
}

/** A line split at each case-blind occurrence of the words typed, for marking them. */
export function marked(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const needle = query.trim().toLowerCase();
  const lower = text.toLowerCase();
  // A letter whose lower case is longer ("İ") would put the marks in the wrong place: none, then.
  if (!needle || lower.length !== text.length) return [{ text, hit: false }];
  const parts: Array<{ text: string; hit: boolean }> = [];
  let at = 0;
  for (let found = lower.indexOf(needle); found >= 0; found = lower.indexOf(needle, at)) {
    if (found > at) parts.push({ text: text.slice(at, found), hit: false });
    parts.push({ text: text.slice(found, found + needle.length), hit: true });
    at = found + needle.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}
