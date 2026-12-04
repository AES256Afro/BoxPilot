import { useCallback, useEffect, useState } from "react";
import { Button, Notice, Panel, Switch, mayStart, riskOf } from "../../ui";
import type { DriveHealth, SelfTest } from "./types";

/**
 * Storage → Drives: the disks' own self-tests (M64). A disk can read itself end to end in its
 * firmware and log what it found; the health check reads that log, and a failed test marks the
 * disk failing. Here: what each disk's last test said, a short or long test now, and a weekly short
 * test, kept as an ordinary schedule of storage.smart.selftest for every disk.
 */

interface ScheduleRow { id: string; operationId?: string; parameters?: { subject?: string }; cadence?: string }
const weekly = { operationId: "storage.smart.selftest", parameters: { device: "all", kind: "short" }, frequency: "weekly", weekday: 0, hour: 3, minute: 30, spread: true };

/** What a disk's last self-test said, in a line. */
function selfTestWords(test: SelfTest | null | undefined): string {
  if (test?.running) return test.running.remainingPercent !== null ? `Testing itself now, ${test.running.remainingPercent}% to go` : "Testing itself now";
  const latest = test?.latest;
  if (!latest) return "No self-test recorded";
  const kind = latest.kind === "other" ? "A self-test" : `A ${latest.kind} test`;
  const result = latest.result === "passed" ? "passed" : latest.result === "failed" ? "failed: the disk found a place it cannot read" : "was interrupted before it finished";
  return `${kind} ${result}${latest.hours !== null ? `, at ${latest.hours.toLocaleString()} hours powered on` : ""}`;
}

export function SelfTestPanel({ csrfToken, role, disks, onRun }: { csrfToken: string; role: string; disks: DriveHealth[]; onRun: (kind: "short" | "long") => void }) {
  const [schedule, setSchedule] = useState<ScheduleRow | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const may = mayStart(role, "storage.smart.selftest");

  const read = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/schedules");
      const body = (await response.json().catch(() => ({}))) as { schedules?: ScheduleRow[] };
      if (!response.ok) throw new Error("Could not read the schedules");
      setSchedule((body.schedules ?? []).find((row) => row.operationId === weekly.operationId && row.parameters?.subject === "all") ?? null);
    } catch {
      setSchedule(undefined);
    }
  }, []);
  useEffect(() => { void read(); }, [read]);

  const change = async (on: boolean) => {
    setSaving(true); setError(null);
    try {
      const response = on
        ? await fetch("/api/v1/schedules", { method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify(weekly) })
        : await fetch(`/api/v1/schedules/${encodeURIComponent(schedule?.id ?? "")}`, { method: "DELETE", headers: { "X-BoxPilot-CSRF": csrfToken } });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not change the schedule");
      await read();
    } catch (changeError) {
      setError(changeError instanceof Error ? changeError.message : "Could not change the schedule");
    } finally {
      setSaving(false);
    }
  };

  const tested = disks.filter((disk) => disk.reason !== "usb-bridge-unsupported");
  return (
    <Panel title="Disk self-tests" padded className="storage-selftest"
      actions={may && tested.length > 0 ? <>
        <Button risk={riskOf("storage.smart.selftest")} onClick={() => onRun("short")}>Short test now</Button>
        <Button risk={riskOf("storage.smart.selftest")} onClick={() => onRun("long")}>Long test now</Button>
      </> : undefined}>
      {tested.length === 0
        ? <p className="storage-selftest__none">No disk here answers SMART, so none can test itself.</p>
        : (
          <ul className="storage-selftest__list">
            {tested.map((disk) => (
              <li key={disk.device} className="storage-selftest__disk ui-marked" data-status={disk.selfTest?.latest?.result === "failed" ? "danger" : disk.selfTest?.running ? "neutral" : disk.selfTest?.latest?.result === "passed" ? "good" : undefined}>
                <span className="ui-mark" aria-hidden="true" />
                <code>{disk.device}</code>
                <span>{selfTestWords(disk.selfTest)}</span>
              </li>
            ))}
          </ul>
        )}
      <Switch
        checked={Boolean(schedule)}
        busy={saving}
        disabled={schedule === undefined || !may || tested.length === 0}
        onChange={(on) => void change(on)}
        label="A short self-test every week"
        description={schedule ? `Every disk tests itself ${schedule.cadence ?? "weekly"}; it takes a couple of minutes and the disks keep working.` : "Every disk tests itself early on Sunday morning; it takes a couple of minutes and the disks keep working."}
      />
      {error && <Notice tone="danger" live>{error}</Notice>}
    </Panel>
  );
}
