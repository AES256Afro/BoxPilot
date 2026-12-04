// What the agents service (server/agents/service.mjs) hands each of its factories. One place, so the
// fifteen factories that take an audit writer or a person's id and role say it the same way.
export {};

declare global {
  namespace BoxPilot.Agents {
    /** Writes one entry to the audit log. */
    type Audit = (type: string, entry: object) => void;
    /** The account a caller acts as, with the role it holds. */
    type PersonOf = (caller: any) => { id: string; role: string };
    /** The injected clock. */
    type Now = () => Date;
    /** Pushes an event to the people watching a run. */
    type Emit = (runId: string, event: string, data: any) => void;
    /** Removes secrets from text before it is kept or shown. */
    type Redact = (text: string) => string;
  }
}
