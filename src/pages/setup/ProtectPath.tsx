import { useCallback, useEffect, useState } from "react";
import { openView, type OpenViewOptions } from "../../activityEvents";
import type { ChecklistFacts, ChecklistItem } from "../../home/facts";
import { readJson } from "../../http";
import { Button, Notice, Panel, StatusChip } from "../../ui";

/*
 * "Protect this server in ten minutes" (M61): the five steps after which a dead disk or a stolen
 * box costs a day, not the data, walked in order. Each step's state is the setup checklist's, read
 * from evidence BoxPilot already has, and each opens the place it is done; the next one is marked.
 */

interface Place { label: string; view: string; options?: OpenViewOptions; ownerOnly?: boolean }

/** Where each step is done, in the words of its button. */
function placeOf(item: ChecklistItem): Place {
  if (item.id === "backups") return { label: "Set up a copy off this box", view: "backups", options: { tab: "offbox" } };
  if (item.id === "first-backup") return { label: "Back up the apps", view: "backups", options: { tab: "apps" } };
  if (item.id === "restore-drill") return item.appId ? { label: "Rehearse a restore", view: "catalog", options: { app: item.appId, sheet: "backups" } } : { label: "Open Backups", view: "backups", options: { tab: "apps" } };
  if (item.id === "notifications") return { label: "Set up alerts", view: "settings", options: { tab: "notifications" }, ownerOnly: true };
  if (item.id === "recovery-kit") return { label: "Save the kit", view: "repairs", ownerOnly: true };
  return { label: "Open", view: item.view };
}

export function ProtectPath({ role }: { role?: string }) {
  const [checklist, setChecklist] = useState<ChecklistFacts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setChecklist(await readJson<ChecklistFacts>(await fetch("/api/v1/setup/checklist")));
      setError(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "The checklist could not be read");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const steps = (checklist?.protect?.steps ?? []).map((id) => checklist?.items.find((item) => item.id === id)).filter((item): item is ChecklistItem => Boolean(item));
  const next = steps.find((item) => !item.done && item.known !== false);
  const done = steps.filter((item) => item.done).length;
  if (!error && checklist && steps.length === 0) return null;
  return (
    <Panel className="setup-protect" title="Protect this server in ten minutes"
      count={checklist ? { status: done === steps.length ? "good" : "neutral", label: `${done} of ${steps.length}` } : undefined}
      meta="so losing the server costs a day, not the data"
      actions={<Button variant="ghost" onClick={() => void load()}>Check again</Button>}>
      {error && <Notice tone="danger" live title="The steps could not be read" action={<Button onClick={() => void load()}>Try again</Button>}>{error}</Notice>}
      {!checklist && !error && <p className="setup-note">Checking what is already in place…</p>}
      {steps.length > 0 && (
        <ol className="setup-protect__steps">
          {steps.map((item) => {
            const place = placeOf(item);
            const status = item.done ? "good" : item.known === false ? "unknown" : "neutral";
            const isNext = item === next;
            const mayGo = !place.ownerOnly || role === "owner";
            return (
              <li key={item.id} className="setup-step setup-protect__step" data-status={status} data-next={isNext || undefined} aria-current={isNext ? "step" : undefined}>
                <StatusChip status={status}>{item.done ? "done" : item.known === false ? "not read" : isNext ? "next" : "to do"}</StatusChip>
                <span className="setup-step__text">
                  <strong>{item.title}</strong>
                  <span className="setup-step__detail">{item.detail}</span>
                </span>
                <span className="setup-step__tags">
                  {!item.done && (mayGo
                    ? <Button variant={isNext ? "primary" : "secondary"} onClick={() => openView(place.view, place.options)}>{place.label}</Button>
                    : <span className="setup-note">The owner does this</span>)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {checklist && steps.length > 0 && done === steps.length && <Notice tone="success" title="This server is protected">Its backups are copied off it, a restore was rehearsed, alerts reach you, and the recovery kit is saved. Save the kit again after big changes.</Notice>}
    </Panel>
  );
}
