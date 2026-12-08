/**
 * A job's steps in words (M50): the server names them for itself ("preflight", "checkpoint",
 * "rerun"), and Activity showed those names with "completed" beside each.
 */
const stepNames: Record<string, string> = {
  preflight: "Checked the request", checkpoint: "Risk", rerun: "Ran again", retry: "More time", agent: "Asked by an agent", budget: "Time allowed",
  run: "Ran", verify: "Checked the result", approval: "Approval", rollback: "Rolled back", undo: "Undone",
};
export const stepWords = (name: string): string => stepNames[name] ?? name.replace(/[_-]+/g, " ");
const stateNames: Record<string, string> = { completed: "done", running: "running", failed: "failed", pending: "waiting", skipped: "skipped", cancelled: "cancelled", awaiting_approval: "waiting for approval" };
export const stateWords = (state: string): string => stateNames[state] ?? state.replace(/[_-]+/g, " ");
