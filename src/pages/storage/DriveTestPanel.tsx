import { useEffect, useState } from "react";
import { readJson } from "../../http";
import { Panel, StatusChip, type Status } from "../../ui";
import { gib, when, type StorageReport } from "./types";

/*
 * Each drive's last test for bad sectors (storage.test-drive, server/tasks/drive-test.mjs): whether
 * its errors are current or old, and which files are on the sectors that do not read. SMART only
 * counts errors, so this is where "how many" becomes "still, and what is lost".
 */

interface SectorCounts { remapped: number | null; unreadable: number | null; mediaErrors: number | null }
export interface DriveTest {
  name: string; mountpoint: string; disk: string; testedAt: string;
  verdict: "failing" | "link" | "old" | "clean";
  sampled: number; bytesRead: number; slowBlocks: number; stopped: "damage" | "time" | null;
  failingSectors: number; newlyFound: number; oldPlaces: number; oldLastAt: string | null;
  damagedFiles: string[]; damagedFilesystem: boolean; filesComplete: boolean;
  smartRead: boolean; before: SectorCounts | null; after: SectorCounts | null;
  link: { resets: number; disconnects: number; lastAt: string | null };
}

const chips: Record<DriveTest["verdict"], { status: Status; label: string }> = {
  failing: { status: "danger", label: "Failing now" },
  link: { status: "warning", label: "USB link trouble" },
  old: { status: "good", label: "Old errors only" },
  clean: { status: "good", label: "No errors" },
};
const count = (value: number, one: string, many = `${one}s`) => `${value.toLocaleString()} ${value === 1 ? one : many}`;
const day = (value: string) => new Date(value).toLocaleDateString();

/** What the test found, one fact a sentence. */
export function driveTestWords(test: DriveTest): string[] {
  const words: string[] = [];
  if (test.failingSectors > 0) {
    const known = test.failingSectors - test.newlyFound;
    words.push(`${count(test.failingSectors, "sector")}${test.stopped === "damage" ? " or more" : ""} did not read: ${[known > 0 && `${known.toLocaleString()} where it had failed before`, test.newlyFound > 0 && `${test.newlyFound.toLocaleString()} in places not known before`].filter(Boolean).join(", ")}.`);
  } else if (test.verdict === "failing") {
    words.push("Every place tested reads, but the drive's own count of bad sectors says it is failing.");
  } else {
    words.push(`Every place tested reads: ${count(test.sampled, "place")} spread over the disk${test.oldPlaces ? `, and the ${test.oldPlaces === 1 ? "one" : test.oldPlaces.toLocaleString()} that failed before` : ""}.`);
  }
  if (test.oldPlaces > 0 && test.failingSectors > 0) words.push(`${count(test.oldPlaces, "earlier error")} ${test.oldPlaces === 1 ? "is" : "are"} old: ${test.oldPlaces === 1 ? "that place reads" : "those places read"} now.`);
  if (test.oldPlaces > 0 && test.oldLastAt) words.push(`${test.oldPlaces === 1 ? "That error" : "The last of those errors"} was about ${day(test.oldLastAt)}.`);
  const { before, after } = test;
  if (before?.remapped != null && after?.remapped != null && after.remapped > before.remapped) words.push(`The drive remapped ${count(after.remapped - before.remapped, "more sector")} during the test (${before.remapped.toLocaleString()} to ${after.remapped.toLocaleString()}).`);
  if (after?.unreadable) words.push(`It lists ${count(after.unreadable, "sector")} it cannot read.`);
  if (test.slowBlocks > 0) words.push(`${count(test.slowBlocks, "place")} read only slowly or on a second try.`);
  const drops = test.link.resets + test.link.disconnects;
  if (drops > 0) words.push(`Its USB connection was reset or lost ${count(drops, "time")} in the last 30 days${test.link.lastAt ? `, last on ${day(test.link.lastAt)}` : ""}: that is the cable, the dock or its power, not the disk's surface.`);
  if (test.stopped === "damage") words.push("The test stopped early, to spare the drive, once this was clear.");
  if (test.stopped === "time") words.push(`The test ran out of time after reading ${gib(test.bytesRead)}, so part of the disk was not sampled.`);
  if (!test.smartRead) words.push("The drive's own error log could not be read, so only this server's log said where to look.");
  if (test.damagedFilesystem) words.push("Some of the sectors hold the filesystem's own tables, so more files may be affected than are named.");
  return words;
}

const shownFiles = 12;

export function DriveTestPanel({ report }: { report: StorageReport | null }) {
  const [tests, setTests] = useState<DriveTest[]>([]);
  // Read again with the drives: a finished test re-reads them.
  useEffect(() => {
    let live = true;
    fetch("/api/v1/storage/drive-tests").then((response) => readJson<{ tests?: DriveTest[] }>(response))
      .then((body) => { if (live) setTests(Array.isArray(body?.tests) ? body.tests : []); })
      .catch(() => { /* A viewer may not read them, and a failed read leaves what was shown. */ });
    return () => { live = false; };
  }, [report]);

  // A drive unmounted for good leaves its last test behind; it is not a drive of this page any more.
  const kept = new Set((report?.fstab ?? []).map((row) => row.managedName));
  const shown = tests.filter((test) => kept.has(test.name)).sort((a, b) => a.mountpoint.localeCompare(b.mountpoint));
  if (shown.length === 0) return null;
  return (
    <Panel title="Bad sector tests" meta="each drive's last test" padded className="storage-drivetest">
      <ul className="storage-selftest__list">
        {shown.map((test) => (
          <li key={test.name} className="storage-drivetest__drive">
            <p className="storage-drivetest__head"><code>{test.mountpoint}</code><StatusChip status={chips[test.verdict].status}>{chips[test.verdict].label}</StatusChip><span className="storage-dim">tested {when(test.testedAt)}</span></p>
            <p>{driveTestWords(test).join(" ")}</p>
            {test.failingSectors > 0 && (test.damagedFiles.length > 0 ? (
              <details className="storage-drivetest__files" open={test.damagedFiles.length <= shownFiles}>
                <summary>{count(test.damagedFiles.length, "damaged file")}{test.filesComplete ? "" : ", and there may be more"}</summary>
                <ul>{test.damagedFiles.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
              </details>
            ) : <p>{test.filesComplete ? "No file is on the sectors that did not read." : "Which files are on those sectors could not be worked out."}</p>)}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
