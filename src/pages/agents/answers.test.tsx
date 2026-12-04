/**
 * Answers people can find again (M107), on screen: a viewer's own earlier questions, paged and
 * narrowed; Ctrl+Enter; Stop on their own question; Send to the owner; their conversation and its
 * Forget; the run in the address and a live line as it moves on; "How it found this" folded for
 * anyone but staff; Show all and Hide all; a page an answer names as a link to it; no Done on a
 * card for a viewer; "Ask about this" on a card.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openViewEvent } from "../../activityEvents";
import type { AgentSummary, Proposal, Run, RunStep } from "./api";

const mocked = vi.hoisted(() => ({
  pages: [] as Array<{ runs: unknown[]; more?: boolean }>,
  runsCalls: [] as Array<{ id: string; options: Record<string, unknown> }>,
  followed: [] as unknown[],
  conversation: { kept: true, turns: 10, thread: null } as unknown,
  sent: null as unknown,
  jobGone: false,
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    agentsApi: {
      ...actual.agentsApi,
      runs: vi.fn(async (id: string, options: Record<string, unknown> = {}) => { mocked.runsCalls.push({ id, options }); return mocked.pages.shift() ?? { runs: [], more: false }; }),
      ask: vi.fn(async (_csrf: string, _id: string, _question: string, about?: unknown) => {
        if (about && mocked.jobGone) throw new (await import("../../http")).ApiError("There is no job with that id", 404, "job_not_found");
        return mocked.followed[0];
      }),
      overview: vi.fn(async () => ({ module: { enabled: true }, agents: [{ id: "11111111-1111-4111-8111-111111111111", name: "Tech Support", template: "it-support", canAsk: true, paused: false }] })),
      sendToOwner: vi.fn(async () => mocked.sent),
      conversation: vi.fn(async () => mocked.conversation),
      forgetThread: vi.fn(async () => ({ forgotten: true })),
    },
    followRun: vi.fn((id: string, onEvent: (event: { event: "snapshot"; data: unknown }) => void) => {
      const run = mocked.followed.find((entry) => (entry as Run).id === id);
      if (run) onEvent({ event: "snapshot", data: run });
      return () => undefined;
    }),
  };
});

import { agentsApi } from "./api";
import { Console } from "./Console";
import { ProposalCard } from "./ProposalCard";
import { Prose } from "./Prose";
import { RunView } from "./Trace";
import { AskTechSupport } from "./AskTechSupport";

afterEach(() => { cleanup(); mocked.pages = []; mocked.runsCalls = []; mocked.followed = []; mocked.conversation = { kept: true, turns: 10, thread: null }; mocked.sent = null; mocked.jobGone = false; vi.clearAllMocks(); });

const now = Date.parse("2026-12-03T16:00:00Z");
const agentId = "11111111-1111-4111-8111-111111111111";
const live = { enabled: true, paused: false, pausedUntil: null, killedAt: null };
const helper = { id: agentId, name: "Tech Support", purpose: "Helps.", canAsk: true, canEdit: false, template: "it-support" } as unknown as AgentSummary;
const step = (seq: number, output: string): RunStep => ({ seq, kind: "tool", name: "storage.health", state: "done", input: { scope: "all" }, output, flags: {}, startedAt: "2026-12-03T15:59:00Z", durationMs: 100, tokensIn: null, tokensOut: null });
const run = (id: string, question: string, extra: Partial<Run> = {}): Run => ({
  id, agentId, agentName: "Tech Support", version: 1, kind: "ask", trigger: {}, question, state: "completed", reason: null, readRole: "viewer",
  queuedAt: "2026-12-03T15:59:00Z", startedAt: "2026-12-03T15:59:00Z", finishedAt: "2026-12-03T15:59:30Z", answer: `Answer to ${question}`, outputKind: "answer",
  usage: { modelMs: 8000 }, flags: {}, proposals: [], steps: [step(1, "root 42% used")], requestedBy: "viewer-id", ...extra,
} as unknown as Run);
const viewerConsole = (props: Partial<Parameters<typeof Console>[0]> = {}) => (
  <Console agents={[helper]} agentId={agentId} runId={null} csrfToken="csrf" role="viewer" now={now} module={live} onSelectAgent={() => undefined} onStage={() => undefined} onRunFinished={() => undefined} {...props} />
);

describe("a viewer's earlier questions", () => {
  it("lists their own, pages back with Show older, and narrows by the words typed", async () => {
    const first = run("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Is Jellyfin up?");
    const older = run("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Why is the disk full?");
    mocked.followed = [first, older];
    mocked.pages = [{ runs: [first], more: true }, { runs: [older], more: false }];
    render(viewerConsole());
    const panel = await screen.findByRole("region", { name: "Your earlier questions" });
    expect(await within(panel).findByText("Is Jellyfin up?")).toBeTruthy();
    // Staff pick a kind; a viewer's runs are all questions.
    expect(within(panel).queryByLabelText("Kind")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Show older" }));
    expect(await within(panel).findByText("Why is the disk full?")).toBeTruthy();
    expect(mocked.runsCalls.at(-1)?.options).toMatchObject({ before: first.id });
    expect(within(panel).queryByRole("button", { name: "Show older" })).toBeNull();
    mocked.pages = [{ runs: [older], more: false }];
    fireEvent.change(within(panel).getByLabelText("Words in the question"), { target: { value: "disk" } });
    await waitFor(() => expect(mocked.runsCalls.at(-1)?.options).toMatchObject({ q: "disk" }));
  });
});

describe("asking, stopping and sending", () => {
  it("asks on Ctrl+Enter and keeps the focus in the question box", async () => {
    mocked.followed = [run("99999999-9999-4999-8999-999999999999", "Is Pi-hole blocking?", { state: "queued", answer: null })];
    render(viewerConsole());
    const box = await screen.findByLabelText("Question");
    fireEvent.change(box, { target: { value: "Is Pi-hole blocking?" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(agentsApi.ask).toHaveBeenCalledWith("csrf", agentId, "Is Pi-hole blocking?"));
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("offers Stop on a viewer's own question and not on a run that is not theirs", async () => {
    const mine = run("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Mine", { state: "running", answer: null, finishedAt: null });
    mocked.followed = [mine];
    render(viewerConsole({ runId: mine.id }));
    expect(await screen.findByRole("button", { name: "Stop" })).toBeTruthy();
    cleanup();
    const theirs = { ...mine, requestedBy: null } as unknown as Run;
    mocked.followed = [theirs];
    render(viewerConsole({ runId: theirs.id }));
    await screen.findByText("Mine", { selector: ".agents-run__what" });
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("sends a finished answer of theirs to the owner once, and says so in place of the card", async () => {
    const mine = run("dddddddd-dddd-4ddd-8ddd-dddddddddddd", "Jellyfin will not load");
    mocked.followed = [mine];
    mocked.sent = { card: { id: "card-9", kind: "escalation", source: "person", flags: { sentBy: "viewer-id" }, title: "viewer sent you Tech Support's answer", reason: "", steps: [], dropped: [], state: "open", agentId, agentName: "Tech Support", runId: mine.id, question: null, forRole: "owner", createdAt: "", expiresAt: "", jobIds: [] } };
    const shown: Array<string | null> = [];
    render(viewerConsole({ runId: mine.id, onShowRun: (id) => shown.push(id) }));
    fireEvent.click(await screen.findByRole("button", { name: "Send to the owner" }));
    expect(await screen.findByText("Sent to the owner")).toBeTruthy();
    expect(agentsApi.sendToOwner).toHaveBeenCalledWith("csrf", mine.id);
    expect(screen.queryByText("viewer sent you Tech Support's answer")).toBeNull();
    // The run on show is written to the address, and a screen reader hears it answered.
    expect(shown).toContain(mine.id);
    expect(document.querySelector(".ui-visually-hidden[aria-live=polite]")?.textContent).toBe("Tech Support answered.");
    // One run view: it and the feedback under it are each keyed by the run, and the same key twice drew it three times.
    expect(document.querySelectorAll(".agents-run")).toHaveLength(1);
  });

  it("does not offer Send to the owner to the owner", async () => {
    const mine = run("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "Owner asks");
    mocked.followed = [mine];
    render(<Console agents={[{ ...helper, canEdit: true } as AgentSummary]} agentId={agentId} runId={mine.id} csrfToken="csrf" role="owner" owner now={now} module={live} onSelectAgent={() => undefined} onStage={() => undefined} onRunFinished={() => undefined} />);
    await screen.findByText("Answer to Owner asks");
    expect(screen.queryByRole("button", { name: "Send to the owner" })).toBeNull();
  });
});

describe("a person's own conversation", () => {
  it("says what the agent keeps of it, and forgets it on asking", async () => {
    mocked.conversation = { kept: true, turns: 10, thread: { summary: null, turns: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }, { role: "user", text: "c" }], updatedAt: "" } };
    render(viewerConsole());
    expect(await screen.findByText("Tech Support remembers your last 2 questions and its answers, and reads them with your next one.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Forget the conversation" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Forget the conversation" })).toBeNull());
    expect(agentsApi.forgetThread).toHaveBeenCalledWith("csrf", agentId);
  });
});

describe("the run view", () => {
  it("folds how it found the answer for anyone but staff, and opens it on a citation", () => {
    const answered = run("ffffffff-ffff-4fff-8fff-ffffffffffff", "Disk?", { answer: "Root is 42% used [T1].", trigger: { about: { kind: "run", id: "x", title: "Server Keeper's digest", text: "" } } });
    const view = render(<RunView run={answered} staff={false} />);
    expect(screen.getByText("About Server Keeper's digest")).toBeTruthy();
    const how = view.container.querySelector("details.agents-run__how") as HTMLDetailsElement;
    expect(how.open).toBe(false);
    expect(within(how).getByText("How it found this")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "T1: open it in the trace" }));
    expect(how.open).toBe(true);
    cleanup();
    const staffView = render(<RunView run={answered} />);
    expect(staffView.container.querySelector("details.agents-run__how")).toBeNull();
    expect(screen.getByRole("list", { name: "What the agent did" })).toBeTruthy();
  });

  it("copies a link that opens the run, and opens or closes every step at once", () => {
    const answered = run("12121212-1212-4121-8121-121212121212", "Disk?", { steps: [step(1, "first"), step(2, "second")] });
    render(<RunView run={answered} />);
    expect(screen.getByRole("button", { name: "Copy answer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy link to this run" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download trace" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getAllByRole("button", { name: "Hide" })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
    expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2);
  });

  it("says a question asked back is answered by asking again, with no card to look for", () => {
    render(<RunView run={run("13131313-1313-4131-8131-131313131313", "Which disk?", { outputKind: "question" })} />);
    expect(screen.getByText("Its question is below. Ask again with the answer, and it picks up from here.")).toBeTruthy();
    expect(screen.queryByText(/card/)).toBeNull();
  });
});

describe("a page an answer names", () => {
  it("is a link to that page, chosen from the navigation; a link the model wrote stays words", () => {
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, listen);
    try {
      render(<Prose text={"Free some room on the Storage page. See [the docs](javascript:alert(1)) or the Nonsense page."} />);
      fireEvent.click(screen.getByRole("button", { name: "the Storage page" }));
      expect(opened).toEqual([{ view: "storage", options: {} }]);
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.queryByRole("button", { name: /Nonsense/ })).toBeNull();
    } finally {
      window.removeEventListener(openViewEvent, listen);
    }
  });
});

describe("a card", () => {
  const card = { id: "card-1", kind: "escalation", question: null, agentId, agentName: "Tech Support", runId: "run-1", source: "agent", title: "Backups are late", reason: "Nothing ran last night.", steps: [], dropped: [], flags: {}, state: "open", forRole: "viewer", createdAt: "2026-12-03T00:00:00Z", expiresAt: "2026-12-10T00:00:00Z", jobIds: [] } as unknown as Proposal;

  it("has no Done for a viewer, and Done for staff", () => {
    render(<ProposalCard proposal={card} csrfToken="csrf" role="viewer" onStage={() => undefined} onDecided={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    cleanup();
    render(<ProposalCard proposal={card} csrfToken="csrf" role="operator" onStage={() => undefined} onDecided={() => undefined} />);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
  });

  it("asks about itself", () => {
    const asked: Proposal[] = [];
    render(<ProposalCard proposal={card} csrfToken="csrf" role="owner" onStage={() => undefined} onDecided={() => undefined} onAskAbout={(proposal) => asked.push(proposal)} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask about this" }));
    expect(asked.map((entry) => entry.id)).toEqual(["card-1"]);
  });
});

describe("Ask Tech Support on a failed job", () => {
  const ask = async () => {
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, listen);
    mocked.followed = [run("14141414-1414-4141-8141-141414141414", "Why did it fail?", { state: "queued", answer: null })];
    render(<AskTechSupport csrfToken="csrf" about={{ jobId: "job-1" }} question="Why did “Update Immich” fail, and what should I do?" />);
    fireEvent.click(await screen.findByRole("button", { name: "Ask Tech Support" }));
    expect((screen.getByLabelText("Question") as HTMLTextAreaElement).value).toBe("Why did “Update Immich” fail, and what should I do?");
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() => expect(opened).toHaveLength(1));
    window.removeEventListener(openViewEvent, listen);
    return opened[0];
  };

  it("asks with the job, then opens the answer on the Agents page", async () => {
    expect(await ask()).toEqual({ view: "agents", options: { tab: "test", agent: agentId, run: "14141414-1414-4141-8141-141414141414" } });
    expect(agentsApi.ask).toHaveBeenCalledWith("csrf", agentId, "Why did “Update Immich” fail, and what should I do?", { jobId: "job-1" });
  });

  it("asks without the job when the job is gone, since the question names it", async () => {
    mocked.jobGone = true;
    await ask();
    expect(vi.mocked(agentsApi.ask).mock.calls.map((call) => call[3])).toEqual([{ jobId: "job-1" }, undefined]);
  });
});
