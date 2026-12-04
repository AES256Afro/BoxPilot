import type { ReactNode } from "react";
import { Button, Select, StatusChip } from "../../ui";
import type { AgentSummary } from "./api";
import { agentState } from "./format";

/*
 * Which agent the Build, Test, Memory and Evaluation tabs are about, in one place under the tabs
 * (M111, audit design 3.2). The agent was a page-wide choice already (?agent= in the address, kept
 * from tab to tab), but each tab drew its own picker in its own spot: a form field on Test, the
 * first panel on Memory, the fourth panel down on Evaluation, and none on Build with one agent. The
 * bar carries the agent's state and Pause, so the four tabs read as one agent's pages.
 */

export interface AgentBarProps {
  /** The agents this tab is for: those a person may ask on Test, may change on Memory and Evaluation. */
  agents: AgentSummary[];
  agentId: string | null;
  onPick: (agentId: string) => void;
  /** Said in the picker while none is chosen (Build, before a template is picked). */
  placeholder?: string;
  canPause?: boolean;
  onPause?: (agent: AgentSummary) => void;
  onResume?: (agent: AgentSummary) => void;
  /** This tab's own actions about the agent (Build: Make a copy, New agent). */
  children?: ReactNode;
}

export function AgentBar({ agents, agentId, onPick, placeholder, canPause = false, onPause, onResume, children }: AgentBarProps) {
  if (!agents.length) return null;
  const agent = agents.find((entry) => entry.id === agentId) ?? null;
  const state = agent ? agentState(agent.status) : null;
  return (
    <div className="agents-bar" role="group" aria-label="Agent">
      <Select aria-label="Which agent" value={agent?.id ?? ""} placeholder={placeholder} onValueChange={(id) => { if (id) onPick(id); }}
        options={agents.map((entry) => ({ value: entry.id, label: entry.name }))} />
      {agent && state && <StatusChip status={state.status}>{state.label}</StatusChip>}
      {agent && canPause && agent.status !== "off" && agent.status !== "module-paused" && (agent.paused
        ? onResume && <Button variant="ghost" onClick={() => onResume(agent)}>Resume</Button>
        : onPause && <Button variant="ghost" onClick={() => onPause(agent)}>Pause</Button>)}
      {children && <span className="agents-bar__actions">{children}</span>}
    </div>
  );
}
