import { useMemo } from "react";
import { useFacts, valuesOf } from "../../home/facts";
import { uptime } from "../../home/format";
import { useHostVerdict } from "../../home/hostVerdict";
import { backupOperation } from "../../home/needs";
import { countOf } from "../../data";
import type { LookBarProps } from "../LookBar";
import "./status.css";

/*
 * The raygui look's status bar, along the bottom of every page as raygui's own GuiStatusBar is: how
 * long the server has been up, whether anything needs a look, the tailnet, the backup schedules and
 * the load. It only glances at the facts: Home keeps them fresh while it is open, and a figure
 * nothing has read yet is left out.
 */
export default function StatusBar({ role, now = Date.now }: LookBarProps) {
  const { facts } = useFacts({ active: false });
  const values = useMemo(() => valuesOf(facts), [facts]);
  const verdict = useHostVerdict(role, now);
  const inventory = values.inventory;
  const tailscale = inventory?.tailscale;
  const nightly = values.schedules?.filter((schedule) => schedule.enabled && backupOperation.test(schedule.operationId)).length;
  return (
    <div className="raygui-status" role="group" aria-label="Server status">
      {inventory && <span>{`Up ${uptime(inventory.uptimeSeconds)}`}</span>}
      {verdict.status && <span data-status={verdict.status}>{verdict.label}</span>}
      {tailscale?.installed && <span data-status={tailscale.connected ? undefined : "warning"}>{tailscale.connected ? "Tailnet up" : "Tailnet down"}</span>}
      {nightly !== undefined && <span>{nightly ? countOf(nightly, "backup schedule") : "No backup is scheduled"}</span>}
      {inventory && <span>{`Load ${inventory.load1.toFixed(2)} on ${countOf(inventory.cpuCount, "core")}`}</span>}
    </div>
  );
}
