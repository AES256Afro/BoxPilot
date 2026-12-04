/**
 * Cards that reach someone (M108), on screen: a question an agent asked back is answered under it;
 * an operator is told who stages a high-risk step, and asked before a dismiss takes the card off
 * the owner's page too; the Agents item counts the cards waiting.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSummary, Proposal, Run } from "./api";

const mocked = vi.hoisted(() => ({ followed: [] as unknown[] }));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    agentsApi: {
      ...actual.agentsApi,
      runs: vi.fn(async () => ({ runs: [], more: false })),
      ask: vi.fn(async () => mocked.followed[1]),
      decide: vi.fn(async (_csrf: string, id: string) => ({ id, state: "dismissed" })),
      conversation: vi.fn(async () => ({ kept: false, turns: 0, thread: null })),
      glance: vi.fn(async () => ({ enabled: true, paused: false, runnerOnline: true, digest: null, cardsWaiting: 4 })),
    },
    followRun: vi.fn((id: string, onEvent: (event: { event: "snapshot"; data: unknown }) => void) => {
      const run = mocked.followed.find((entry) => (entry as Run).id === id);
      if (run) onEvent({ event: "snapshot", data: run });
      return () => undefined;
    }),
  };
});

import { publishCardsWaiting, useReadCardsWaiting } from "../../shell/cardsWaiting";
import { ShellDock } from "../../shell/ShellNav";
import { agentsApi } from "./api";
import { Console } from "./Console";
import { ProposalCard } from "./ProposalCard";

afterEach(() => { cleanup(); mocked.followed = []; publishCardsWaiting(0); vi.clearAllMocks(); });

const now = Date.parse("2026-12-03T16:00:00Z");
const agentId = "11111111-1111-4111-8111-111111111111";
const live = { enabled: true, paused: false, pausedUntil: null, killedAt: null };
const helper = { id: agentId, name: "Tech Support", purpose: "Helps.", canAsk: true, canEdit: false, template: "it-support" } as unknown as AgentSummary;
const run = (id: string, extra: Partial<Run> = {}): Run => ({
  id, agentId, agentName: "Tech Support", version: 1, kind: "ask", trigger: {}, question: "My printer will not print", state: "completed", reason: null, readRole: "viewer",
  queuedAt: "2026-12-03T15:59:00Z", startedAt: "2026-12-03T15:59:00Z", finishedAt: "2026-12-03T15:59:30Z", answer: "Which printer do you mean?", outputKind: "question",
  usage: {}, flags: { clarify: true }, proposals: [], steps: [], requestedBy: "viewer-id", mine: true, ...extra,
} as unknown as Run);
const consoleFor = (shown: Run) => (
  <Console agents={[helper]} agentId={agentId} runId={shown.id} csrfToken="csrf" role="viewer" now={now} module={live} onSelectAgent={() => undefined} onStage={() => undefined} onRunFinished={() => undefined} />
);

describe("a question the agent asked back", () => {
  it("is answered under it, as a reply carrying the question and what was first asked", async () => {
    const asked = run("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const reply = run("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", { question: "The one in the office", state: "running", answer: null, outputKind: null, finishedAt: null, trigger: { about: { kind: "question", id: asked.id, title: "Tech Support's question back, when asked “My printer will not print”", text: "Which printer do you mean?" } } });
    mocked.followed = [asked, reply];
    render(consoleFor(asked));
    expect(await screen.findByText("Its question is below. Answer it there: your answer goes back with what you first asked.")).toBeTruthy();
    const field = screen.getByLabelText("Your answer");
    fireEvent.change(field, { target: { value: "The one in the office" } });
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(agentsApi.ask).toHaveBeenCalledWith("csrf", agentId, "The one in the office", { runId: asked.id }));
    expect(await screen.findByText("Answering Tech Support's question back, when asked “My printer will not print”")).toBeTruthy();
    expect(screen.queryByLabelText("Your answer")).toBeNull();
  });

  it("is not offered to someone who did not ask it", async () => {
    const theirs = run("cccccccc-cccc-4ccc-8ccc-cccccccccccc", { mine: false });
    mocked.followed = [theirs];
    render(consoleFor(theirs));
    expect(await screen.findByText("Its question is below. Ask again with the answer, and it picks up from here.")).toBeTruthy();
    expect(screen.queryByLabelText("Your answer")).toBeNull();
  });
});

describe("an operator's card with a high-risk step", () => {
  const card = {
    id: "card-1", kind: "plan", question: null, agentId, agentName: "App Doctor", runId: "run-1", source: "agent", title: "Bring Nextcloud back", reason: "It does not start.", dropped: [], flags: {}, state: "open", forRole: "operator",
    createdAt: "2026-12-03T00:00:00Z", expiresAt: "2026-12-10T00:00:00Z", jobIds: [],
    steps: [
      { operationId: "app.restore", title: "Restore Nextcloud", risk: "high", parameters: { id: "nextcloud" }, status: "ready" },
      { operationId: "app.action", title: "Restart Nextcloud", risk: "low", parameters: { id: "nextcloud", action: "restart" }, status: "ready" },
    ],
  } as unknown as Proposal;

  it("says the owner stages it, and asks before a dismiss takes the card off the owner's page", async () => {
    const decided = vi.fn();
    render(<ProposalCard proposal={card} csrfToken="csrf" role="operator" onStage={() => undefined} onDecided={decided} />);
    const [restore, restart] = screen.getAllByRole("listitem");
    expect(within(restore).getByText("the owner stages this")).toBeTruthy();
    expect(within(restore).queryByRole("button")).toBeNull();
    expect(within(restart).getByRole("button", { name: "Stage Restart Nextcloud" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByText(/The owner stages one of its steps\. Dismissed, the card leaves their page as well/)).toBeTruthy();
    expect(agentsApi.decide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("button", { name: "Dismiss for everyone" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss for everyone" }));
    await waitFor(() => expect(agentsApi.decide).toHaveBeenCalledWith("csrf", "card-1", "dismissed"));
  });

  it("is staged and dismissed by the owner as before", async () => {
    render(<ProposalCard proposal={card} csrfToken="csrf" role="owner" onStage={() => undefined} onDecided={() => undefined} />);
    expect(screen.queryByText("the owner stages this")).toBeNull();
    expect(screen.getByRole("button", { name: "Stage Restore Nextcloud" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(agentsApi.decide).toHaveBeenCalledWith("csrf", "card-1", "dismissed"));
  });
});

describe("the Agents item", () => {
  it("counts the cards waiting, as the glance or the Agents page last read them", () => {
    render(<ShellDock view="today" onSelect={() => undefined} />);
    const agents = () => screen.getByRole("button", { name: /^Agents/ });
    expect(agents().textContent).not.toMatch(/\d/);
    act(() => publishCardsWaiting(3));
    expect(agents().textContent).toContain("3");
    expect(agents().textContent).toContain("cards waiting");
    act(() => publishCardsWaiting(0));
    expect(agents().textContent).not.toMatch(/\d/);
  });

  it("is read by the shell once an operator or the owner signs in, and never for a viewer", async () => {
    const Shell = ({ role }: { role: string }) => { useReadCardsWaiting(role); return <ShellDock view="today" onSelect={() => undefined} />; };
    const { rerender } = render(<Shell role="viewer" />);
    expect(agentsApi.glance).not.toHaveBeenCalled();
    rerender(<Shell role="operator" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^Agents/ }).textContent).toContain("4"));
    expect(agentsApi.glance).toHaveBeenCalledTimes(1);
    // Shown again within a few minutes: not read again.
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(agentsApi.glance).toHaveBeenCalledTimes(1);
  });
});
