import { openActivity } from "../../activityEvents";
import type { ViewName } from "../../data";
import { Button, StatusChip } from "../../ui";
import "./changes.css";

/*
 * One change a line (M60): when, what in words, who, and where to look at it. The Changes page
 * lists the trail with it; Today lists what moved since the account last looked.
 */

export interface ChangeEntry {
  id: string;
  at: string;
  cursor: string;
  type: string;
  words: string;
  who: string | null;
  failed: boolean;
  routine: boolean;
  jobId: string | null;
  view: ViewName | null;
}

export const timeOf = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function ChangeList({ entries, onOpen, showWho = true, label }: { entries: ChangeEntry[]; onOpen: (view: ViewName) => void; showWho?: boolean; label?: string }) {
  return (
    <ul className="changes-list" aria-label={label}>
      {entries.map((entry) => (
        <li key={entry.id} className={entry.routine ? "changes-row changes-row--routine" : "changes-row"} data-status={entry.failed ? "danger" : undefined}>
          <time className="changes-row__time" dateTime={entry.at} title={new Date(entry.at).toLocaleString()}>{timeOf(entry.at)}</time>
          <span className="changes-row__words">{entry.words}</span>
          {entry.failed && <StatusChip status="danger">failed</StatusChip>}
          {showWho && entry.who && <span className="changes-row__who">{entry.who}</span>}
          {entry.jobId
            ? <Button variant="ghost" aria-label={`Open the log of ${entry.words}`} onClick={() => openActivity(entry.jobId!)}>Log</Button>
            : entry.view ? <Button variant="ghost" aria-label={`Open ${entry.words}`} onClick={() => onOpen(entry.view!)}>Open</Button> : null}
        </li>
      ))}
    </ul>
  );
}
