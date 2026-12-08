import { useEffect, useState } from "react";
import { countOf, type ViewName } from "../../data";
import { Button, Panel } from "../../ui";
import { ChangeList, type ChangeEntry } from "./ChangeList";

/*
 * Today's "Since you last looked" (M60): what changed on this server since this account's look
 * before this one, from the audit trail, with each row a click from its page or job log. The
 * server keeps one look an hour, so reading Today again soon after shows the same list.
 */

interface Look { since: string; first: boolean; entries: ChangeEntry[]; more: boolean; everyone: boolean }

function whenWords(since: string, now: number) {
  const at = new Date(since);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (at.toDateString() === new Date(now).toDateString()) return `today at ${time}`;
  if (at.toDateString() === new Date(now - 24 * 60 * 60_000).toDateString()) return `yesterday at ${time}`;
  return `${at.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" })} at ${time}`;
}

export function SinceLooked({ csrfToken, onNavigate, now = Date.now }: { csrfToken: string; onNavigate: (view: ViewName) => void; now?: () => number }) {
  const [look, setLook] = useState<Look | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let gone = false;
    fetch("/api/v1/changes/look", { method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: "{}" })
      .then((response) => (response.ok ? response.json() as Promise<Look> : Promise.reject(new Error(String(response.status)))))
      .then((body) => { if (!gone && Array.isArray(body.entries)) setLook(body); })
      .catch(() => { if (!gone) setFailed(true); });
    return () => { gone = true; };
  }, [csrfToken]);

  // Not the owner and nothing of their own changed: there is nothing to say.
  if (failed || !look || (!look.everyone && look.entries.length === 0)) return null;
  const failures = look.entries.filter((entry) => entry.failed).length;
  const title = look.first ? "In the last day" : "Since you last looked";
  return (
    <Panel className="today-since" title={title} meta={look.first ? undefined : whenWords(look.since, now())}
      count={look.entries.length ? { status: failures ? "danger" : "neutral", label: look.more ? `${look.entries.length}+` : String(look.entries.length) } : undefined}
      footer={look.more || look.entries.length ? <Button variant="ghost" onClick={() => onNavigate("changes")}>{look.more ? "All the changes" : "Changes"}</Button> : undefined}>
      {look.entries.length
        ? <ChangeList entries={look.entries} onOpen={onNavigate} showWho={look.everyone} label={title} />
        : <p className="today-quiet">Nothing changed{look.first ? " in the last day" : ` since ${whenWords(look.since, now())}`}.</p>}
      {failures > 0 && <p className="today-quiet">{failures === 1 ? "1 job failed; its log says why." : `${countOf(failures, "job")} failed; their logs say why.`}</p>}
    </Panel>
  );
}
