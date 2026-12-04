/**
 * An evaluation that measures the job (M109), on screen: the questions on screen are the ones run,
 * each agent's drafts survive choosing another, an expected word already in the question is
 * pointed out before saving, and a right answer can be asked every night.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSummary, Evaluation as EvaluationState, Question, Run } from "./api";

const mocked = vi.hoisted(() => ({
  states: new Map<string, unknown>(),
  calls: [] as string[],
  refuseSave: false,
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    agentsApi: {
      ...actual.agentsApi,
      evaluation: vi.fn(async (id: string) => mocked.states.get(id)),
      saveEvaluation: vi.fn(async (_csrf: string, id: string, questions: Question[]) => {
        mocked.calls.push(`save ${id}`);
        if (mocked.refuseSave) throw new Error('Question 1: "root" is in the question itself');
        const next = { ...(mocked.states.get(id) as object), questions };
        mocked.states.set(id, next);
        return next;
      }),
      runEvaluation: vi.fn(async (_csrf: string, id: string) => { mocked.calls.push(`run ${id}`); return { id: "e1", state: "running", results: [] }; }),
      feedback: vi.fn(async (_csrf: string, _runId: string, verdict: string, _note?: string, expect?: string[]) => {
        mocked.calls.push(`feedback ${verdict} ${(expect ?? []).join("|")}`);
        return { verdict, note: null, mine: true, ...(expect?.length ? { addedToEvaluation: { questionId: "q9" } } : {}) };
      }),
      runs: vi.fn(async () => ({ runs: [], more: false })),
      conversation: vi.fn(async () => ({ kept: false, turns: 0, thread: null })),
    },
    followRun: vi.fn((_id: string, onEvent: (event: { event: "snapshot"; data: unknown }) => void) => { onEvent({ event: "snapshot", data: answered }); return () => undefined; }),
  };
});

import { agentsApi } from "./api";
import { Console } from "./Console";
import { Evaluation } from "./Evaluation";

afterEach(() => { cleanup(); mocked.states.clear(); mocked.calls = []; mocked.refuseSave = false; vi.clearAllMocks(); });

const steve = { id: "11111111-1111-4111-8111-111111111111", name: "Steve", canEdit: true, canAsk: true } as unknown as AgentSummary;
const watcher = { id: "33333333-3333-4333-8333-333333333333", name: "Pi-hole Watcher", canEdit: true } as unknown as AgentSummary;
const live = { enabled: true, paused: false, pausedUntil: null, killedAt: null };
const now = Date.parse("2026-12-03T16:00:00Z");
const saved = (question: string): EvaluationState => ({ questions: [{ id: "q1", question, expect: { includes: ["Backups tab"] } }], runs: [], canEdit: true });
const props = { agents: [steve, watcher], csrfToken: "csrf", now, module: live, onSelectAgent: () => undefined, onOpenRun: () => undefined };

describe("the questions on screen", () => {
  it("are saved before they are run, and nothing runs when the save is refused", async () => {
    mocked.states.set(steve.id, saved("How do I restore an app?"));
    const dirty = vi.fn();
    render(<Evaluation {...props} agentId={steve.id} onDirty={dirty} />);
    const field = await screen.findByDisplayValue("How do I restore an app?");
    expect(screen.getByRole("button", { name: "Run the evaluation now" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save the questions" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "How do I restore Nextcloud?" } });
    expect(dirty).toHaveBeenLastCalledWith(true);
    mocked.refuseSave = true;
    fireEvent.click(screen.getByRole("button", { name: "Save and run now" }));
    expect(await screen.findByText(/"root" is in the question itself/)).toBeTruthy();
    expect(mocked.calls).toEqual([`save ${steve.id}`]);
    mocked.refuseSave = false;
    fireEvent.click(screen.getByRole("button", { name: "Save and run now" }));
    await waitFor(() => expect(mocked.calls).toEqual([`save ${steve.id}`, `save ${steve.id}`, `run ${steve.id}`]));
    expect(await screen.findByText(/^The questions are saved\. The evaluation is running/)).toBeTruthy();
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole("button", { name: "Run the evaluation now" })).toBeTruthy();
  });

  it("say they were saved when the run after the save is refused", async () => {
    mocked.states.set(steve.id, saved("How do I restore an app?"));
    vi.mocked(agentsApi.runEvaluation).mockRejectedValueOnce(new Error("An evaluation ran in the last hour. Try again later."));
    render(<Evaluation {...props} agentId={steve.id} />);
    fireEvent.change(await screen.findByDisplayValue("How do I restore an app?"), { target: { value: "How do I restore Nextcloud?" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and run now" }));
    expect(await screen.findByText("The questions are saved. An evaluation ran in the last hour. Try again later.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run the evaluation now" })).toBeTruthy();
  });

  it("are kept for each agent when another is chosen, and still count as changed", async () => {
    mocked.states.set(steve.id, saved("How do I restore an app?"));
    mocked.states.set(watcher.id, saved("Is Pi-hole blocking?"));
    const dirty = vi.fn();
    const view = render(<Evaluation {...props} agentId={steve.id} onDirty={dirty} />);
    fireEvent.change(await screen.findByDisplayValue("How do I restore an app?"), { target: { value: "How do I restore Jellyfin?" } });
    view.rerender(<Evaluation {...props} agentId={watcher.id} onDirty={dirty} />);
    await screen.findByDisplayValue("Is Pi-hole blocking?");
    // Steve's change is not lost, and not saved: leaving the tab would still drop it.
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole("button", { name: "Run the evaluation now" })).toBeTruthy();
    view.rerender(<Evaluation {...props} agentId={steve.id} onDirty={dirty} />);
    expect(await screen.findByDisplayValue("How do I restore Jellyfin?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save and run now" })).toBeTruthy();
  });

  it("point out an expected word the question already holds", async () => {
    mocked.states.set(steve.id, saved("How do I restore an app?"));
    render(<Evaluation {...props} agentId={steve.id} />);
    await screen.findByDisplayValue("How do I restore an app?");
    fireEvent.change(screen.getByLabelText("Expected answer"), { target: { value: "Backups tab, RESTORE" } });
    expect(screen.getByText("“RESTORE” is in the question: an answer that repeats the question holds it. Pick words only a right answer holds, or a fact.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Expected answer"), { target: { value: "Backups tab" } });
    expect(screen.queryByText(/is in the question:/)).toBeNull();
  });

  it("offer the two facts that test a job, not a lookup", async () => {
    mocked.states.set(steve.id, saved("Which filesystem fills first?"));
    render(<Evaluation {...props} agentId={steve.id} />);
    await screen.findByDisplayValue("Which filesystem fills first?");
    const kinds = screen.getByRole("combobox", { name: "Right means" }) as HTMLSelectElement;
    const labels = [...kinds.options].map((option) => option.textContent);
    expect(labels).toContain("The answer says which filesystem is closest to full");
    expect(labels).toContain("The answer says whether root may log in over SSH");
  });
});

const answered = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", agentId: steve.id, agentName: "Steve", version: 1, kind: "ask", trigger: {}, question: "Where are the backups kept?", state: "completed", reason: null, readRole: "owner",
  queuedAt: "2026-12-03T15:59:00Z", startedAt: "2026-12-03T15:59:00Z", finishedAt: "2026-12-03T15:59:30Z", answer: "In /srv/backups, one folder per app.", outputKind: "answer",
  usage: {}, flags: {}, proposals: [], steps: [], requestedBy: "owner-id", mine: true, feedback: null,
} as unknown as Run;

describe("a right answer", () => {
  it("can be asked every night, with words it holds, by whoever may change the agent", async () => {
    render(<Console agents={[steve]} agentId={steve.id} runId={answered.id} csrfToken="csrf" role="owner" now={now} module={live} onSelectAgent={() => undefined} onStage={() => undefined} onRunFinished={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Right" }));
    await waitFor(() => expect(mocked.calls).toEqual(["feedback up "]));
    fireEvent.click(await screen.findByRole("button", { name: "Ask this every night" }));
    const add = screen.getByRole("button", { name: "Add it to the evaluation" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Words this answer holds"), { target: { value: "/srv/backups, folder per app" } });
    fireEvent.click(add);
    await waitFor(() => expect(mocked.calls).toEqual(["feedback up ", "feedback up /srv/backups|folder per app"]));
    expect(await screen.findByText("The question is one of its golden questions now: every evaluation asks it again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask this every night" })).toBeNull();
  });

  it("is not offered as a question to someone who may not change the agent", async () => {
    render(<Console agents={[{ ...steve, canEdit: false } as AgentSummary]} agentId={steve.id} runId={answered.id} csrfToken="csrf" role="viewer" now={now} module={live} onSelectAgent={() => undefined} onStage={() => undefined} onRunFinished={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Right" }));
    await waitFor(() => expect(mocked.calls).toEqual(["feedback up "]));
    expect(screen.queryByRole("button", { name: "Ask this every night" })).toBeNull();
  });
});
