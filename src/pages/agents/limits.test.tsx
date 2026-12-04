/**
 * M67.2 on the page: a limit card with the raise on it, each limit drawn against what the last runs
 * used, how full the context was, the last fourteen runs on an agent's row, and Delete on the row of
 * an agent never set up.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentList } from "./AgentList";
import type { AgentSummary, Overview, Proposal, RecentRun } from "./api";
import { limitAmount } from "./format";
import { ContextUse, PerRunUse, RunStrip, TodayUse, contextWords } from "./LimitUse";
import { ProposalCard } from "./ProposalCard";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const now = Date.parse("2026-09-29T10:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

/** Every call the page makes, answered from `routes` by "METHOD /path"; anything else is a 500. */
function serve(routes: Record<string, (body: unknown) => Promise<Response>>) {
  const calls: Array<{ method: string; path: string }> = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input.toString(), "http://boxpilot.test").pathname;
    const method = init?.method ?? "GET";
    calls.push({ method, path });
    const route = routes[`${method} ${path}`];
    return route ? route(init?.body ? JSON.parse(String(init.body)) : undefined) : json({ error: `unexpected ${method} ${path}` }, 500);
  }));
  return calls;
}

describe("a limit's figure in words", () => {
  it("is said in the unit the field is typed in", () => {
    expect(limitAmount("stepsPerRun", 12)).toBe("12");
    expect(limitAmount("runsPerDay", 18)).toBe("18");
    expect(limitAmount("tokensPerRun", 36_000)).toBe("36,000 tokens");
    expect(limitAmount("runSeconds", 1_500)).toBe("25 minutes");
    expect(limitAmount("runSeconds", 60)).toBe("1 minute");
    expect(limitAmount("modelSecondsPerDay", 5_400)).toBe("90 minutes");
  });
});

describe("a limit card with the raise on it", () => {
  const card: Proposal = {
    id: "card-9", kind: "escalation", question: null, agentId: "agent-1", agentName: "Environment Scout", runId: "run-9", source: "agent",
    title: "Environment Scout needs you to look", reason: "It reached its limit of 8 tool rounds a run before it finished.", steps: [], dropped: [], flags: {},
    raise: { field: "stepsPerRun", from: 8, to: 12 }, state: "open", forRole: "owner", createdAt: ago(30), expiresAt: ago(-7 * 24 * 60), jobIds: [],
  };

  it("raises the limit in one press, says what it did, and hands back the card as done", async () => {
    const calls = serve({ "POST /api/v1/agents/proposals/card-9/raise": () => json({ raised: true, field: "stepsPerRun", from: 8, to: 12, card: { ...card, state: "dismissed", raise: null } }) });
    const decided = vi.fn();
    const raised = vi.fn();
    render(<ProposalCard proposal={card} csrfToken="csrf" role="owner" now={now} onStage={vi.fn()} onDecided={decided} onRaised={raised} />);
    fireEvent.click(screen.getByRole("button", { name: "Raise tool rounds to 12" }));
    await waitFor(() => expect(decided).toHaveBeenCalledWith(expect.objectContaining({ id: "card-9", state: "dismissed" })));
    expect(raised).toHaveBeenCalledWith("Environment Scout: tool rounds raised from 8 to 12, saved as a new version.");
    expect(calls).toEqual([{ method: "POST", path: "/api/v1/agents/proposals/card-9/raise" }]);
  });

  it("says when the limit already stood at the raise, and in each limit's own unit", async () => {
    serve({ "POST /api/v1/agents/proposals/card-9/raise": () => json({ raised: false, field: "tokensPerRun", from: 40_000, to: 36_000, card: { ...card, state: "dismissed", raise: null } }) });
    const raised = vi.fn();
    render(<ProposalCard proposal={{ ...card, raise: { field: "tokensPerRun", from: 24_000, to: 36_000 } }} csrfToken="csrf" role="owner" now={now} onStage={vi.fn()} onDecided={vi.fn()} onRaised={raised} />);
    fireEvent.click(screen.getByRole("button", { name: "Raise reading room to 36,000 tokens" }));
    await waitFor(() => expect(raised).toHaveBeenCalledWith("Environment Scout: reading room already stands at 40,000 tokens. The card is done."));
  });

  it("keeps the card and says why when the server refuses", async () => {
    serve({ "POST /api/v1/agents/proposals/card-9/raise": () => json({ error: "Only the owner and the operator who made it may edit an agent", code: "forbidden" }, 403) });
    const decided = vi.fn();
    render(<ProposalCard proposal={card} csrfToken="csrf" role="operator" now={now} onStage={vi.fn()} onDecided={decided} />);
    fireEvent.click(screen.getByRole("button", { name: "Raise tool rounds to 12" }));
    expect(await screen.findByText("Only the owner and the operator who made it may edit an agent")).toBeTruthy();
    expect(decided).not.toHaveBeenCalled();
  });

  it("offers no raise where the server sent none, nor to a viewer", () => {
    serve({});
    const { rerender } = render(<ProposalCard proposal={{ ...card, raise: null }} csrfToken="csrf" role="owner" now={now} onStage={vi.fn()} onDecided={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /^Raise/ })).toBeNull();
    rerender(<ProposalCard proposal={card} csrfToken="csrf" role="viewer" now={now} onStage={vi.fn()} onDecided={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /^Raise/ })).toBeNull();
  });
});

