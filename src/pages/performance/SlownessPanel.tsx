import { useState } from "react";
import { formatBytes } from "../../formatBytes";
import { inspectOperation } from "../../operations";
import { Button, Notice, Panel, Table, type Status, type TableColumn } from "../../ui";

/*
 * "Why is it slow right now?" (M60): the server reads the processors, memory and disks twice, a
 * second apart, and says which is holding work up and which processes are doing it. Operators and
 * the owner only: it names every process on the server (ADR-003).
 */

interface SlowProcess { pid: number; name: string; container?: string | null; cpuPercent: number; memoryBytes: number; readBytesPerSecond: number; writeBytesPerSecond: number }
interface SlowLine { resource: string; status: Status; words: string }
export interface Slowness {
  at: string;
  available: boolean;
  busiest?: SlowProcess[];
  disk?: SlowProcess[];
  explanation: { verdict: "slow" | "busy" | "clear" | "unknown"; lines: SlowLine[] };
}

const verdictChip: Record<Slowness["explanation"]["verdict"], { status: Status; label: string }> = {
  slow: { status: "danger", label: "Something is holding it up" },
  busy: { status: "warning", label: "Busy, not stuck" },
  clear: { status: "good", label: "Nothing is holding it up" },
  unknown: { status: "unknown", label: "Cannot tell" },
};

const who = (process: SlowProcess) => (
  <span className="performance-slow__who"><b>{process.name}</b>{process.container ? <small> in {process.container}</small> : null}</span>
);
const perSecond = (bytes: number) => `${formatBytes(bytes)}/s`;

const cpuColumns: TableColumn<SlowProcess>[] = [
  { id: "name", header: "Process", cell: who },
  { id: "cpu", header: "CPU", numeric: true, cell: (process) => `${process.cpuPercent}%` },
  { id: "memory", header: "Memory", numeric: true, cell: (process) => formatBytes(process.memoryBytes) },
];
const diskColumns: TableColumn<SlowProcess>[] = [
  { id: "name", header: "Process", cell: who },
  { id: "read", header: "Reads", numeric: true, cell: (process) => perSecond(process.readBytesPerSecond) },
  { id: "write", header: "Writes", numeric: true, cell: (process) => perSecond(process.writeBytesPerSecond) },
];

export function SlownessPanel() {
  const [reading, setReading] = useState<Slowness | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const look = async () => {
    setBusy(true);
    try {
      const { result } = await inspectOperation<Slowness>("system.slowness.inspect");
      if (!result?.explanation?.lines) throw new Error("The answer was incomplete");
      setReading(result);
      setError(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "The server could not be read");
    } finally {
      setBusy(false);
    }
  };
  const chip = reading ? verdictChip[reading.explanation.verdict] ?? verdictChip.unknown : null;
  return (
    <Panel
      className="performance-slow"
      title="Why is it slow?"
      count={chip ? { status: chip.status, label: chip.label } : undefined}
      meta={reading ? `read at ${new Date(reading.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "takes about two seconds"}
      actions={<Button onClick={() => void look()} busy={busy}>{reading ? "Read again" : "Find out"}</Button>}
    >
      {error && <Notice tone="danger" live className="performance-note" title="The server could not be read">{error}</Notice>}
      {!reading && !error && <p className="performance-slow__intro">Reads the processors, memory and disks twice, a second apart, and says which one is holding work up and which processes are using it.</p>}
      {reading && (
        <div className="performance-slow__body" aria-live="polite">
          <ul className="performance-slow__lines">
            {reading.explanation.lines.map((line) => (
              <li key={line.resource} className="performance-slow__line ui-marked" data-status={line.status}>
                <span className="ui-mark" aria-hidden="true" />
                <span>{line.words}</span>
              </li>
            ))}
          </ul>
          {(reading.busiest ?? []).length > 0 && <Table caption="Busiest processes in that second" showCaption columns={cpuColumns} rows={reading.busiest!} rowKey={(process) => String(process.pid)} />}
          {(reading.disk ?? []).length > 0 && <Table caption="Heaviest on the disks in that second" showCaption columns={diskColumns} rows={reading.disk!} rowKey={(process) => String(process.pid)} />}
        </div>
      )}
    </Panel>
  );
}