describe("each limit against what the last runs used", () => {
  const words = (node: HTMLElement) => node.textContent?.replace(/\s+/g, " ").trim();

  it("says the most and the typical, and how many stopped there, against the figure in the field", () => {
    const { container, rerender } = render(<PerRunUse field="stepsPerRun" use={{ most: 8, typical: 3, stopped: 1, of: 14 }} limit={8} />);
    const line = container.querySelector(".agents-use") as HTMLElement;
    expect(words(line)).toBe("Its last 14 runs: up to 8 rounds, usually 3 rounds; 1 stopped at this limit.");
    expect(line.dataset.status).toBe("danger");
    expect((container.querySelector(".agents-use__most") as HTMLElement).style.width).toBe("100%");
    // Raised in the form to 12: the same runs, drawn against the new figure.
    rerender(<PerRunUse field="stepsPerRun" use={{ most: 8, typical: 3, stopped: 0, of: 14 }} limit={12} />);
    expect((container.querySelector(".agents-use") as HTMLElement).dataset.status).toBe("good");
    expect((container.querySelector(".agents-use__most") as HTMLElement).style.width).toBe(`${(8 / 12) * 100}%`);
    expect((container.querySelector(".agents-use__typical") as HTMLElement).style.left).toBe("25%");
    rerender(<PerRunUse field="stepsPerRun" use={{ most: 10, typical: 3, stopped: 0, of: 14 }} limit={12} />);
    expect((container.querySelector(".agents-use") as HTMLElement).dataset.status).toBe("warning");
    // Lowered below what a run used: said, and drawn as the danger.
    rerender(<PerRunUse field="stepsPerRun" use={{ most: 8, typical: 3, stopped: 0, of: 14 }} limit={4} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("Its last 14 runs: up to 8 rounds, usually 3 rounds; more than this allows.");
    expect((container.querySelector(".agents-use") as HTMLElement).dataset.status).toBe("danger");
    // The bar stops at the end of its track.
    expect((container.querySelector(".agents-use__most") as HTMLElement).style.width).toBe("100%");
    // Runs that stopped here are the news; past the figure goes without saying.
    rerender(<PerRunUse field="stepsPerRun" use={{ most: 8, typical: 3, stopped: 2, of: 14 }} limit={4} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("Its last 14 runs: up to 8 rounds, usually 3 rounds; 2 stopped at this limit.");
  });

  it("says tokens and time in their units, one run as itself, and nothing with no runs", () => {
    const { container, rerender } = render(<PerRunUse field="tokensPerRun" use={{ most: 9_100, typical: 4_000, stopped: 0, of: 3 }} limit={24_000} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("Its last 3 runs: up to 9,100 tokens, usually 4,000 tokens.");
    rerender(<PerRunUse field="runSeconds" use={{ most: 300, typical: 300, stopped: 0, of: 1 }} limit={900} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("Its last run: 5 min.");
    rerender(<PerRunUse field="runSeconds" use={null} limit={900} />);
    expect(container.querySelector(".agents-use")).toBeNull();
    rerender(<PerRunUse field="runSeconds" use={{ most: 0, typical: 0, stopped: 0, of: 0 }} limit={900} />);
    expect(container.querySelector(".agents-use")).toBeNull();
  });

  it("draws a day's limits against today", () => {
    const today = { runsUsed: 11, runsPerDay: 12, modelSecondsUsed: 120, modelSecondsPerDay: 1_800, tokensUsed: 9_000 };
    const { container, rerender } = render(<TodayUse field="runsPerDay" today={today} limit={12} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("Today: 11 of 12 runs.");
    expect((container.querySelector(".agents-use") as HTMLElement).dataset.status).toBe("warning");
    rerender(<TodayUse field="modelSecondsPerDay" today={today} limit={1_800} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("Today: 2 min of 30 min.");
    rerender(<TodayUse field="modelSecondsPerDay" today={null} limit={1_800} />);
    expect(container.querySelector(".agents-use")).toBeNull();
  });

  it("says how full the model's context was, and where that is set", () => {
    const { container, rerender } = render(<ContextUse use={{ most: 15_000, typical: 9_000, stopped: 2, of: 14, size: 16_384 }} />);
    expect(words(container.querySelector(".agents-use") as HTMLElement)).toBe("The model's context: its fullest run filled 15,000 of 16,384 tokens (92%), usually 55%; 2 answered early because it was full. It is this server's, set on the Usage tab.");
    rerender(<ContextUse use={{ most: 15_000, typical: 9_000, stopped: 0, of: 14, size: 0 }} />);
    expect(container.querySelector(".agents-use")).toBeNull();
    expect(contextWords({ contextPeak: 9_800, contextTokens: 16_384 })).toBe("9,800 of 16,384 (60%)");
    for (const usage of [{}, { contextPeak: 9_800 }, { contextPeak: 0, contextTokens: 16_384 }, { contextPeak: 9_800, contextTokens: 0 }, { contextPeak: Number.NaN, contextTokens: 16_384 }, null]) expect(contextWords(usage)).toBeNull();
  });
});

describe("an agent's row", () => {
  const recent = (count: number): RecentRun[] => Array.from({ length: count }, (_, index) => ({
    id: `run-${index}`, kind: "schedule", finishedAt: ago(count - index), stoppedAt: index === count - 1 ? "stepsPerRun" : null,
    state: index === 3 ? "failed" : index === 5 ? "degraded" : "completed",
  }));
  const agent = (extra: Partial<AgentSummary> = {}): AgentSummary => ({
    id: "agent-1", name: "Server Keeper", template: "server-keeper", version: 2, purpose: "Knows this server.", paused: false, pausedUntil: null, status: "idle", canEdit: true, canAsk: true,
    createdAt: ago(600), updatedAt: ago(60), lastRun: { id: "run-13", kind: "schedule", state: "completed", finishedAt: ago(1) }, recent: recent(14), nextRunAt: null, waitsForQuietHours: false,
    budgetToday: { runsUsed: 3, runsPerDay: 24, modelSecondsUsed: 42, modelSecondsPerDay: 1800, tokensUsed: 4000 }, toolsOn: 3,
    triggers: { ask: true, schedule: null, events: [], webhook: false }, audience: ["owner"], ...extra,
  });
  const overview = (agents: AgentSummary[]): Overview => ({
    module: { enabled: true, paused: false, pausedUntil: null, killedAt: null, quietHours: { start: "02:00", end: "06:00" }, inQuietHours: false, notify: true },
    runner: { online: true }, agents, queue: { queued: 0, running: 0, dropped: 0 }, cardsWaiting: 0, can: { create: true, configure: true, pause: true },
  } as unknown as Overview);
  const list = (agents: AgentSummary[], extra: Partial<Parameters<typeof AgentList>[0]> = {}) => {
    const onOpen = vi.fn();
    render(<AgentList overview={overview(agents)} proposals={[]} glance={null} csrfToken="csrf" role="owner" now={now} onOpen={onOpen} onNew={vi.fn()} onPause={vi.fn()} onResume={vi.fn()} onStage={vi.fn()} onProposalDecided={vi.fn()} onTurnOn={null} {...extra} />);
    return onOpen;
  };

  it("shows its last fourteen runs as one strip that opens its runs, and its last run opens on a press", () => {
    serve({});
    const onOpen = list([agent()]);
    const strip = screen.getByRole("button", { name: "Server Keeper's last 14 runs: 12 answered, 1 failed, 1 facts only; 1 stopped at a limit. Open its runs." });
    const marks = strip.querySelectorAll(".agents-strip__run");
    expect(marks).toHaveLength(14);
    expect([...marks].map((mark) => (mark as HTMLElement).dataset.status)).toEqual(["good", "good", "good", "danger", "good", "warning", "good", "good", "good", "good", "good", "good", "good", "good"]);
    expect((marks[13] as HTMLElement).dataset.stopped).toBe("");
    expect(marks[13].getAttribute("title")).toBe("answered, stopped at its tool rounds");
    expect((marks[0] as HTMLElement).dataset.stopped).toBeUndefined();
    fireEvent.click(strip);
    expect(onOpen).toHaveBeenLastCalledWith("agent-1", "test");
    fireEvent.click(screen.getByRole("button", { name: /^Open Server Keeper's last run: answered/ }));
    expect(onOpen).toHaveBeenLastCalledWith("agent-1", "test", "run-13");
  });

  it("draws no strip for an agent with no runs of work", () => {
    serve({});
    list([agent({ recent: [], lastRun: null }), agent({ id: "agent-2", name: "Older", recent: undefined })]);
    expect(document.querySelector(".agents-strip")).toBeNull();
    const { container } = render(<RunStrip agent={{ name: "Lone", recent: [recent(1)[0]] }} onOpen={vi.fn()} />);
    expect(within(container).getByRole("button").getAttribute("aria-label")).toBe("Lone's last run: 1 answered; 1 stopped at a limit. Open its runs.");
  });

  it("offers Delete only on an agent never set up, and deletes it once asked", async () => {
    const calls = serve({ "DELETE /api/v1/agents/agent-2": () => json({ deleted: true }) });
    const deleted = vi.fn();
    list([agent(), agent({ id: "agent-2", name: "New agent", version: 1, lastRun: null, recent: [], neverSetUp: true })], { onDeleted: deleted });
    expect(screen.queryByRole("button", { name: "Delete Server Keeper" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete New agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete New agent?" });
    expect(within(dialog).getByText("It was made and never changed or run, so there is no work of its to lose. This cannot be undone.")).toBeTruthy();
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-2" })));
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([{ method: "DELETE", path: "/api/v1/agents/agent-2" }]);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete New agent?" })).toBeNull());
  });

  it("keeps the dialog open and says why when the delete is refused", async () => {
    serve({ "DELETE /api/v1/agents/agent-2": () => json({ error: "Only the owner and the operator who made it may edit an agent" }, 403) });
    const deleted = vi.fn();
    list([agent({ id: "agent-2", name: "New agent", version: 1, neverSetUp: true })], { onDeleted: deleted });
    fireEvent.click(screen.getByRole("button", { name: "Delete New agent" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete New agent?" })).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Only the owner and the operator who made it may edit an agent")).toBeTruthy();
    expect(deleted).not.toHaveBeenCalled();
  });
});
