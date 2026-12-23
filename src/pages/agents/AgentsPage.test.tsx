import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "../../ownerPassword";
import AgentsPage from "./AgentsPage";
import type { AgentDetail, AgentSpec, Catalog, Overview, Proposal, Run, RuntimeState, Usage } from "./api";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });
beforeEach(() => { window.history.replaceState(null, "", "/?view=agents"); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const now = Date.parse("2026-09-29T10:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

const keeperId = "11111111-1111-4111-8111-111111111111";
const helperId = "22222222-2222-4222-8222-222222222222";
const spec: AgentSpec = {
  name: "Server Keeper", purpose: "Knows this server.", job: "Keep a picture of this server.", successCriteria: ["Names the server"],
  prompt: { rules: ["Look before you answer."], steps: ["Read the facts"], output: { format: "text", fields: [], style: "" }, escalate: [] },
  instructions: "Look before you answer.\nCite the tools.",
  audience: ["owner", "operator"], knowledge: { docs: true, registry: true, catalog: true, notes: true, documents: true },
  tools: { "server.facts": "auto", "logs.query": "ask", "plan.propose": "auto" },
  triggers: { ask: true, schedule: { every: "daily", hour: 5, minute: 30, weekday: null, quietHours: true }, events: ["health.alert"], webhook: false },
  budget: { runsPerDay: 24, modelSecondsPerDay: 1800, stepsPerRun: 6, tokensPerRun: 12000, runSeconds: 600 },
  outputs: { notes: true, digest: true, notify: "important", proposals: true },
  memory: { enabled: true, freshDays: 14, maxNotes: 80, share: true, threads: true, turns: 6 },
  escalation: { lowConfidence: true, limits: true, actions: true, risk: true },
  allow: { apps: "*", operations: "*" },
  model: { thinking: false },
  orchestration: { supervisor: true, delegates: "*", maxDepth: 2 },
};
const summary = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, template: "server-keeper", version: 2, purpose: `${name} knows things.`, paused: false, pausedUntil: null, status: "idle", canEdit: true, canAsk: true,
  createdAt: ago(600), updatedAt: ago(60), lastRun: { id: "run-1", kind: "ask", state: "completed", finishedAt: ago(5) }, nextRunAt: null, waitsForQuietHours: true,
  budgetToday: { runsUsed: 3, runsPerDay: 24, modelSecondsUsed: 42, modelSecondsPerDay: 1800, tokensUsed: 4000 }, toolsOn: 3, triggers: spec.triggers, audience: spec.audience, ...extra,
});
const module = { enabled: true, paused: false, pausedUntil: null, killedAt: null, quietHours: { start: "02:00", end: "06:00" }, inQuietHours: false, notify: true };
const runner = { online: true, lastSeenAt: ago(0), version: "1.135.0", startedAt: ago(120), hostBusy: false, usage: { state: "idle", cpuPercent: 0.4, memoryBytes: 180e6, memoryPeakBytes: 3e9, cpuQuotaPercent: 100, memoryMaxBytes: 8 * 1024 ** 3, throttledMs: 0, modelLoaded: false, model: null, cgroup: true, readAt: ago(0) } };
const overview = (extra: Partial<Overview> = {}): Overview => ({
  module, runner, agents: [summary(keeperId, "Server Keeper"), summary(helperId, "IT Support helper", { template: "it-support", lastRun: null, triggers: { ask: true, schedule: null, events: [], webhook: false } })] as Overview["agents"],
  queue: { queued: 0, running: 0, dropped: 0 }, cardsWaiting: 1, can: { create: true, configure: true, pause: true }, ...extra,
});
const proposal: Proposal = {
  id: "33333333-3333-4333-8333-333333333333", kind: "plan", question: null, agentId: keeperId, agentName: "Server Keeper", runId: "run-1", source: "agent", title: "Back up Vaultwarden", reason: "It has never been backed up.",
  steps: [{ operationId: "app.backup", title: "Back up application data", risk: "medium", readOnly: false, approval: "Preview, then confirm", typedConfirmation: false, parameters: { id: "vaultwarden" }, why: "No backup exists." }],
  dropped: [], flags: {}, state: "open", forRole: "owner", createdAt: ago(10), expiresAt: ago(-60 * 24), jobIds: [],
};
const catalog: Catalog = {
  templates: [
    { id: "server-keeper", title: "Server Keeper", summary: "The resident agent.", spec, questions: [] },
    { id: "blank", title: "Blank", summary: "Start from nothing.", spec: { ...spec, name: "New agent", triggers: { ask: true, schedule: null, events: [], webhook: false } }, questions: [] },
  ],
  tools: [
    { id: "server.facts", fn: "server_facts", title: "Server facts", description: "Name, system, load.", category: "boxpilot", categoryTitle: "BoxPilot's reads", role: "viewer", cost: "cheap", writes: null, defaultOff: false, params: [] },
    { id: "logs.query", fn: "logs_query", title: "Logs", description: "Bounded logs.", category: "boxpilot", categoryTitle: "BoxPilot's reads", role: "operator", cost: "moderate", writes: null, defaultOff: false, params: [] },
    { id: "plan.propose", fn: "plan_propose", title: "Propose a plan", description: "A card.", category: "action", categoryTitle: "Actions", role: "viewer", cost: "cheap", writes: "cards", defaultOff: false, params: [] },
    { id: "web.search", fn: "web_search", title: "Web search (SearXNG)", description: "Opt-in.", category: "web", categoryTitle: "Web (opt-in)", role: "operator", cost: "moderate", writes: null, defaultOff: true, params: [] },
  ],
  events: [{ id: "health.alert", title: "A health alert is raised" }],
  limits: { budget: { runsPerDay: { min: 1, max: 200, default: 12 }, modelSecondsPerDay: { min: 10, max: 7200, default: 900 }, stepsPerRun: { min: 1, max: 12, default: 6 }, tokensPerRun: { min: 500, max: 32000, default: 12000 }, runSeconds: { min: 30, max: 1800, default: 600 } }, module: { runsPerDay: { min: 10, max: 2000 }, modelSecondsPerDay: { min: 60, max: 86400 } } },
  categories: { boxpilot: "BoxPilot's reads", action: "Actions", web: "Web (opt-in)" }, outputFormats: ["text", "json"], memoryTiers: { fact: "Notes it keeps" },
};
const detail = (version = 2, name = "Server Keeper"): AgentDetail => ({
  ...(summary(keeperId, name, { version }) as unknown as AgentDetail), spec: { ...spec, name }, prompt: "BoxPilot's rules.\nLook before you answer.",
  versions: [{ version: 1, note: null, createdBy: null, createdAt: ago(600) }, { version: 2, note: "Tighter budget", createdBy: null, createdAt: ago(60) }], createdBy: null,
  warnings: [], webhook: { enabled: false, minted: false }, specialists: [],
});
const finishedRun: Run = {
  id: "44444444-4444-4444-8444-444444444444", agentId: keeperId, agentName: "Server Keeper", version: 2, kind: "manual", trigger: {}, question: "What is this server called?", state: "completed", reason: null, readRole: "owner",
  queuedAt: ago(1), startedAt: ago(1), finishedAt: ago(0), answer: "It is homebox [T1].", outputKind: "answer", usage: { modelMs: 8000, loadMs: 0, promptTokens: 900, completionTokens: 40, toolCalls: 1 },
  flags: {}, proposals: [proposal],
  steps: [
    { seq: 1, kind: "system", name: "model", state: "done", input: null, output: null, flags: { detail: "The model is ready" }, startedAt: ago(1), durationMs: null, tokensIn: null, tokensOut: null },
    { seq: 2, kind: "model", name: "unsloth/Qwen3.5-4B-GGUF", state: "done", input: [{ name: "server_facts", arguments: "{}" }], output: null, flags: {}, startedAt: ago(1), durationMs: 4000, tokensIn: 600, tokensOut: 12 },
    { seq: 3, kind: "tool", name: "server.facts", state: "done", input: {}, output: "hostname: homebox", flags: {}, startedAt: ago(1), durationMs: 30, tokensIn: null, tokensOut: null },
    { seq: 4, kind: "model", name: "unsloth/Qwen3.5-4B-GGUF", state: "done", input: null, output: "It is homebox [T1].", flags: {}, startedAt: ago(0), durationMs: 4000, tokensIn: 300, tokensOut: 28 },
  ],
};
const caps = { cpuQuotaPercent: 100, cpuWeight: "idle", nice: 19, ioSchedulingClass: "idle", memoryMaxBytes: 8 * 1024 ** 3, memorySwapMaxBytes: 0, tasksMax: 256, modelThreads: 1, unit: "boxpilot-agents.service" };
const usage: Usage = { runner, caps, today: { runs: 3, modelSeconds: 42, tokens: 4000, perAgent: [{ agentId: keeperId, name: "Server Keeper", runs: 3, runsPerDay: 24, modelSeconds: 42, modelSecondsPerDay: 1800, tokens: 4000 }] }, queue: { queued: 0, running: 0, dropped: 0 }, module };
const libraryModel = (id: string, title: string, extra: Record<string, unknown>) => ({ id, title, repo: `unsloth/${id}`, file: `${id}-UD-Q4_K_XL.gguf`, projector: "mmproj-F16.gguf", quant: "UD-Q4_K_XL", parameters: 4, memoryBytes: 6.2e9, contextTokens: 8192, tokensPerSecond: 4.2, vision: true, recommended: false, note: "A model.", preview: { bytes: 3.58e9, fastMinutes: 2, slowMinutes: 12, memoryBytes: 6.2e9 }, fitsCap: true, downloaded: false, current: false, ...extra });
const runtime: RuntimeState = {
  settings: { driver: "unsloth", repo: "unsloth/Qwen3.5-4B-GGUF", file: "Qwen3.5-4B-UD-Q4_K_XL.gguf", idleStopMinutes: 60 },
  library: [
    libraryModel("Qwen3.5-4B-GGUF", "Qwen 3.5 4B", { recommended: true, downloaded: true, current: true }),
    libraryModel("Qwen3.5-2B-GGUF", "Qwen 3.5 2B", { downloaded: true, tokensPerSecond: 8.3 }),
    libraryModel("Qwen3.5-9B-GGUF", "Qwen 3.5 9B", { memoryBytes: 10.7e9, fitsCap: false, tokensPerSecond: 2.3 }),
  ] as RuntimeState["library"],
  installed: { runtime: { installed: true, path: "/var/lib/boxpilot-agents/unsloth/bin/unsloth" }, service: { unit: "boxpilot-agents.service", loaded: true, active: "active", sub: "running", enabled: "enabled" }, models: [], diskFreeBytes: 200e9 },
  unsloth: { version: "unsloth 2026.10.3", installerSha256: "f".repeat(64), installedAt: ago(3000), testedVersion: "2026.9.12" },
  newer: null, checkedAt: null, runner, caps,
};

type Handler = (init: RequestInit | undefined, url: string) => Response | Promise<Response>;
/** A stand-in for the server: each "METHOD /path" answers; anything else is a 500 the test would see. */
function serve(routes: Record<string, Handler | unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input.toString(), "http://boxpilot.test");
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    if (route === undefined) return json({ error: `unexpected ${key}` }, 500);
    return typeof route === "function" ? (route as Handler)(init, url.toString()) : json(route);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}
const base = (extra: Record<string, Handler | unknown> = {}) => ({
  "GET /api/v1/agents": overview(),
  "GET /api/v1/agents/catalog": catalog,
  "GET /api/v1/agents/proposals": { proposals: [proposal] },
  "GET /api/v1/agents/glance": { enabled: true, paused: false, runnerOnline: true, digest: { agentId: keeperId, agentName: "Server Keeper", runId: finishedRun.id, at: ago(240), excerpt: "All well. Backups ran [T1].", state: "completed" }, cardsWaiting: 1 },
  ...extra,
});

describe("quality of life (M48.7)", () => {
  it("leads with the cards while any wait, and puts them under the table when none do", async () => {
    serve(base());
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const cards = await screen.findByRole("region", { name: "Cards waiting" });
    const table = screen.getByRole("table", { name: "Agents on this server" });
    expect(Boolean(cards.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    cleanup();
    serve(base({ "GET /api/v1/agents/proposals": { proposals: [] } }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const none = await screen.findByRole("region", { name: "Cards waiting" });
    await screen.findByText(/^No cards\./);
    expect(Boolean(none.compareDocumentPosition(screen.getByRole("table", { name: "Agents on this server" })) & Node.DOCUMENT_POSITION_PRECEDING)).toBe(true);
  });

  it("gathers cards that say the same thing under one head, answers them together, and never groups a plan", async () => {
    const look = (id: string, minutes: number): Proposal => ({ ...proposal, id, kind: "escalation", agentName: "Pi-hole Watcher", title: "Pi-hole Watcher needs you to look", reason: "Blocking stopped twice overnight.", steps: [], createdAt: ago(minutes), expiresAt: ago(-4 * 24 * 60) });
    const held = { cards: [look("look-1", 3 * 24 * 60), look("look-2", 26 * 60), look("look-3", 120), { ...proposal, id: "plan-1" }, { ...proposal, id: "plan-2" }] };
    const calls = serve(base({
      "GET /api/v1/agents/proposals": () => json({ proposals: held.cards }),
      "POST /api/v1/agents/proposals/look-1/decide": () => { held.cards = held.cards.filter((card) => card.id !== "look-1"); return json({ ...look("look-1", 0), state: "dismissed" }); },
      "POST /api/v1/agents/proposals/look-2/decide": () => json({ error: "The card could not be changed" }, 500),
      "POST /api/v1/agents/proposals/look-3/decide": () => { held.cards = held.cards.filter((card) => card.id !== "look-3"); return json({ ...look("look-3", 0), state: "dismissed" }); },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const group = await screen.findByRole("region", { name: "3 cards: Pi-hole Watcher needs you to look" });
    expect(group.textContent).toContain("3 cards, newest 2 hours ago");
    // Two plans that read alike stay two cards, each with its own steps to stage.
    expect(screen.getAllByRole("article", { name: `Card: ${proposal.title}` })).toHaveLength(2);
    expect(within(group).queryByRole("article")).toBeNull();
    fireEvent.click(within(group).getByRole("button", { name: "Show all 3" }));
    const cards = within(group).getAllByRole("article");
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain("left 3 days ago · lapses in 4 days");
    fireEvent.click(within(group).getByRole("button", { name: "Mark all 3 done" }));
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/decide")).map((call) => call.path.split("/")[5])).toEqual(["look-1", "look-2", "look-3"]));
    // The one the server refused is said, and stays: a single card now, with its own Done.
    expect(await screen.findByText(/1 card could not be marked done/)).toBeTruthy();
  });

  it("says when the latest digest is facts only, a run without the model's words", async () => {
    const glance = { enabled: true, paused: false, runnerOnline: true, digest: { agentId: keeperId, agentName: "Server Keeper", runId: finishedRun.id, at: ago(240), excerpt: "Disk: 81% full.", state: "degraded" }, cardsWaiting: 1 };
    serve(base({ "GET /api/v1/agents/glance": glance }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const digest = await screen.findByRole("region", { name: "Latest digest" });
    await waitFor(() => expect(digest.textContent).toContain("Facts only"));
    // M58: shown only while the model has written no digest at all.
    expect(digest.textContent).toContain("The model has not finished a digest yet, so this is what its tools found.");
  });

  it("shows the last digest the model wrote when the latest run wrote none, and links to that run (M58)", async () => {
    const glance = { enabled: true, paused: false, runnerOnline: true, cardsWaiting: 0,
      digest: { agentId: keeperId, agentName: "Server Keeper", runId: finishedRun.id, at: ago(24 * 60), excerpt: "All is well.", state: "completed", missed: { runId: "late-run", at: ago(180), why: "the model took too long" } } };
    serve(base({ "GET /api/v1/agents/glance": glance }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const digest = await screen.findByRole("region", { name: "Latest digest" });
    await waitFor(() => expect(digest.textContent).toContain("All is well."));
    expect(digest.textContent).toMatch(/The latest run, 3 hours ago, wrote no digest because the model took too long\. This is the last one it wrote\./);
    expect(digest.textContent).not.toContain("Facts only");
    expect(within(digest).getByRole("button", { name: "Open that run" })).toBeTruthy();
  });

  it("opens the evaluation from the accuracy chip", async () => {
    serve(base({
      "GET /api/v1/agents": overview({ agents: [summary(keeperId, "Server Keeper", { accuracy: { score: 0.6, at: ago(60), dropped: true } })] as Overview["agents"] }),
      [`GET /api/v1/agents/${keeperId}/evaluation`]: { questions: [], runs: [], canEdit: true },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open the evaluation of Server Keeper: accuracy down to 60%" }));
    expect(await screen.findByRole("region", { name: "Your questions" })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get("tab")).toBe("evaluation");
  });

  it("says on the Test tab that every agent is paused, and resumes them there", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": overview({ module: { ...module, paused: true, pausedUntil: null } }),
      [`GET /api/v1/agents/${keeperId}/runs`]: { runs: [] },
      "POST /api/v1/agents/module/resume": module,
    }));
    window.history.replaceState(null, "", `/?view=agents&tab=test&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const notice = await screen.findByText("Every agent is paused");
    expect(notice.closest(".ui-notice")?.textContent).toContain("A question waits until they are resumed.");
    expect(screen.queryByText(/Agents are off/)).toBeNull();
    expect((screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(notice.closest(".ui-notice") as HTMLElement).getByRole("button", { name: "Resume all" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/agents/module/resume" && call.method === "POST")).toBe(true));
  });

  it("says on the Evaluation tab that this agent is paused, resumes it by name, and knows every fact's words", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": overview({ agents: [summary(keeperId, "Server Keeper", { paused: true, status: "paused" })] as Overview["agents"] }),
      [`GET /api/v1/agents/${keeperId}/evaluation`]: {
        questions: [], canEdit: true,
        builtIn: [{ id: "firewall", question: "Is the firewall turned on?", expect: { fact: "firewallEnabled" }, tool: "firewall.inspect", builtIn: true }, { id: "facts", question: "What is this server called?", expect: { fact: "hostname" }, tool: "server.facts", builtIn: true }],
        runs: [{ id: "e1", version: 2, state: "done", score: 0.5, createdAt: ago(400), finishedAt: ago(390), createdBy: null, results: [
          { questionId: "firewall", question: "Is the firewall turned on?", expected: { fact: "firewallEnabled", value: "absent" }, runId: "r1", passed: false, found: "It said yes" },
          { questionId: "busiest", question: "Which app is using the most processor?", expected: { fact: "busiestApp", value: "jellyfin" }, runId: "r2", passed: true, found: "jellyfin" },
        ] }],
      },
      [`POST /api/v1/agents/${keeperId}/resume`]: summary(keeperId, "Server Keeper"),
    }));
    window.history.replaceState(null, "", `/?view=agents&tab=evaluation&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const notice = await screen.findByText("Server Keeper is paused");
    expect((screen.getByRole("button", { name: "Run the evaluation now" }) as HTMLButtonElement).disabled).toBe(true);
    // The facts the server has learned to read since the labels were written (M43, M46), in words, and a tool by its title.
    const builtIn = screen.getByRole("region", { name: "Built-in questions" });
    expect(builtIn.textContent).toContain("Right means: whether the firewall is on, as BoxPilot reads it then · answered with firewall.inspect");
    expect(builtIn.textContent).toContain("as BoxPilot reads it then · answered with Server facts");
    const results = screen.getByRole("table", { name: "The latest evaluation's answers" });
    expect(results.textContent).toContain("Whether the firewall is on: no firewall installed");
    expect(results.textContent).toContain("Which app is using the most processor: jellyfin");
    fireEvent.click(within(notice.closest(".ui-notice") as HTMLElement).getByRole("button", { name: "Resume Server Keeper" }));
    await waitFor(() => expect(calls.some((call) => call.path === `/api/v1/agents/${keeperId}/resume` && call.method === "POST")).toBe(true));
  });

  it("keeps the agents and the templates within reach on the Build tab once an agent is open", async () => {
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: detail() }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    await screen.findByRole("region", { name: "Server Keeper" });
    // M111: in the bar under the tabs, as on Test, Memory and Evaluation.
    const bar = screen.getByRole("group", { name: "Agent" });
    expect((within(bar).getByLabelText("Which agent") as HTMLSelectElement).value).toBe(keeperId);
    fireEvent.click(within(bar).getByRole("button", { name: "New agent" }));
    expect(await screen.findByRole("region", { name: "Start from a template" })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get("agent")).toBeNull();
  });

  // "Model time a day: 1800 seconds" and "Tokens a run" said nothing to the person the page is for.
  it("names the five limits in plain words, a row for the day and a row for a run, typed in minutes and saved in seconds", async () => {
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: detail(),
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json({ ...detail(3), spec: JSON.parse(String(init?.body)).spec }),
    }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const day = await screen.findByRole("group", { name: "Each day" });
    const run = screen.getByRole("group", { name: "Each run" });
    expect(within(day).getAllByRole("spinbutton").map((field) => field.closest(".ui-field")?.querySelector("label")?.textContent)).toEqual(["Runs", "Thinking time"]);
    expect(within(run).getAllByRole("spinbutton").map((field) => field.closest(".ui-field")?.querySelector("label")?.textContent)).toEqual(["Tool rounds", "Reading room", "Time limit"]);
    // Seconds are shown as minutes, and the range is the server's, in minutes too.
    const thinking = within(day).getByLabelText("Thinking time") as HTMLInputElement;
    const limit = within(run).getByLabelText("Time limit") as HTMLInputElement;
    expect([thinking.value, limit.value]).toEqual(["30", "10"]);
    expect([limit.min, limit.max]).toEqual(["0.5", "30"]);
    expect(screen.getByText("0.5–30 minutes, 10 by default")).toBeTruthy();
    expect(screen.getByText("0.17–120 minutes, 15 by default")).toBeTruthy();
    expect(screen.getByText("1–12 rounds, 6 by default")).toBeTruthy();
    // Tokens keep their number, with about how much reading that is.
    expect((within(run).getByLabelText("Reading room") as HTMLInputElement).value).toBe("12000");
    expect(screen.getByText("500–32000 tokens, 12000 by default").parentElement?.textContent).toBe("500–32000 tokens, 12000 by default · about 24 pages");
    // One line says which limit does what; the old names are gone.
    const limits = screen.getByRole("heading", { name: /Limits/ }).closest("section") as HTMLElement;
    expect(limits.textContent).toContain("tool rounds are how many times it may look something up, reading room is how much it can read, and the time limit is when the run is stopped.");
    for (const old of ["Model time a day", "Steps a run", "Tokens a run", "Longest run", "seconds"]) expect(limits.textContent).not.toContain(old);
    // Minutes typed, seconds saved, in the fields the server has always had.
    fireEvent.change(limit, { target: { value: "2.5" } });
    fireEvent.change(thinking, { target: { value: "45" } });
    expect(limit.value).toBe("2.5");
    fireEvent.change(within(run).getByLabelText("Reading room"), { target: { value: "16000" } });
    expect(screen.getByText("500–32000 tokens, 12000 by default").parentElement?.textContent).toContain("about 32 pages");
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect((calls.find((call) => call.method === "PUT")?.body as { spec: AgentSpec } | undefined)?.spec.budget).toEqual({ runsPerDay: 24, modelSecondsPerDay: 2700, stepsPerRun: 6, tokensPerRun: 16000, runSeconds: 150 }));
  });

  it("keeps a limit's saved seconds while its minutes are half typed, and shows them again when the field is left", async () => {
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: detail() }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const limit = await screen.findByLabelText("Time limit") as HTMLInputElement;
    fireEvent.change(limit, { target: { value: "" } });
    // Nothing typed is not a number: the form is not changed, and the field is not forced back mid-typing.
    expect(limit.value).toBe("");
    expect((screen.getByRole("button", { name: /^Save as version/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.blur(limit);
    expect(limit.value).toBe("10");
    // Discard changes puts the saved minutes back.
    fireEvent.change(limit, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(limit.value).toBe("10");
  });
});

describe("Agents page", () => {
  it("says the overview could not be read when the server answers in another shape, instead of failing the page", async () => {
    serve(base({ "GET /api/v1/agents": { status: "ok" } }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("Agents could not be read")).toBeTruthy();
    expect(screen.getByText(/not the expected shape/)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Agents" })).toBeTruthy();
  });

  it("says first whether agents are running cool, then lists them with their last run and budget, and the cards waiting with each step's tier", async () => {
    serve(base());
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Agents" })).toBeTruthy();
    expect((await screen.findByText("Running cool")).closest(".ui-chip")?.getAttribute("data-status")).toBe("good");
    expect(document.querySelector(".ui-page-header__meta")?.textContent).toBe("2 agents · 0 running · 0 waiting · 1 card · CPU 0.4% of 100%");
    const table = screen.getByRole("table", { name: "Agents on this server" });
    const keeper = within(table).getAllByRole("row").find((row) => row.textContent?.includes("Server Keeper"));
    expect(keeper?.textContent).toContain("asked · daily at 05:30 · 1 event · quiet hours");
    expect(keeper?.textContent).toContain("answered");
    // The budget in words (M48.7): "42/1800 s" asked the reader to divide.
    expect(keeper?.textContent).toContain("3 of 24 runs");
    expect(keeper?.textContent).toContain("42 s of 30 min");
    // The digest leads, its citations drawn as marks.
    expect(screen.getByRole("region", { name: "Latest digest" }).textContent).toContain("All well. Backups ran");
    const card = await screen.findByRole("article", { name: "Card: Back up Vaultwarden" });
    const stage = within(card).getByRole("button", { name: "Stage Back up application data" });
    expect(stage.getAttribute("data-risk")).toBe("medium");
    // What the page is for waits behind the info toggle.
    expect(screen.getByRole("button", { name: "About Agents" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("pauses every agent, until tomorrow, or stops them all; and one agent on its own", async () => {
    const calls = serve(base({
      "POST /api/v1/agents/module/pause": { ...module, paused: true },
      "POST /api/v1/agents/module/kill": { module: { ...module, paused: true, killedAt: ago(0) }, cancelled: 1, stopped: 0 },
      [`POST /api/v1/agents/${keeperId}/pause`]: summary(keeperId, "Server Keeper", { paused: true }),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    // Pause and the kill switch share one button and a sheet, so the switch is not read as Pause (audit 1.2).
    fireEvent.click(await screen.findByRole("button", { name: "Pause or stop…" }));
    const sheet = await screen.findByRole("dialog", { name: "Pause or stop every agent" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Pause until tomorrow" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/api/v1/agents/module/pause")?.body).toEqual({ until: "tomorrow" }));
    // The kill switch asks first (M48.7): it cancels every run, and only the owner undoes it.
    // Its button is off until the pause has been answered.
    const stopping = await screen.findByRole("button", { name: /^(Stop|Pause or stop)…$/ });
    await waitFor(() => expect(stopping.hasAttribute("disabled")).toBe(false));
    fireEvent.click(stopping);
    fireEvent.click(within(await screen.findByRole("dialog", { name: /every agent$/ })).getByRole("button", { name: "Stop every agent…" }));
    expect(calls.some((call) => call.path === "/api/v1/agents/module/kill")).toBe(false);
    const stop = await screen.findByRole("dialog", { name: "Stop every agent now?" });
    expect(stop.textContent).toContain("Only you, the owner, start them again.");
    fireEvent.click(within(stop).getByRole("button", { name: "Stop every agent" }));
    await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/agents/module/kill" && call.method === "POST")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Stop every agent now?" })).toBeNull());
    // One agent: Pause asks for how long, and nothing is paused until one is chosen.
    fireEvent.click(screen.getByRole("button", { name: "Pause Server Keeper" }));
    const asked = screen.getByRole("dialog", { name: "Pause Server Keeper" });
    expect(calls.some((call) => call.path === `/api/v1/agents/${keeperId}/pause`)).toBe(false);
    fireEvent.click(within(asked).getByRole("button", { name: "Until tomorrow" }));
    await waitFor(() => expect(calls.find((call) => call.path === `/api/v1/agents/${keeperId}/pause`)?.body).toEqual({ until: "tomorrow" }));
    expect(screen.queryByRole("dialog", { name: "Pause Server Keeper" })).toBeNull();
  });

  // Test, Edit, Pause and Until tomorrow stood on every row; the name already opens Build.
  it("has two actions a row: Ask, and one Pause that offers until you resume or until tomorrow; a paused agent has Resume", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": overview({ agents: [summary(keeperId, "Server Keeper"), summary(helperId, "IT Support helper", { paused: true, status: "paused" })] as Overview["agents"] }),
      [`POST /api/v1/agents/${keeperId}/pause`]: summary(keeperId, "Server Keeper", { paused: true }),
      [`POST /api/v1/agents/${helperId}/resume`]: summary(helperId, "IT Support helper"),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const table = await screen.findByRole("table", { name: "Agents on this server" });
    const rowOf = (name: string) => within(table).getAllByRole("row").find((row) => row.textContent?.includes(name)) as HTMLElement;
    const actions = (name: string) => within(rowOf(name).querySelector(".agents-actions") as HTMLElement).getAllByRole("button").map((button) => button.textContent);
    expect(actions("Server Keeper")).toEqual(["Ask", "Pause"]);
    expect(actions("IT Support helper")).toEqual(["Ask", "Resume"]);
    for (const gone of ["Test Server Keeper", "Edit Server Keeper", "Pause Server Keeper until tomorrow"]) expect(screen.queryByRole("button", { name: gone })).toBeNull();

    // Cancel pauses nothing; "Until I resume" pauses with no end.
    fireEvent.click(screen.getByRole("button", { name: "Pause Server Keeper" }));
    let asked = screen.getByRole("dialog", { name: "Pause Server Keeper" });
    expect(within(asked).getAllByRole("button").map((button) => button.textContent)).toEqual(expect.arrayContaining(["Until I resume", "Until tomorrow", "Cancel"]));
    fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Pause Server Keeper" })).toBeNull();
    expect(calls.some((call) => call.path.endsWith("/pause"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Pause Server Keeper" }));
    asked = screen.getByRole("dialog", { name: "Pause Server Keeper" });
    fireEvent.click(within(asked).getByRole("button", { name: "Until I resume" }));
    await waitFor(() => expect(calls.find((call) => call.path === `/api/v1/agents/${keeperId}/pause`)?.body).toEqual({ until: null }));
    fireEvent.click(screen.getByRole("button", { name: "Resume IT Support helper" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === `/api/v1/agents/${helperId}/resume`)).toBe(true));

    // Ask opens a question box for that agent; "Open the Ask tab" goes where it is asked, as Test did.
    fireEvent.click(screen.getByRole("button", { name: "Ask Server Keeper" }));
    const box = screen.getByRole("dialog", { name: "Server Keeper" });
    expect((within(box).getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(true);
    // What was typed goes with it (Stage 3 U3.3: it was dropped).
    fireEvent.change(within(box).getByLabelText("Question"), { target: { value: "Is the backup drive filling up?" } });
    fireEvent.click(within(box).getByRole("button", { name: "Open the Test tab" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Test" }).getAttribute("aria-selected")).toBe("true"));
    expect(new URLSearchParams(window.location.search).get("agent")).toBe(keeperId);
    expect((screen.getByLabelText("Question") as HTMLTextAreaElement).value).toBe("Is the backup drive filling up?");
  });

  it("says on the row's Ask box that a paused agent is paused, and sends nothing", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": overview({ agents: [summary(keeperId, "Server Keeper", { paused: true, status: "paused" })] as Overview["agents"] }),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ask Server Keeper" }));
    const box = screen.getByRole("dialog", { name: "Server Keeper" });
    expect(within(box).getByText(/paused/i)).toBeTruthy();
    fireEvent.change(within(box).getByLabelText("Question"), { target: { value: "Anything wrong?" } });
    expect((within(box).getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(within(box).getByLabelText("Question"), { key: "Enter", ctrlKey: true });
    expect(calls.some((call) => call.path.endsWith("/ask"))).toBe(false);
  });

  it("asks an agent from its row: the question starts the run and the Ask tab follows it", async () => {
    const runId = "77777777-7777-4777-8777-777777777778";
    const calls = serve(base({
      "GET /api/v1/agents": overview({ agents: [summary(keeperId, "Server Keeper")] as Overview["agents"] }),
      [`POST /api/v1/agents/${keeperId}/ask`]: () => json({ ...finishedRun, id: runId, agentId: keeperId, state: "queued", steps: [], proposals: [], answer: null }, 202),
      [`GET /api/v1/agents/runs/${runId}`]: { ...finishedRun, id: runId, agentId: keeperId, proposals: [] },
    }));
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ask Server Keeper" }));
    const box = screen.getByRole("dialog", { name: "Server Keeper" });
    const field = within(box).getByLabelText("Question");
    fireEvent.change(field, { target: { value: "Which drives are connected?" } });
    // Enter alone is a new line; Ctrl+Enter sends.
    fireEvent.keyDown(field, { key: "Enter" });
    expect(calls.some((call) => call.path.endsWith("/ask"))).toBe(false);
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(calls.find((call) => call.path === `/api/v1/agents/${keeperId}/ask`)?.body).toEqual({ question: "Which drives are connected?" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Test" }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.queryByRole("dialog", { name: "Server Keeper" })).toBeNull();
    await waitFor(() => expect(calls.some((call) => call.path === `/api/v1/agents/runs/${runId}`)).toBe(true));
  });

  it("says Agents are off, and turns them on only with the owner's password", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": overview({ module: { ...module, enabled: false }, runner: { ...runner, online: false, usage: null } }),
      "PUT /api/v1/settings/agents": (init: RequestInit | undefined) => (JSON.parse(String(init?.body)).password === "right" ? json({ module }) : json({ error: "Owner password required to change how agents run" }, 401)),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect((await screen.findByText("Off")).closest(".ui-chip")?.getAttribute("data-status")).toBe("neutral");
    expect(screen.queryByRole("button", { name: /^Pause or stop/ })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Turn Agents on" })[0]);
    const sheet = await screen.findByRole("dialog", { name: "Turn Agents on" });
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "wrong" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Turn on" }));
    expect(await within(sheet).findAllByText("Owner password required to change how agents run")).not.toHaveLength(0);
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.path === "/api/v1/settings/agents").map((call) => call.body)).toEqual([{ password: "wrong", enabled: true }, { password: "right", enabled: true }]);
  });
});

describe("the builder", () => {
  it("makes an agent from a template, saves a change as a new version, and compares and rolls back versions", async () => {
    const calls = serve(base({
      "POST /api/v1/agents": detail(1),
      [`GET /api/v1/agents/${keeperId}`]: detail(2),
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json(detail(3, JSON.parse(String(init?.body)).spec.name)),
      [`GET /api/v1/agents/${keeperId}/versions/1`]: { version: { version: 1, note: null, createdBy: null, createdAt: ago(600), spec }, changes: [], againstCurrent: [{ field: "instructions", lines: [{ op: "remove", text: "Look before you answer." }, { op: "add", text: "Look first." }] }, { field: "budget.runsPerDay", before: 24, after: 12 }] },
      [`POST /api/v1/agents/${keeperId}/rollback`]: detail(4),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Build" }));
    fireEvent.click(await screen.findByRole("button", { name: "Make a Server Keeper" }));
    // Its name is asked first, with the template's title to start from; nothing is made until "Make it".
    const naming = screen.getByRole("dialog", { name: "Name your agent" });
    expect((within(naming).getByLabelText(/^Name/) as HTMLInputElement).value).toBe("Server Keeper");
    expect(naming.textContent).toContain("Its job: Keep a picture of this server.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    fireEvent.change(within(naming).getByLabelText(/^Name/), { target: { value: "  House Keeper " } });
    fireEvent.click(within(naming).getByRole("button", { name: "Make it" }));
    // One request: the template, and its definition under the name that was typed.
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === "/api/v1/agents")?.body).toEqual({ template: "server-keeper", spec: { ...spec, name: "House Keeper" } }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Name your agent" })).toBeNull());

    const name = await screen.findByLabelText("Name");
    expect((name as HTMLInputElement).value).toBe("Server Keeper");
    // Each limit's range and default, as the server gives them.
    expect(screen.getByText("0.5–30 minutes, 10 by default")).toBeTruthy();
    // Each tool's permission, with the operator reads marked.
    expect(screen.getByRole("radiogroup", { name: "Logs: permission" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "BoxPilot's reads: tools and their permissions" }).textContent).toContain("operator");
    fireEvent.change(name, { target: { value: "Keeper" } });
    // M45.3: Claude, with what may leave the server; the local model's thinking stays as it was.
    expect(screen.queryByLabelText("What may leave this server")).toBeNull();
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "claude" } });
    fireEvent.change(screen.getByLabelText("What may leave this server"), { target: { value: "as-is" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    // Said at the foot of the form, beside the button that saved it.
    expect((await screen.findByText("Saved as version 3.")).closest(".agents-editor__foot")?.contains(screen.getByRole("button", { name: /^Save as version/ }))).toBe(true);
    const saved = (calls.find((call) => call.method === "PUT")?.body as { spec: AgentSpec }).spec;
    expect(saved.name).toBe("Keeper");
    expect(saved.model).toMatchObject({ route: "claude", dataPolicy: "as-is", thinking: spec.model.thinking });

    // M111 (audit design 2.1): the versions are a view of their own, not a panel below the form.
    expect(screen.queryByRole("button", { name: "Compare version 1" })).toBeNull();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Show" })).getByRole("radio", { name: /^Versions \(/ }));
    expect(screen.queryByLabelText("Name")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Compare version 1" }));
    const sheet = await screen.findByRole("dialog", { name: "Version 1" });
    expect(within(sheet).getByText("budget.runsPerDay")).toBeTruthy();
    expect(within(sheet).getByText("+ Look first.", { exact: false })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Roll back to version 1" }));
    await waitFor(() => expect(calls.find((call) => call.path.endsWith("/rollback"))?.body).toEqual({ version: 1 }));
  });
});

describe("notes for everyone", () => {
  // Stage 3 U3.1 and U3.2: the box said nothing until Save, then named tools by id, and left sharing off.
  it("names the tools a viewer may not use as it is ticked, and turns sharing on with it", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: { ...detail(2), spec: { ...spec, memory: { ...spec.memory, share: false } } } }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const forEveryone = await screen.findByRole("checkbox", { name: /Its notes are for everyone signed in/ });
    const share = screen.getByRole("checkbox", { name: /Other agents may read its notes/ }) as HTMLInputElement;
    expect(share.checked).toBe(false);
    fireEvent.click(forEveryone);
    expect(screen.getByText("Turn off first, as a viewer may not use them: Logs.")).toBeTruthy();
    expect(share.checked).toBe(true);
    expect(share.disabled).toBe(true);
  });
});

// A press on a template made an agent at once: three untouched agents called "New agent" were left behind.
describe("naming an agent before it exists", () => {
  it("makes nothing on Cancel or Escape, asks a blank agent for a name, and says in the sheet why one was refused", async () => {
    let refuse = true;
    const calls = serve(base({
      "POST /api/v1/agents": () => (refuse ? json({ error: "\"BoxPilot\" is BoxPilot's own name. Give the agent another name." }, 400) : json(detail(1, "Garden Watch"), 201)),
      [`GET /api/v1/agents/${keeperId}`]: detail(1, "Garden Watch"),
    }));
    const posts = () => calls.filter((call) => call.method === "POST" && call.path === "/api/v1/agents");
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Build" }));

    // Cancel, then Escape: no agent either way, and the templates are still there.
    fireEvent.click(await screen.findByRole("button", { name: "Make a Server Keeper" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Name your agent" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Make a Server Keeper" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts()).toEqual([]);
    expect(screen.getByRole("button", { name: "Start blank" })).toBeTruthy();

    // Blank starts with no name, and cannot be made without one: not by the button, not by Enter.
    fireEvent.click(screen.getByRole("button", { name: "Start blank" }));
    const sheet = screen.getByRole("dialog", { name: "Name your agent" });
    const name = within(sheet).getByLabelText(/^Name/) as HTMLInputElement;
    expect(name.value).toBe("");
    expect(name.required).toBe(true);
    const make = within(sheet).getByRole("button", { name: "Make it" }) as HTMLButtonElement;
    expect(make.disabled).toBe(true);
    fireEvent.change(name, { target: { value: "   " } });
    expect(make.disabled).toBe(true);
    fireEvent.submit(name.closest("form") as HTMLFormElement);
    expect(posts()).toEqual([]);

    // A name the server refuses is said in the sheet, which stays open with what was typed.
    fireEvent.change(name, { target: { value: "BoxPilot" } });
    fireEvent.click(make);
    expect(await within(sheet).findByText(/is BoxPilot's own name/)).toBeTruthy();
    expect(name.value).toBe("BoxPilot");
    refuse = false;
    fireEvent.change(name, { target: { value: "Garden Watch" } });
    // Enter in the field does what "Make it" does.
    fireEvent.submit(name.closest("form") as HTMLFormElement);
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body).toMatchObject({ template: "blank", spec: { name: "Garden Watch", job: "Keep a picture of this server." } });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Name your agent" })).toBeNull());
    expect(((await screen.findByLabelText("Name")) as HTMLInputElement).value).toBe("Garden Watch");
  });
});

describe("the builder's team chat (M38)", () => {
  it("has every output on by default for an agent saved before it, and saves the channel, topic and switches the owner sets", async () => {
    const calls = serve(base({
      "POST /api/v1/agents": detail(1),
      [`GET /api/v1/agents/${keeperId}`]: detail(2),
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json(detail(3, JSON.parse(String(init?.body)).spec.name)),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Build" }));
    fireEvent.click(await screen.findByRole("button", { name: "Make a Server Keeper" }));
    fireEvent.click(screen.getByRole("button", { name: "Make it" }));
    const channel = await screen.findByLabelText("Findings channel");
    expect((channel as HTMLInputElement).placeholder).toBe("agent-findings");
    expect(screen.getByRole("switch", { name: "Post logs" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(channel, { target: { value: "#house" } });
    fireEvent.change(screen.getByLabelText("Findings topic"), { target: { value: "Keeper answers" } });
    fireEvent.click(screen.getByRole("switch", { name: "Post logs" }));
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect((calls.find((call) => call.method === "PUT")?.body as { spec: AgentSpec }).spec.outputs.chat).toEqual({
      findings: { enabled: true, channel: "house", topic: "Keeper answers" }, logs: { enabled: false, channel: null, topic: null }, knowledge: { enabled: true, channel: null, topic: null },
    });
  });
});

describe("the builder's steps", () => {
  it("warns when a job reads like several, asks for its answer as JSON fields, and makes a webhook URL shown once", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    const wide = { ...detail(2), warnings: ["It reads like several jobs: an agent that does one job well is more use than one that tries everything."], webhook: { enabled: true, minted: false }, spec: { ...spec, triggers: { ...spec.triggers, webhook: true } } };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: wide,
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json({ ...wide, version: 3, spec: JSON.parse(String(init?.body)).spec }),
      [`POST /api/v1/agents/${keeperId}/webhook`]: { token: "t".repeat(43), path: `/api/v1/hooks/agents/${keeperId}/${"t".repeat(43)}` },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect((await screen.findByText("About its scope")).closest(".ui-notice")?.textContent).toContain("several jobs");
    // The steps, in order.
    expect(Array.from(document.querySelectorAll(".agents-form__heading .agents-form__step")).map((step) => step.textContent)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    // "Guardrails" held some twenty-five controls under one heading: now three sections, in this order.
    const headings = Array.from(document.querySelectorAll(".agents-form__heading")).map((heading) => heading.textContent);
    expect(headings).toEqual(["1Its job", "2What it is told", "3Data and tools", "4When it runs", "5Limits", "6What it leaves", "7Model", "8Memory", "9Team"]);
    // M111 (audit design 2.1): the same sections as links above the form, each to its own heading.
    const links = within(screen.getByRole("navigation", { name: "Sections of the form" })).getAllByRole("button");
    expect(links.map((link) => link.textContent)).toEqual(headings);
    const scrolled: Element[] = [];
    // jsdom has no scrollIntoView.
    const scrolls = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
    try {
      for (const [index, link] of links.entries()) {
        fireEvent.click(link);
        expect(document.activeElement?.textContent).toBe(headings[index]);
        expect(scrolled.at(-1)).toBe(document.activeElement);
      }
    } finally {
      Element.prototype.scrollIntoView = scrolls;
    }
    const section = (title: RegExp) => within(screen.getByRole("heading", { name: title }).closest("section") as HTMLElement);
    expect(section(/Limits/).getAllByRole("spinbutton")).toHaveLength(5);
    expect(section(/Limits/).queryByRole("checkbox")).toBeNull();
    const leaves = section(/What it leaves/);
    // M111 (audit design 7.3): notes are memory's, said once there, not a fourth switch here.
    expect(leaves.queryByRole("checkbox", { name: /notes/ })).toBeNull();
    const memory = section(/^8\s*Memory$/);
    expect(memory.getByRole("switch", { name: /^Remembers between runs/ })).toBeTruthy();
    expect(memory.getByRole("checkbox", { name: /^Writes notes/ })).toBeTruthy();
    for (const label of ["Writes a daily digest on home and ops", "Writes cards with a plan to approve", "When it is unsure what was meant", "When it reaches a limit", "When something needs doing", "When something looks risky"]) expect(leaves.getByRole("checkbox", { name: new RegExp(`^${label}`) })).toBeTruthy();
    expect(leaves.getByLabelText("Tell the owner")).toBeTruthy();
    for (const kind of ["Findings", "Logs", "Knowledge"]) { expect(leaves.getByLabelText(`${kind} channel`)).toBeTruthy(); expect(leaves.getByLabelText(`${kind} topic`)).toBeTruthy(); expect(leaves.getByRole("switch", { name: `Post ${kind.toLowerCase()}` })).toBeTruthy(); }
    expect(leaves.queryByRole("spinbutton")).toBeNull();
    const model = section(/^7\s*Model$/);
    expect(model.getByLabelText("Model")).toBeTruthy();
    expect(model.getByRole("switch", { name: /^Thinking/ })).toBeTruthy();
    // Claude's own choices show in the same section once a run may reach Claude.
    fireEvent.change(model.getByLabelText("Model"), { target: { value: "auto" } });
    expect(model.getByLabelText("What may leave this server")).toBeTruthy();
    expect(model.getByRole("checkbox", { name: /^Claude may answer viewers/ })).toBeTruthy();
    expect(model.getByRole("checkbox", { name: /^Claude may read your documents/ })).toBeTruthy();
    fireEvent.change(model.getByLabelText("Model"), { target: { value: "local" } });
    expect(screen.queryByText("Guardrails")).toBeNull();
    expect((screen.getByLabelText("Its one job") as HTMLTextAreaElement | HTMLInputElement).value).toBe("Keep a picture of this server.");

    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Its answer" })).getByRole("radio", { name: "JSON fields" }));
    fireEvent.change(screen.getByLabelText("Field 1"), { target: { value: "hostname" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect((calls.find((call) => call.method === "PUT")?.body as { spec: AgentSpec } | undefined)?.spec.prompt.output).toEqual({ format: "json", fields: [{ name: "hostname", description: "" }], style: "" }));

    const webhook = screen.getByRole("region", { name: "Webhook" });
    fireEvent.click(within(webhook).getByRole("button", { name: "Make its URL" }));
    expect(await within(webhook).findByText("Copy it now")).toBeTruthy();
    expect(webhook.textContent).toContain(`/api/v1/hooks/agents/${keeperId}/`);
  });

  it("keeps what is being edited when its webhook URL is made", async () => {
    // Making the URL reads the agent again, and that used to put the saved spec back over the form.
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    const hooked = { ...detail(2), webhook: { enabled: true, minted: false }, spec: { ...spec, triggers: { ...spec.triggers, webhook: true } } };
    let reads = 0;
    serve(base({
      [`GET /api/v1/agents/${keeperId}`]: () => { reads += 1; return json(reads > 1 ? { ...hooked, webhook: { enabled: true, minted: true } } : hooked); },
      [`POST /api/v1/agents/${keeperId}/webhook`]: { token: "t".repeat(43), path: `/api/v1/hooks/agents/${keeperId}/${"t".repeat(43)}` },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const job = await screen.findByLabelText("Its one job") as HTMLTextAreaElement | HTMLInputElement;
    fireEvent.change(job, { target: { value: "Watch the backups and say when one is late." } });
    fireEvent.click(within(screen.getByRole("region", { name: "Webhook" })).getByRole("button", { name: "Make its URL" }));
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Webhook" })).getByRole("button", { name: "Make a new URL" })).toBeTruthy());
    expect((screen.getByLabelText("Its one job") as HTMLTextAreaElement | HTMLInputElement).value).toBe("Watch the backups and say when one is late.");
  });

  // "Test it" with unsaved changes opened the Test tab on the saved version, and the changes were gone.
  it("asks before testing with unsaved changes, and saves them first when told to", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: detail(2),
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json(detail(3, JSON.parse(String(init?.body)).spec.name)),
      [`GET /api/v1/agents/${keeperId}/runs`]: { runs: [] },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Keeper" } });
    fireEvent.click(screen.getByRole("button", { name: "Test it" }));
    // Still on Build, the change still there, and the choice said.
    expect(screen.getByRole("tab", { name: "Build" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Keeper");
    expect(screen.getByText(/runs the saved version, v2/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText(/runs the saved version, v2/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test it" }));
    fireEvent.click(screen.getByRole("button", { name: "Save, then test" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Test" }).getAttribute("aria-selected")).toBe("true"));
    expect((calls.find((call) => call.method === "PUT")?.body as { spec: AgentSpec }).spec.name).toBe("Keeper");
  });

  // The guard covered "Test it", the picker and "New agent"; another tab, or closing the page, dropped the changes unasked.
  it("asks before another tab of Agents, or the browser, drops unsaved changes", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: detail(2), "GET /api/v1/agents/usage": usage, "GET /api/v1/agents/runtime": runtime }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const closing = () => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
    await screen.findByLabelText("Name");
    expect(closing()).toBe(false);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Keeper" } });
    await waitFor(() => expect(closing()).toBe(true));
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    expect(screen.getByRole("tab", { name: "Build" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Your changes are not saved")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText("Your changes are not saved")).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Keeper");
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    fireEvent.click(screen.getByRole("button", { name: "Drop the changes" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Usage" }).getAttribute("aria-selected")).toBe("true"));
    expect(closing()).toBe(false);
    // With nothing unsaved, a tab is a tab.
    fireEvent.click(screen.getByRole("tab", { name: "Build" }));
    await screen.findByLabelText("Name");
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Usage" }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.queryByText("Your changes are not saved")).toBeNull();
  });

  it("says a failed save at the foot of the form, beside Save", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: detail(2), [`PUT /api/v1/agents/${keeperId}`]: () => json({ error: "The name is taken." }, 409) }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Keeper" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    const failure = await screen.findByText("The name is taken.");
    expect(failure.closest(".agents-editor__foot")).toBeTruthy();
    expect(within(failure.closest(".agents-editor__foot") as HTMLElement).getByText("Not saved")).toBeTruthy();
  });

  it("asks before replacing or taking away a webhook URL something may be calling", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    const hooked = { ...detail(2), webhook: { enabled: true, minted: true }, spec: { ...spec, triggers: { ...spec.triggers, webhook: true } } };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: hooked,
      [`POST /api/v1/agents/${keeperId}/webhook`]: { token: "t".repeat(43), path: `/api/v1/hooks/agents/${keeperId}/${"t".repeat(43)}` },
      [`DELETE /api/v1/agents/${keeperId}/webhook`]: { cleared: true },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const webhook = await screen.findByRole("region", { name: "Webhook" });
    const changes = () => calls.filter((call) => call.path.endsWith("/webhook")).map((call) => call.method);
    fireEvent.click(within(webhook).getByRole("button", { name: "Make a new URL" }));
    let asked = screen.getByRole("dialog", { name: "Make a new URL?" });
    expect(asked.textContent).toContain("The old one stops working at once; whatever calls it has to be given the new one.");
    fireEvent.click(within(asked).getByRole("button", { name: "Keep the old one" }));
    expect(changes()).toEqual([]);
    fireEvent.click(within(webhook).getByRole("button", { name: "Make a new URL" }));
    asked = screen.getByRole("dialog", { name: "Make a new URL?" });
    fireEvent.click(within(asked).getByRole("button", { name: "Make a new URL" }));
    expect(await within(webhook).findByText("Copy it now")).toBeTruthy();
    expect(changes()).toEqual(["POST"]);
    fireEvent.click(within(webhook).getByRole("button", { name: "Remove the URL" }));
    asked = screen.getByRole("dialog", { name: "Remove the URL?" });
    expect(asked.textContent).toContain("Nothing can start Server Keeper from outside until you make a new one.");
    expect(changes()).toEqual(["POST"]);
    fireEvent.click(within(asked).getByRole("button", { name: "Remove the URL" }));
    await waitFor(() => expect(changes()).toEqual(["POST", "DELETE"]));
  });

  it("goes straight to testing when nothing is unsaved", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: detail(2), [`GET /api/v1/agents/${keeperId}/runs`]: { runs: [] } }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    await screen.findByLabelText("Name");
    fireEvent.click(screen.getByRole("button", { name: "Test it" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Test" }).getAttribute("aria-selected")).toBe("true"));
  });
});

describe("the test console", () => {
  it("runs an agent once, follows its trace to the answer, and stages a card's step through the approval dialog", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=test&agent=${keeperId}`);
    let reads = 0;
    let approved = false;
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/runs`]: { runs: [] },
      [`POST /api/v1/agents/${keeperId}/runs`]: () => json({ ...finishedRun, state: "queued", steps: [], answer: null, proposals: [] }, 202),
      [`GET /api/v1/agents/runs/${finishedRun.id}`]: () => { reads += 1; return json(reads > 1 ? finishedRun : { ...finishedRun, state: "running", answer: null, proposals: [], steps: finishedRun.steps?.slice(0, 2) }); },
      "POST /api/v1/operations/app.backup/jobs": () => json({ job: { id: "55555555-5555-4555-8555-555555555555", type: "op:app.backup", title: "Back up application data", state: "awaiting_approval", risk: "medium", error: null, result: null, steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "medium risk" } }, 201),
      // The server keeps which job the step was staged as, and decides the card once it is approved.
      [`POST /api/v1/agents/proposals/${proposal.id}/steps/0/job`]: () => json(approved
        ? { ...proposal, state: "staged", jobIds: ["55555555-5555-4555-8555-555555555555"], steps: proposal.steps.map((step) => ({ ...step, jobId: "55555555-5555-4555-8555-555555555555", jobState: "applying", status: "approved" })) }
        : { ...proposal, steps: proposal.steps.map((step) => ({ ...step, jobId: "55555555-5555-4555-8555-555555555555", jobState: "awaiting_approval", status: "waiting" })) }),
      "POST /api/v1/jobs/55555555-5555-4555-8555-555555555555/approve": () => { approved = true; return json({ job: { id: "55555555-5555-4555-8555-555555555555", state: "applying" }, elevatedUntil: null }, 202); },
      "GET /api/v1/jobs/55555555-5555-4555-8555-555555555555": { job: { id: "55555555-5555-4555-8555-555555555555", type: "op:app.backup", title: "Back up application data", state: "completed", risk: "medium", error: null, result: {}, steps: [], approvals: [] } },
      "GET /api/v1/jobs/55555555-5555-4555-8555-555555555555/output": { jobId: "55555555-5555-4555-8555-555555555555", state: "completed", output: "", live: false },
    }));
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.change(await screen.findByLabelText("Question"), { target: { value: "What is this server called?" } });
    fireEvent.click(screen.getByRole("button", { name: "Run with this question" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === `/api/v1/agents/${keeperId}/runs`)?.body).toEqual({ question: "What is this server called?" }));
    const trace = await screen.findByRole("list", { name: "What the agent did" }, { timeout: 8000 });
    expect(within(trace).getByText("Asked for Server facts")).toBeTruthy();
    expect(await screen.findAllByText("answered", {}, { timeout: 8000 })).not.toHaveLength(0);
    expect(screen.getByRole("list", { name: "What the agent did" }).textContent).toContain("T1");
    expect(document.querySelector(".agents-answer")?.textContent).toBe("It is homebox T1.");

    const card = screen.getByRole("article", { name: "Card: Back up Vaultwarden" });
    fireEvent.click(within(card).getByRole("button", { name: "Stage Back up application data" }));
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(calls.find((call) => call.path === "/api/v1/operations/app.backup/jobs")?.body).toEqual({ parameters: { id: "vaultwarden" } });
    // Staged: the server is told which job the step is, so the card knows wherever it is drawn.
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/steps/0/job")).map((call) => call.body)).toEqual([{ jobId: "55555555-5555-4555-8555-555555555555" }]));
    expect(within(card).queryByRole("button", { name: "Stage Back up application data" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    // Approved: told again, and the server, not the page, decides the card.
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/steps/0/job"))).toHaveLength(2));
    await waitFor(() => expect(card.getAttribute("data-state")).toBe("staged"));
    expect(calls.find((call) => call.path.endsWith("/decide"))).toBeUndefined();
  }, 15_000);
});

describe("the brain in the console", () => {
  it("shows how a request was understood and planned, the runs of one request, a question card, and takes feedback", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=test&agent=${keeperId}`);
    const childId = "99999999-9999-4999-8999-999999999999";
    const question: Proposal = { ...proposal, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", kind: "question", question: "Which disk do you mean: the system disk or the backup disk?", title: "Server Keeper asks", reason: "It was not sure what was meant.", steps: [] };
    const run: Run = {
      ...finishedRun, question: "How full is it?", answer: "The backup disk is 81% full [T1].", proposals: [question], feedback: null,
      tree: [
        { id: finishedRun.id, parentRunId: null, depth: 0, agentId: keeperId, agentName: "Server Keeper", kind: "manual", state: "completed", question: "How full is it?", finishedAt: ago(0) },
        { id: childId, parentRunId: finishedRun.id, depth: 1, agentId: helperId, agentName: "Backup Auditor", kind: "handoff", state: "completed", question: "Which disk is fullest?", finishedAt: ago(0) },
      ],
      steps: [
        { seq: 1, kind: "intent", name: "understanding", state: "done", input: { goal: "Say how full a disk is", subject: "disk", constraints: [], tools: ["server_facts"], confidence: 0.42, clarify: null }, output: null, flags: {}, startedAt: ago(1), durationMs: 900, tokensIn: 400, tokensOut: 40 },
        { seq: 2, kind: "plan", name: "plan", state: "done", input: [{ step: "Read the disks", tool: "server_facts" }, { step: "Answer with the fullest", tool: null }], output: null, flags: {}, startedAt: ago(1), durationMs: null, tokensIn: null, tokensOut: null },
        { seq: 3, kind: "recall", name: "memory", state: "done", input: null, output: "The backup disk is /mnt/backup.", flags: { read: 1 }, startedAt: ago(1), durationMs: 3, tokensIn: null, tokensOut: null },
        { seq: 4, kind: "prompt", name: "task", state: "done", input: null, output: "Now: 2026-09-29T10:00:00.000Z\n<question>\nHow full is the root disk?\n</question>", flags: { notes: 0, memories: 1, findings: 2, handoffs: 0, thread: false }, startedAt: ago(1), durationMs: null, tokensIn: null, tokensOut: null },
        ...(finishedRun.steps ?? []).slice(1).map((step) => ({ ...step, seq: step.seq + 2 })),
      ],
    };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/runs`]: { runs: [run] },
      [`GET /api/v1/agents/runs/${finishedRun.id}`]: run,
      [`POST /api/v1/agents/runs/${finishedRun.id}/feedback`]: { verdict: "down", note: "It was the system disk.", mine: true },
    }));
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const trace = await screen.findByRole("list", { name: "What the agent did" }, { timeout: 8000 });
    // The intent and the plan are open as they arrive; low confidence is marked.
    expect(within(trace).getByText("Understood: Say how full a disk is")).toBeTruthy();
    expect(within(trace).getByText("42%")).toBeTruthy();
    expect(within(trace).getByText("Planned 2 steps")).toBeTruthy();
    expect(within(trace).getByText("Read the disks")).toBeTruthy();
    expect(within(trace).getByText("Recalled 1 from memory")).toBeTruthy();
    expect(within(trace).getByText("Was shown the task, 1 recalled from memory, 2 findings")).toBeTruthy();
    // One request, two runs: the supervisor's and the specialist's.
    const tree = screen.getByRole("navigation", { name: "This request's runs" });
    expect(within(tree).getByRole("button", { name: "Server Keeper" }).getAttribute("aria-current")).toBe("true");
    expect(within(tree).getByRole("button", { name: "Backup Auditor" })).toBeTruthy();
    // A question card asks; it has no steps to stage.
    const card = screen.getByRole("article", { name: "Card: Server Keeper asks" });
    expect(card.getAttribute("data-kind")).toBe("question");
    expect(card.textContent).toContain("Which disk do you mean");
    expect(within(card).queryByRole("button", { name: /^Stage/ })).toBeNull();
    // Feedback on every run.
    const feedback = screen.getByRole("group", { name: "Was this right?" });
    fireEvent.click(within(feedback).getByRole("button", { name: "Wrong" }));
    fireEvent.change(within(feedback).getByLabelText("What was wrong"), { target: { value: "It was the system disk." } });
    fireEvent.click(within(feedback).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls.find((call) => call.path.endsWith("/feedback"))?.body).toEqual({ verdict: "down", note: "It was the system disk." }));
    expect(await within(feedback).findByText("you said wrong")).toBeTruthy();
  }, 15_000);
});

describe("the Agents tab is the agents (M112)", () => {
  it("counts the cards waiting on the tab, shows the newest three, and the rest on asking", async () => {
    const plans = ["a", "b", "c", "d", "e"].map((letter, index) => ({ ...proposal, id: `plan-${letter}`, title: `Plan ${letter}`, createdAt: ago(10 + index) }));
    serve(base({ "GET /api/v1/agents/proposals": { proposals: plans }, "GET /api/v1/agents": overview({ cardsWaiting: 5 }) }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const cards = await screen.findByRole("region", { name: "Cards waiting" });
    const tab = screen.getByRole("tab", { name: /^Agents/ });
    expect(tab.querySelector(".ui-tabs__count")?.textContent).toBe("5");
    expect(tab.textContent).toContain("cards waiting");
    expect(within(cards).getAllByText(/^Plan [a-e]$/).map((title) => title.textContent)).toEqual(["Plan a", "Plan b", "Plan c"]);
    fireEvent.click(within(cards).getByRole("button", { name: "Show all 5 cards" }));
    expect(within(cards).getAllByText(/^Plan [a-e]$/)).toHaveLength(5);
    expect(within(cards).getByRole("button", { name: "Show the newest three" })).toBeTruthy();
  });

  it("opens on the card a chat link names, past the newest three and inside its group, and marks it (M108)", async () => {
    const plans = ["a", "b", "c", "d"].map((letter, index) => ({ ...proposal, id: `3333333${index}-3333-4333-8333-333333333333`, title: `Plan ${letter}`, createdAt: ago(10 + index) }));
    const alike = (id: string, minutes: number) => ({ ...proposal, id, kind: "escalation" as const, steps: [], title: "Server Keeper needs you to look", reason: "It ran out of steps.", createdAt: ago(minutes) });
    const named = "55555555-5555-4555-8555-555555555552";
    serve(base({ "GET /api/v1/agents/proposals": { proposals: [...plans, alike("55555555-5555-4555-8555-555555555551", 30), alike(named, 40)] }, "GET /api/v1/agents": overview({ cardsWaiting: 6 }) }));
    window.history.replaceState(null, "", `/?view=agents&agent=${keeperId}&card=${named}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const cards = await screen.findByRole("region", { name: "Cards waiting" });
    // The fifth group, so all are shown; a group of two, so it is open on its cards.
    await waitFor(() => expect(cards.querySelector("[data-focused]")).toBeTruthy());
    expect(within(cards).getAllByText(/^Plan [a-d]$/)).toHaveLength(4);
    const marked = cards.querySelector("[data-focused]") as HTMLElement;
    expect(marked.closest(".agents-cardgroup")).toBeTruthy();
    // Focused, and the address cleared, by effects: they can run after the card is drawn.
    await waitFor(() => expect(document.activeElement).toBe(marked));
    // Shown once: a reload is the plain list.
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("card")).toBeNull());
  });

  it("says when the card a link names no longer waits", async () => {
    serve(base({ "GET /api/v1/agents/proposals": { proposals: [proposal] } }));
    window.history.replaceState(null, "", "/?view=agents&card=66666666-6666-4666-8666-666666666666");
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("The card the link named no longer waits: it was decided, or it lapsed.")).toBeTruthy();
    expect(document.querySelector("[data-focused]")).toBeNull();
  });

  it("puts the team chat and Claude in one line under the list, and their setup on Usage", async () => {
    serve(base({
      "GET /api/v1/agents/zulip": {
        connected: true, site: "https://chat.example.test", realm: null, botEmail: null, channels: { findings: "agent-findings", logs: "agent-logs", knowledge: "agent-knowledge", files: "agent-files" },
        notPrivate: [], connectedAt: ago(90), boxpilotUrl: null, lastPost: null, lastError: null, files: { lastPollAt: null, lastIngest: null, lastError: null },
        counts: { sent: 12 }, recent: [], active: true, app: { installed: true, running: true, port: 8543 }, canChange: true,
      },
      "GET /api/v1/agents/cloud": { connected: true, model: "claude-opus-5-5", models: ["claude-opus-5-5"], capUsd: 20, connectedAt: ago(60), gateway: "answering", month: "2026-10", spentUsd: 17.5, calls: 42, problem: null },
      "GET /api/v1/agents/usage": usage, "GET /api/v1/agents/runtime": runtime,
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const line = (await screen.findByText("Team chat: connected, 12 posted")).closest("p") as HTMLElement;
    expect(line.textContent).toContain("Claude: $17.50 of $20 this month");
    expect(screen.queryByRole("region", { name: "Team chat" })).toBeNull();
    fireEvent.click(within(line).getByRole("button", { name: "Set up on the Usage tab" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Usage" }).getAttribute("aria-selected")).toBe("true"));
    // Both panels sit on Usage, folded to their head line while all is well.
    expect(await screen.findByRole("region", { name: "Team chat" })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("region", { name: "Claude" }).textContent).toContain("$17.50 of $20"));
    expect(screen.queryByLabelText("New monthly cap, in dollars")).toBeNull();
  });

  it("gives a viewer the usage figures without the runtime, the models or the chat setup", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    serve(base({
      "GET /api/v1/agents": overview({ cardsWaiting: 0, can: { create: false, configure: false, pause: false } }),
      "GET /api/v1/agents/usage": usage, "GET /api/v1/agents/runtime": runtime,
    }));
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" role="viewer" now={() => now} />);
    expect(await screen.findByText("The runtime and the models are for the owner and operators to look after.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Runtime" })).toBeNull();
    expect(screen.queryByRole("table", { name: "Models agents can use" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Team chat" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Claude" })).toBeNull();
  });
});

describe("usage and the runtime", () => {
  it("measures the runner against its caps, gives each runtime step its tier, and says which model does not fit", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    serve(base({ "GET /api/v1/agents/usage": usage, "GET /api/v1/agents/runtime": runtime }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("of a 100% cap (one processor)")).toBeTruthy();
    const now_ = screen.getByRole("region", { name: "Right now" });
    expect(within(now_).getByText("Running cool")).toBeTruthy();
    expect(within(now_).getByText("of a 100% cap (one processor)")).toBeTruthy();
    // The priority in words; the unit's own settings are kept on hover.
    const hardCaps = screen.getByRole("region", { name: "Hard caps" });
    expect(hardCaps.textContent).toContain("Priorityonly when nothing else wants the processor");
    expect(within(hardCaps).getByText("only when nothing else wants the processor").getAttribute("title")).toBe("CPUWeight=idle · Nice 19 · IOSchedulingClass=idle");
    for (const jargon of ["CPUWeight", "IOSchedulingClass", "CI proves"]) expect(hardCaps.textContent).not.toContain(jargon);
    expect(within(now_).getByText("Held back")).toBeTruthy();
    expect(within(now_).getByText("time it wanted more processor than its limit")).toBeTruthy();
    expect(now_.textContent).not.toMatch(/Throttled|kernel/);
    // Unsloth is not the release BoxPilot was measured with, and says so.
    expect(screen.getByText(/is not the release BoxPilot was measured with/)).toBeTruthy();
    const models = screen.getByRole("table", { name: "Models agents can use" });
    const nine = within(models).getAllByRole("row").find((row) => row.textContent?.includes("Qwen 3.5 9B"));
    expect(nine?.textContent).toContain("over the cap");
    expect(within(models).getByRole("button", { name: "Download Qwen 3.5 9B" }).getAttribute("data-risk")).toBe("medium");
    expect(within(models).getByRole("button", { name: "Use Qwen 3.5 2B" }).getAttribute("data-risk")).toBe("medium");
    expect(within(models).queryByRole("button", { name: "Remove Qwen 3.5 4B" })).toBeNull();
    expect(screen.getByRole("button", { name: /Stop the runner/ }).getAttribute("data-risk")).toBe("low");
  });

  // "1800 s of model time" and "Model seconds a day" were the unit the server keeps, not one a person thinks in.
  it("says the day's thinking time in minutes on Usage, and saves the seconds the server keeps", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    const budgeted = { ...module, budget: { runsUsed: 3, runsPerDay: 300, modelMsUsed: 1_800_000, modelSecondsPerDay: 7200, modelMsLeft: 5_400_000, refusal: null } };
    const calls = serve(base({
      "GET /api/v1/agents": overview({ module: budgeted }),
      "GET /api/v1/agents/usage": { ...usage, today: { ...usage.today, modelSeconds: 1800 }, module: budgeted },
      "GET /api/v1/agents/runtime": runtime,
      "PUT /api/v1/settings/agents": { module: budgeted },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const today = await screen.findByRole("region", { name: "Today" });
    expect(today.textContent).toContain("30 min of model time");
    expect(today.textContent).not.toContain("1800");
    // The settings are drawn a render after the rest: waited for, as the other settings tests do.
    const field = await screen.findByRole("spinbutton", { name: "Thinking time a day (minutes), all together" }) as HTMLInputElement;
    expect(field.value).toBe("120");
    expect([field.min, field.max]).toEqual(["1", "1440"]);
    expect(screen.getByText("1 to 1,440").parentElement?.textContent).toBe("1 to 1,440 · 2 h");
    expect(screen.queryByText(/Model seconds/)).toBeNull();
    fireEvent.change(field, { target: { value: "90" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    fireEvent.change(await screen.findByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT" && call.path === "/api/v1/settings/agents")?.body).toMatchObject({ budget: { runsPerDay: 300, modelSecondsPerDay: 5400 } }));
  });
});

// The owner's server: Agents on, Unsloth installed and the model downloaded, the runner's unit
// never started, a question waiting. Every step that fixes it is staged and approved at its tier.
describe("a runner that is not running", () => {
  const offline = { ...runner, online: false, lastSeenAt: null, usage: null };
  const inactive = { unit: "boxpilot-agents.service", loaded: true, active: "inactive", sub: "dead", enabled: "disabled" };
  /** The runtime as the helper reads it: Unsloth there or not, the model downloaded or not, the unit's state. */
  const runtimeWith = ({ unsloth = true, downloaded = true, active = "inactive" } = {}): RuntimeState => ({
    ...runtime, runner: offline,
    library: [libraryModel("Qwen3.5-4B-GGUF", "Qwen 3.5 4B", { recommended: true, downloaded, current: true }), libraryModel("Qwen3.5-2B-GGUF", "Qwen 3.5 2B", {})] as RuntimeState["library"],
    installed: { runtime: { installed: unsloth, path: "/var/lib/boxpilot-agents/unsloth/bin/unsloth" }, service: { ...inactive, active, sub: active === "active" ? "running" : "dead" }, models: [], diskFreeBytes: 200e9 },
  });
  const waitingRun: Run = { ...finishedRun, id: "77777777-7777-4777-8777-777777777777", kind: "ask", question: "Why is Jellyfin restarting?", state: "queued", startedAt: null, finishedAt: null, answer: null, outputKind: null, usage: {}, proposals: [], steps: [] };
  const stoppedOverview = (extra: Partial<Overview> = {}) => overview({
    runner: offline, queue: { queued: 1, running: 0, dropped: 0 },
    agents: [summary(keeperId, "Server Keeper", { status: "queued" }), summary(helperId, "IT Support helper", { lastRun: null })] as Overview["agents"], ...extra,
  });
  /** Staging, approving and reading each job: a job is named after its operation, and completes. */
  const jobs = (operations: string[]) => Object.fromEntries(operations.flatMap((operationId) => {
    const job = (state: string) => ({ id: operationId, type: `op:${operationId}`, title: operationId, state, risk: "medium", error: null, result: null, steps: [], approvals: [], parameters: {} });
    return [
      [`POST /api/v1/operations/${operationId}/jobs`, () => json({ job: job("awaiting_approval"), approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "medium risk", confirmText: null } }, 201)],
      [`POST /api/v1/jobs/${operationId}/approve`, () => json({ job: job("applying"), elevatedUntil: null }, 202)],
      [`GET /api/v1/jobs/${operationId}`, () => json({ job: job("completed") })],
    ];
  }));
  const staged = (calls: Array<{ method: string; path: string }>) => calls.filter((call) => call.method === "POST" && /^\/api\/v1\/operations\/[^/]+\/jobs$/.test(call.path)).map((call) => call.path.split("/")[4]);
  const header = () => document.querySelector(".ui-page-header") as HTMLElement;

  it("turns Agents on and walks the owner through each missing step, ending with the runner started", async () => {
    let enabled = false;
    const calls = serve(base({
      "GET /api/v1/agents": () => json(overview({ module: { ...module, enabled }, runner: offline })),
      "GET /api/v1/agents/runtime": runtimeWith({ unsloth: false, downloaded: false }),
      "PUT /api/v1/settings/agents": () => { enabled = true; return json({ module }); },
      ...jobs(["agents.runtime.install", "agents.model.download", "agents.runtime.enable"]),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/agents/runtime")).toBe(true));
    fireEvent.click((await screen.findAllByRole("button", { name: "Turn Agents on" }))[0]);
    const sheet = await screen.findByRole("dialog", { name: "Turn Agents on" });
    // The sheet says what follows, one approval at a time.
    await waitFor(() => expect(Array.from(sheet.querySelectorAll(".agents-setup li")).map((item) => item.textContent)).toEqual(["Install Unsloth for agents", "Download Qwen 3.5 4B", "Start the agents runner"]));
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Turn on" }));

    // The first step opens at once, at its tier; nothing after it is staged yet.
    expect(await screen.findByRole("dialog", { name: "Install Unsloth for agents" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Turn Agents on" })).toBeNull();
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(staged(calls)).toEqual(["agents.runtime.install"]);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next: Download Qwen 3.5 4B" }));
    expect(await screen.findByRole("dialog", { name: "Download Qwen 3.5 4B" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    const last = await screen.findByRole("button", { name: "Next: Start the agents runner" });
    expect(last.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(last);
    expect(await screen.findByRole("dialog", { name: "Start the agents runner" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    expect(await screen.findByText("Completed.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Next/ })).toBeNull();

    // Three jobs, in order, each approved on its own: the last one starts the runner.
    expect(staged(calls)).toEqual(["agents.runtime.install", "agents.model.download", "agents.runtime.enable"]);
    expect(calls.filter((call) => call.path.endsWith("/approve")).map((call) => call.path.split("/")[4])).toEqual(["agents.runtime.install", "agents.model.download", "agents.runtime.enable"]);
    expect(calls.find((call) => call.path === "/api/v1/operations/agents.model.download/jobs")?.body).toEqual({ parameters: { repo: "unsloth/Qwen3.5-4B-GGUF", file: "Qwen3.5-4B-GGUF-UD-Q4_K_XL.gguf", projector: "mmproj-F16.gguf" } });
  }, 20_000);

  it("offers the runner at once when Unsloth and the model are already there", async () => {
    let enabled = false;
    const calls = serve(base({
      "GET /api/v1/agents": () => json(overview({ module: { ...module, enabled }, runner: offline })),
      "GET /api/v1/agents/runtime": runtimeWith(),
      "PUT /api/v1/settings/agents": () => { enabled = true; return json({ module }); },
      ...jobs(["agents.runtime.enable"]),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/agents/runtime")).toBe(true));
    fireEvent.click((await screen.findAllByRole("button", { name: "Turn Agents on" }))[0]);
    const sheet = await screen.findByRole("dialog", { name: "Turn Agents on" });
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Turn on" }));
    expect(await screen.findByRole("dialog", { name: "Start the agents runner" })).toBeTruthy();
    await waitFor(() => expect(staged(calls)).toEqual(["agents.runtime.enable"]));
  });

  it("says the runner is stopped at the top and offers the step that starts it; a run waiting says why", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": stoppedOverview(),
      "GET /api/v1/agents/runtime": runtimeWith(),
      "GET /api/v1/agents/glance": { enabled: true, paused: false, runnerOnline: false, queued: 1, digest: null, cardsWaiting: 1 },
      ...jobs(["agents.runtime.enable"]),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const chip = (await screen.findByText("Runner stopped")).closest(".ui-chip");
    expect(chip?.getAttribute("data-status")).toBe("warning");
    await waitFor(() => expect(header().textContent).toContain("Agents are on, but nothing runs until the runner is started."));
    // In the header's actions, beside Pause or stop, with its tier.
    const start = await within(header()).findByRole("button", { name: "Start the runner" });
    expect(start.getAttribute("data-risk")).toBe("medium");
    expect(within(header()).getByRole("button", { name: "Pause or stop…" })).toBeTruthy();
    // The list says why the run waits, with the same step, and the agent says it waits for the runner.
    const waiting = screen.getByText("Waiting for the runner, which is stopped").closest(".ui-notice") as HTMLElement;
    expect(waiting.textContent).toContain("1 run waits, and it starts as soon as the runner does.");
    expect(within(waiting).getByRole("button", { name: "Start the runner" })).toBeTruthy();
    const keeper = within(screen.getByRole("table", { name: "Agents on this server" })).getAllByRole("row").find((row) => row.textContent?.includes("Server Keeper"));
    expect(keeper?.textContent).toContain("waiting for the runner");
    expect(screen.getByRole("tab", { name: /Usage/ }).textContent).toContain("the runner is stopped");

    fireEvent.click(start);
    expect(await screen.findByRole("dialog", { name: "Start the agents runner" })).toBeTruthy();
    await waitFor(() => expect(staged(calls)).toEqual(["agents.runtime.enable"]));
  });

  it("offers the missing step instead when Unsloth or the model is not there yet", async () => {
    const cases = [
      { runtime: runtimeWith({ unsloth: false, downloaded: false }), action: "Install Unsloth", sentence: "nothing runs until Unsloth is installed, the model is downloaded and the runner is started." },
      { runtime: runtimeWith({ downloaded: false }), action: "Download the model", sentence: "nothing runs until the model is downloaded and the runner is started." },
    ];
    for (const entry of cases) {
      serve(base({ "GET /api/v1/agents": stoppedOverview(), "GET /api/v1/agents/runtime": entry.runtime }));
      render(<AgentsPage csrfToken="csrf" now={() => now} />);
      await screen.findByText("Runner stopped");
      const action = await within(header()).findByRole("button", { name: entry.action });
      expect(action.getAttribute("data-risk")).toBe("medium");
      expect(within(header()).queryByRole("button", { name: "Start the runner" })).toBeNull();
      expect(header().textContent).toContain(entry.sentence);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("says a unit that runs but a runner that does not answer, and offers nothing to start", async () => {
    serve(base({ "GET /api/v1/agents": stoppedOverview(), "GET /api/v1/agents/runtime": runtimeWith({ active: "active" }) }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("Runner not answering")).toBeTruthy();
    expect(screen.getByText("Waiting for the runner, which is not answering")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start the runner" })).toBeNull();
  });

  it("shows an operator the words, and no step they cannot take", async () => {
    serve(base({ "GET /api/v1/agents": stoppedOverview(), "GET /api/v1/agents/runtime": runtimeWith() }));
    render(<AgentsPage csrfToken="csrf" role="operator" now={() => now} />);
    expect(await screen.findByText("Runner stopped")).toBeTruthy();
    await waitFor(() => expect(header().textContent).toContain("nothing runs until the runner is started."));
    const waiting = screen.getByText("Waiting for the runner, which is stopped").closest(".ui-notice") as HTMLElement;
    expect(within(waiting).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: "Start the runner" })).toBeNull();
    expect(within(header()).getByRole("button", { name: "Pause or stop…" })).toBeTruthy();
  });

  it("says in the console that a question waits for the stopped runner, with the owner's step", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=test&agent=${keeperId}`);
    const calls = serve(base({
      "GET /api/v1/agents": stoppedOverview(),
      "GET /api/v1/agents/runtime": runtimeWith(),
      [`GET /api/v1/agents/${keeperId}/runs`]: { runs: [waitingRun] },
      [`GET /api/v1/agents/runs/${waitingRun.id}`]: waitingRun,
      ...jobs(["agents.runtime.enable"]),
    }));
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const live = await screen.findByRole("region", { name: "Run" });
    const notice = (await within(live).findByText("Waiting for the runner, which is stopped", {}, { timeout: 6000 })).closest(".ui-notice") as HTMLElement;
    expect(notice.textContent).toContain("It starts as soon as the runner does.");
    fireEvent.click(await within(notice).findByRole("button", { name: "Start the runner" }));
    expect(await screen.findByRole("dialog", { name: "Start the agents runner" })).toBeTruthy();
    await waitFor(() => expect(staged(calls)).toEqual(["agents.runtime.enable"]));
  }, 15_000);

  it("shows a viewer who asked only the words", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=test");
    const asked = { ...waitingRun, agentId: helperId, agentName: "IT Support helper", readRole: "viewer" };
    const calls = serve({
      "GET /api/v1/agents": stoppedOverview({ agents: [summary(helperId, "IT Support helper", { canEdit: false, lastRun: null, status: "queued" })] as Overview["agents"], cardsWaiting: 0, can: { create: false, configure: false, pause: false } }),
      "GET /api/v1/agents/catalog": catalog,
      [`POST /api/v1/agents/${helperId}/ask`]: () => json(asked, 202),
      [`GET /api/v1/agents/runs/${asked.id}`]: asked,
    });
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" role="viewer" now={() => now} />);
    fireEvent.change(await screen.findByLabelText("Question"), { target: { value: "Why is Jellyfin restarting?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    const notice = (await screen.findByText("Waiting for the runner, which is stopped")).closest(".ui-notice") as HTMLElement;
    expect(within(notice).queryByRole("button")).toBeNull();
    // A viewer never asks for the runtime: what the unit is doing is not theirs to read.
    expect(calls.some((call) => call.path === "/api/v1/agents/runtime")).toBe(false);
  });

  it("says on Usage that the model cannot load until the runner starts, with the same step, and keeps Start and Stop in Runtime", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    const calls = serve(base({
      "GET /api/v1/agents": stoppedOverview(),
      "GET /api/v1/agents/usage": { ...usage, runner: offline, queue: { queued: 1, running: 0, dropped: 0 } },
      "GET /api/v1/agents/runtime": runtimeWith(),
      ...jobs(["agents.runtime.enable"]),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const tile = (await screen.findByText("cannot load until the runner starts")).closest(".ui-metric") as HTMLElement;
    expect(tile.textContent).toContain("Not loaded");
    expect(tile.textContent).not.toContain("starts when a run needs it");
    expect(tile.getAttribute("data-status")).toBe("warning");
    const panel = screen.getByRole("region", { name: "Runtime" });
    expect(within(panel).getByRole("button", { name: "Start the runner" }).getAttribute("data-risk")).toBe("medium");
    expect(within(panel).queryByRole("button", { name: "Stop the runner" })).toBeNull();
    fireEvent.click(within(tile).getByRole("button", { name: "Start the runner" }));
    expect(await screen.findByRole("dialog", { name: "Start the agents runner" })).toBeTruthy();
    await waitFor(() => expect(staged(calls)).toEqual(["agents.runtime.enable"]));
  });

  it("says the caps the server reports, four processors as four, never one assumed", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    const wide = { ...caps, cpuQuotaPercent: 400, modelThreads: 4 };
    serve(base({
      "GET /api/v1/agents": stoppedOverview(),
      "GET /api/v1/agents/usage": { ...usage, runner: offline, caps: wide },
      "GET /api/v1/agents/runtime": { ...runtimeWith(), caps: wide },
      ...jobs(["agents.runtime.enable"]),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("of a 400% cap (four processors)")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Hard caps" }).textContent).toContain("Model threads4");
    fireEvent.click(within(screen.getByRole("region", { name: "Runtime" })).getByRole("button", { name: "Start the runner" }));
    expect(await screen.findByText("boxpilot-agents.service: four processors at most, idle priority, 8 GiB, this machine only.")).toBeTruthy();
    // What the page is for says the same caps.
    expect(document.querySelector(".ui-page-header__about")?.textContent).toContain("(four processors at most, idle priority, 8 GiB, this machine only)");
  });

  it("shows the processors while someone waits and in the background, and saves the owner's two numbers (M40)", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    const cores = { waiting: 8, background: 4, ceiling: 8, processors: 16, physical: 8, limits: { min: 2, max: 8, keepFree: 2 }, now: { processors: 8, burst: true, at: ago(1), resetAt: ago(-15), error: null } };
    const raised = { ...usage, runner: { ...runner, usage: { ...runner.usage, cpuQuotaPercent: 800 } }, caps: { ...caps, cpuQuotaPercent: 400, waitingQuotaPercent: 800 }, module: { ...usage.module, cores } };
    const calls = serve(base({
      "GET /api/v1/agents/usage": raised,
      "GET /api/v1/agents/runtime": { ...runtime, caps: { ...caps, cpuQuotaPercent: 400, waitingQuotaPercent: 800 } },
      "PUT /api/v1/settings/agents": { module: { ...usage.module, cores } },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("of a 800% cap (eight processors, while someone waits)")).toBeTruthy();
    const hard = screen.getByRole("region", { name: "Hard caps" });
    expect(hard.textContent).toContain("4 in the background · 8 while you wait");
    expect(hard.textContent).toContain("Processors noweight processors (800%) · raised while someone waits");
    expect(hard.textContent).not.toContain("CPUQuota");
    const waiting = await screen.findByRole("spinbutton", { name: "Processors while you wait" });
    expect(waiting.getAttribute("max")).toBe("8");
    fireEvent.change(screen.getByRole("spinbutton", { name: "Processors in the background" }), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    fireEvent.change(await screen.findByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT" && call.path === "/api/v1/settings/agents")?.body).toMatchObject({ password: "right", cores: { waiting: 8, background: 3 } }));
  });

  it("asks before another tab drops unsaved settings on Usage, and says a wrong password once", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    serve(base({
      "GET /api/v1/agents/usage": usage,
      "GET /api/v1/agents/runtime": runtime,
      "PUT /api/v1/settings/agents": () => json({ error: "That password is not right" }, 403),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.change(await screen.findByRole("spinbutton", { name: "Runs a day, all agents together" }), { target: { value: "120" } });
    fireEvent.click(screen.getByRole("tab", { name: /^Agents/ }));
    const asked = await screen.findByText("Your changes are not saved");
    expect(asked.closest(".ui-notice")?.textContent).toContain("Leaving the Usage tab drops them");
    expect(screen.getByRole("tab", { name: "Usage" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    // The password sheet says what failed under the field, and nowhere else.
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    fireEvent.change(await screen.findByLabelText("Your password"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getAllByText("That password is not right")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("tab", { name: /^Agents/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Drop the changes" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Agents/ }).getAttribute("aria-selected")).toBe("true"));
  });

  it("saves inside the window a password opened without asking, asks once the server says it ended, and turns Agents off with no password (M111)", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    let windowOpen = true;
    const calls = serve(base({
      "GET /api/v1/agents/usage": usage,
      "GET /api/v1/agents/runtime": runtime,
      "GET /api/v1/settings/approval-mode": { approvalMode: "tiered" },
      "PUT /api/v1/settings/agents": (init: RequestInit | undefined) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (!body.password && !windowOpen && body.enabled !== false) return json({ error: "Owner password required to change how agents run", code: "reauthentication_required" }, 401);
        return json({ module });
      },
    }));
    const puts = () => calls.filter((call) => call.method === "PUT" && call.path === "/api/v1/settings/agents");
    render(<SessionProvider value={{ elevatedUntil: "2099-01-01T00:00:00.000Z", accountId: null }}><AgentsPage csrfToken="csrf" now={() => now} /></SessionProvider>);
    const runs = await screen.findByRole("spinbutton", { name: "Runs a day, all agents together" });
    // Nothing changed: nothing to save, so no password sheet for an unchanged form.
    expect((screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(runs, { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0].body).not.toHaveProperty("password");
    expect(puts()[0].body).toMatchObject({ budget: { runsPerDay: 120 } });
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByText("Saved. The next run uses these settings.");

    // The window ended between the page's reading and the save: the sheet asks, saying why, and the
    // change goes again with the password.
    windowOpen = false;
    fireEvent.change(runs, { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    const sheet = await screen.findByRole("dialog", { name: "Save the agents' settings" });
    expect(sheet.textContent).toContain("Type your password to continue.");
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts().at(-1)?.body).toMatchObject({ password: "right", budget: { runsPerDay: 150 } }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Off is the safe direction: a confirmation, no password field, and none sent.
    fireEvent.click(screen.getByRole("button", { name: "Turn Agents off" }));
    const off = await screen.findByRole("dialog", { name: "Turn Agents off?" });
    expect(within(off).queryByLabelText("Your password")).toBeNull();
    fireEvent.click(within(off).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(puts().at(-1)?.body).toEqual({ enabled: false }));
  });

  it("turns Agents on inside the window with no field, saying until when", async () => {
    const calls = serve(base({
      "GET /api/v1/agents": overview({ module: { ...module, enabled: false } }),
      "GET /api/v1/settings/approval-mode": { approvalMode: "tiered" },
      "GET /api/v1/agents/runtime": runtime,
      "PUT /api/v1/settings/agents": { module },
    }));
    render(<SessionProvider value={{ elevatedUntil: "2099-01-01T00:00:00.000Z", accountId: null }}><AgentsPage csrfToken="csrf" now={() => now} /></SessionProvider>);
    fireEvent.click((await screen.findAllByRole("button", { name: "Turn Agents on" }))[0]);
    const sheet = await screen.findByRole("dialog", { name: "Turn Agents on" });
    await within(sheet).findByText(/^No password needed until /);
    expect(within(sheet).queryByLabelText("Your password")).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ enabled: true }));
  });

  it("goes on from downloading the model on Usage to starting the runner", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    const calls = serve(base({
      "GET /api/v1/agents": stoppedOverview(),
      "GET /api/v1/agents/usage": { ...usage, runner: offline },
      "GET /api/v1/agents/runtime": runtimeWith({ downloaded: false }),
      ...jobs(["agents.model.download", "agents.runtime.enable"]),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const models = await screen.findByRole("table", { name: "Models agents can use" });
    fireEvent.click(within(models).getByRole("button", { name: "Download Qwen 3.5 4B" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next: Start the agents runner" }));
    expect(await screen.findByRole("dialog", { name: "Start the agents runner" })).toBeTruthy();
    await waitFor(() => expect(staged(calls)).toEqual(["agents.model.download", "agents.runtime.enable"]));
  }, 15_000);
});

describe("a viewer", () => {
  it("sees only the agents they may ask, no builder, knowledge or evaluation, and asks", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=test");
    const calls = serve({
      "GET /api/v1/agents": overview({ agents: [summary(helperId, "IT Support helper", { canEdit: false, lastRun: null })] as Overview["agents"], cardsWaiting: 0, can: { create: false, configure: false, pause: false } }),
      "GET /api/v1/agents/catalog": catalog,
      [`POST /api/v1/agents/${helperId}/ask`]: () => json({ ...finishedRun, id: "66666666-6666-4666-8666-666666666666", agentId: helperId, state: "queued", steps: [], proposals: [], answer: null }, 202),
      "GET /api/v1/agents/runs/66666666-6666-4666-8666-666666666666": { ...finishedRun, id: "66666666-6666-4666-8666-666666666666", agentId: helperId, proposals: [] },
    });
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" role="viewer" now={() => now} />);
    const tabs = await screen.findByRole("tablist", { name: "Agents" });
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent?.replace(/\d+$/, "").trim())).toEqual(["Agents", "Ask", "Server docs", "Usage"]);
    expect(screen.queryByRole("button", { name: /^Pause or stop/ })).toBeNull();
    fireEvent.change(await screen.findByLabelText("Question"), { target: { value: "How do I restore a backup?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() => expect(calls.find((call) => call.path.endsWith("/ask"))?.body).toEqual({ question: "How do I restore a backup?" }));
    expect(calls.some((call) => call.path === "/api/v1/agents/proposals" || call.path === "/api/v1/agents/glance")).toBe(false);
  });
});

describe("the learning library", () => {
  it("changes what agents read and brings in outside data only with the owner's password, and stages a connector's sync at its tier", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=knowledge");
    const calls = serve(base({
      "GET /api/v1/agents/knowledge": {
        sources: [
          { id: "docs", title: "BoxPilot's documents", enabled: true, items: 38, size: 412, unit: "sections", indexedAt: ago(30) },
          { id: "documents", title: "Your documents", enabled: true, items: 1, size: 900, unit: "characters", indexedAt: ago(300) },
        ],
        documents: [{ id: "77777777-7777-4777-8777-777777777777", title: "How the network is laid out", enabled: true, createdAt: ago(300), characters: 900, source: "pdf", externalId: null, pinned: false }],
        search: { kind: "words (BM25) and meaning (embeddings), fused", embeddings: "12 pieces indexed", pending: 0, vectors: 12, enabled: true },
        learning: { quietHours: { start: "02:00", end: "06:00" }, agents: [{ agentId: keeperId, name: "Server Keeper", state: "completed", at: ago(600) }] },
        canChange: true,
        connectors: { notion: { enabled: true, credential: "notion-token" }, slack: { enabled: false, credential: null, channels: [] } },
        folder: { enabled: false, path: null }, webSearch: { enabled: false, endpoint: null },
      },
      "PUT /api/v1/agents/knowledge/documents/77777777-7777-4777-8777-777777777777/pin": { pinned: true },
      "PUT /api/v1/settings/agents": { module },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const documents = await screen.findByRole("table", { name: "Documents you gave the agents" });
    expect(within(documents).getByText("PDF")).toBeTruthy();
    // Where Notion's token is saved, as a button rather than a sentence.
    const opened: unknown[] = [];
    const onOpen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener("boxpilot:open-view", onOpen);
    // The button is the owner's alone, and who is asking arrives after the documents do.
    fireEvent.click(await screen.findByRole("button", { name: "Open Credentials" }));
    window.removeEventListener("boxpilot:open-view", onOpen);
    expect(opened).toEqual([{ view: "settings", options: { tab: "credentials" } }]);
    fireEvent.click(within(documents).getByRole("button", { name: "Pin How the network is laid out" }));
    await waitFor(() => expect(calls.find((call) => call.path.endsWith("/pin"))?.body).toEqual({ pinned: true }));

    // The switches are a draft (M111, audit QoL 7.1): two of them, then one Save, one password.
    const sources = screen.getByRole("table", { name: "What agents may read" });
    const row = (title: string) => within(sources).getAllByRole("row").find((entry) => entry.textContent?.includes(title))!;
    fireEvent.click(within(row("Your documents")).getByRole("switch"));
    fireEvent.click(within(row("BoxPilot's documents")).getByRole("switch"));
    expect(screen.queryByRole("dialog")).toBeNull();
    // Put back, the second is no change, and is not sent.
    fireEvent.click(within(row("BoxPilot's documents")).getByRole("switch"));
    expect(screen.getByText("Your documents: off")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save sources" }));
    let sheet = await screen.findByRole("dialog", { name: "Change what agents read" });
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Change it" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT" && call.path === "/api/v1/settings/agents")?.body).toEqual({ password: "right", knowledge: { documents: false } }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Outside data: off until the owner turns it on, saved with the password.
    const outside = screen.getByRole("region", { name: "Outside data" });
    fireEvent.click(within(outside).getByRole("switch", { name: /Web search/ }));
    fireEvent.change(within(outside).getByLabelText("SearXNG's address"), { target: { value: "http://192.168.1.20:8089" } });
    fireEvent.click(within(outside).getByRole("button", { name: "Save" }));
    sheet = await screen.findByRole("dialog", { name: "Save outside data" });
    fireEvent.change(within(sheet).getByLabelText("Your password"), { target: { value: "right" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/v1/settings/agents").at(-1)?.body).toMatchObject({ password: "right", webSearch: { enabled: true, endpoint: "http://192.168.1.20:8089" }, connectors: { notion: { enabled: true, credential: "notion-token" } } }));
    // A connector's sync is a registered operation, shown with its tier.
    expect(within(outside).getByRole("button", { name: "Sync Notion" }).getAttribute("data-risk")).toBe("low");
  });

  // The library was read once, when the tab opened: after an approved sync it still showed the
  // documents from before, until the page was opened again.
  it("reads the library again once an approved sync finishes", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=knowledge");
    let synced = false;
    const library = (titles: string[]) => ({
      sources: [{ id: "documents", title: "Your documents", enabled: true, items: titles.length, size: 900, unit: "characters", indexedAt: ago(300) }],
      documents: titles.map((title, index) => ({ id: `7777777${index}-7777-4777-8777-777777777777`, title, enabled: true, createdAt: ago(300), characters: 900, source: "notion", externalId: null, pinned: false })),
      search: { kind: "words (BM25)", embeddings: "off", pending: 0, vectors: 0, enabled: false },
      learning: { quietHours: { start: "02:00", end: "06:00" }, agents: [] }, canChange: true,
      connectors: { notion: { enabled: true, credential: "notion-token" }, slack: { enabled: false, credential: null, channels: [] } },
      folder: { enabled: false, path: null }, webSearch: { enabled: false, endpoint: null },
    });
    const job = (state: string) => ({ id: "job-sync", type: "op:agents.connector.sync", title: "Sync Notion", state, risk: "low", error: null, result: {}, steps: [], approvals: [] });
    serve(base({
      "GET /api/v1/agents/knowledge": () => json(library(synced ? ["Runbook", "Network plan"] : ["Runbook"])),
      "POST /api/v1/operations/agents.connector.sync/jobs": () => json({ job: job("awaiting_approval"), approval: { tier: "low", passwordRequired: false, elevated: false, mode: "tiered", confirmText: null } }, 201),
      "POST /api/v1/jobs/job-sync/approve": () => { synced = true; return json({ job: job("applying"), elevatedUntil: null }, 202); },
      "GET /api/v1/jobs/job-sync": () => json({ job: job("completed") }),
      "GET /api/v1/jobs/job-sync/output": { jobId: "job-sync", state: "completed", output: "", live: false },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const documents = await screen.findByRole("table", { name: "Documents you gave the agents" });
    expect(within(documents).queryByText("Network plan")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Sync Notion" }));
    fireEvent.click(await screen.findByRole("button", { name: "Run" }));
    await screen.findByText("Completed.");
    expect(await within(screen.getByRole("table", { name: "Documents you gave the agents" })).findByText("Network plan")).toBeTruthy();
  });

  it("says when images wait because the model server cannot see (M40.6)", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=knowledge");
    serve(base({
      "GET /api/v1/agents/knowledge": {
        sources: [{ id: "documents", title: "Your documents", enabled: true, items: 1, size: 120, unit: "characters", indexedAt: null }],
        documents: [{ id: "99999999-9999-4999-8999-999999999999", title: "Image: rack", enabled: true, createdAt: ago(300), characters: 120, source: "zulip", externalId: "302:/user_uploads/rack.png", pinned: false, mediaType: "image/png", describedAt: null }],
        search: { kind: "words (BM25)", embeddings: "off", pending: 0, vectors: 0, enabled: false },
        learning: { quietHours: { start: "02:00", end: "06:00" }, agents: [] },
        canChange: true,
        vision: { vision: false, reason: "it started without its vision projector (mmproj load failed)", at: ago(60) },
      },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("An image waits for a model that can see")).toBeTruthy();
    expect(screen.getByText(/The model server said it cannot see images: it started without its vision projector \(mmproj load failed\)\. Nothing is sent to it/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "How agents search" }).textContent).toContain("waiting: the model cannot see them (it started without its vision projector (mmproj load failed))");
  });
});

describe("memory", () => {
  it("shows what an agent remembers by tier, and lets the owner pin, edit and make it forget", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const fact = { id: "88888888-8888-4888-8888-888888888888", title: "The server", body: "It is homebox.", source: { by: "agent", tools: ["server.facts"] }, createdAt: ago(600), updatedAt: ago(600), freshUntil: ago(-6000), stale: false, pinned: false, shared: true, readRole: "owner", indexed: true };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        facts: [fact],
        shared: [{ id: "s1", title: "Where Pi-hole runs", body: "As the app pi-hole.", from: "Pi-hole Watcher", updatedAt: ago(100), stale: false }],
        episodes: [{ id: "e1", runId: "run-1", text: "Asked \"What is this server?\". It is homebox.", createdAt: ago(60), indexed: false }],
        thread: { summary: "Asked about the disks.", turns: [{ role: "user", text: "And the apps?" }, { role: "agent", text: "Eleven apps run." }], updatedAt: ago(5) },
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80 },
        search: { byMeaning: true, model: "unsloth/Qwen3.5-4B-GGUF", pending: 1, vectors: 12 },
      },
      [`PUT /api/v1/agents/${keeperId}/memory/notes/${fact.id}`]: { ...fact, pinned: true },
      [`DELETE /api/v1/agents/${keeperId}/memory/notes/${fact.id}`]: { forgotten: true },
      [`DELETE /api/v1/agents/${keeperId}/memory/episodes/e1`]: { forgotten: true },
      [`DELETE /api/v1/agents/${keeperId}/memory/thread`]: { forgotten: true },
      "POST /api/v1/agents/knowledge/reindex": { queued: true, pending: 1 },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const facts = await screen.findByRole("table", { name: "Notes Server Keeper keeps" });
    expect(within(facts).getByText("It is homebox.")).toBeTruthy();
    expect(screen.getByRole("table", { name: "Notes other agents share" }).textContent).toContain("Pi-hole Watcher");
    expect(screen.getByRole("region", { name: "Your conversation with it" }).textContent).toContain("Asked about the disks.");
    fireEvent.click(within(facts).getByRole("button", { name: "Pin The server" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ pinned: true }));
    // Forgetting asks first (M48.7): each dialog says what goes, and the DELETE is sent on "Forget".
    const forget = async (button: HTMLElement, title: string, says: string) => {
      fireEvent.click(button);
      const dialog = await screen.findByRole("dialog", { name: title });
      expect(dialog.textContent).toContain(says);
      fireEvent.click(within(dialog).getByRole("button", { name: "Forget" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).toBeNull());
    };
    await forget(within(facts).getByRole("button", { name: "Forget the note The server" }), "Forget “The server”?", "the other agents no longer see it");
    await forget(screen.getByRole("button", { name: "Forget this run" }), "Forget what this run found?", "The run itself stays in the history");
    await forget(within(screen.getByRole("region", { name: "Your conversation with it" })).getByRole("button", { name: "Forget the conversation" }), "Forget your conversation?", "Other people's conversations with it are not touched");
    fireEvent.click(screen.getByRole("button", { name: "Index now" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path.split("/memory/")[1])).toEqual([`notes/${fact.id}`, "episodes/e1", "thread"]));
    await waitFor(() => expect(calls.some((call) => call.path.endsWith("/reindex"))).toBe(true));
    // Only a fact kept after suspicious tool output can be trusted as it is (sweep 3).
    expect(within(facts).queryByRole("button", { name: "Trust the note The server" })).toBeNull();
  });

  it("offers the Documentation Writer's first pages now when it has none, and opens the run (audit Q3.2)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const runId = "77777777-7777-4777-8777-777777777778";
    const calls = serve(base({
      "GET /api/v1/agents": overview({ agents: [summary(keeperId, "Documentation Writer", { template: "doc-writer" })] as Overview["agents"] }),
      [`GET /api/v1/agents/${keeperId}/memory`]: { facts: [], shared: [], episodes: [], thread: null, findings: { shared: [], usable: [] }, settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 30, maxNotes: 20 }, search: { byMeaning: false, model: "none", pending: 0, vectors: 0 } },
      [`POST /api/v1/agents/${keeperId}/runs`]: () => json({ ...finishedRun, id: runId, state: "queued", steps: [], proposals: [], answer: null }, 202),
      [`GET /api/v1/agents/runs/${runId}`]: { ...finishedRun, id: runId, state: "queued", steps: [], proposals: [], answer: null },
    }));
    vi.stubGlobal("EventSource", undefined);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByText("No pages yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Write the pages now" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path.endsWith("/runs"))?.body).toEqual({ question: "Write all your pages now, from what your tools show today." }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Test", selected: true })).toBeTruthy());
  });

  it("lists the examples the planner is shown, says why each was kept, forgets one, and offers the owner the export (M46)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: { facts: [], shared: [], episodes: [], thread: null, settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80 }, search: { byMeaning: false, model: "none", pending: 0, vectors: 0 } },
      [`GET /api/v1/agents/${keeperId}/examples`]: { counts: { total: 2, seeds: 1 }, examples: [
        { id: "x1", request: "Which BoxPilot apps are stopped?", tools: ["apps.list"], plan: [{ step: "Read apps", tool: "apps.list" }], answer: "None.", signal: "thumbs-up", seed: false, runId: "run-1", route: "local", readRole: "owner", createdAt: ago(120), embedded: true },
        { id: "x2", request: "Where does Pi-hole run on this server?", tools: ["where.runs"], plan: [{ step: "Read where.runs", tool: "where.runs" }], answer: null, signal: "seed", seed: true, runId: null, route: null, readRole: "viewer", createdAt: ago(600), embedded: false },
      ] },
      [`DELETE /api/v1/agents/${keeperId}/examples/x1`]: { deleted: true },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const book = await screen.findByRole("table", { name: "Examples Server Keeper plans from" });
    expect(book.textContent).toContain("Which BoxPilot apps are stopped?");
    // A tool by its title where the catalog knows it (M48.7); the id where it does not.
    expect(book.textContent).toContain("plans apps.list · indexed");
    expect(book.textContent).toContain("a thumbs up");
    expect(book.textContent).toContain("from the template");
    // The exports are one dialog that saves each file from the page (M48.7), never a page of JSON on an error.
    fireEvent.click(screen.getByRole("button", { name: "Export training data" }));
    const exports = await screen.findByRole("dialog", { name: "Export training data" });
    expect(exports.textContent).toContain("The example book · 2 examples");
    expect(within(exports).getByRole("button", { name: "Download the example book" }).hasAttribute("disabled")).toBe(false);
    expect(within(exports).getByRole("button", { name: "Download preference pairs" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(within(exports).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(within(book).getByRole("button", { name: "Forget the example Which BoxPilot apps are stopped?" }));
    const forgetExample = await screen.findByRole("dialog", { name: "Forget this example?" });
    fireEvent.click(within(forgetExample).getByRole("button", { name: "Forget" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path.endsWith("/examples/x1"))).toBe(true));
  });

  it("lets the owner trust a fact kept after suspicious tool output, as it is (sweep 3)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const fact = { id: "99999999-9999-4999-8999-999999999999", title: "Sign-in", body: "The app asked for a sign-in.", source: { by: "agent", tools: ["logs.query"], injection: true }, createdAt: ago(600), updatedAt: ago(600), freshUntil: ago(-6000), stale: false, pinned: false, shared: false, readRole: "owner", indexed: false };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        facts: [fact], shared: [], episodes: [], thread: null,
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80 },
        search: { byMeaning: false, model: "fake", pending: 0, vectors: 0 },
      },
      [`PUT /api/v1/agents/${keeperId}/memory/notes/${fact.id}`]: { ...fact, source: { ...fact.source, injection: false } },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const facts = await screen.findByRole("table", { name: "Notes Server Keeper keeps" });
    expect(facts.textContent).toContain("after suspicious tool output");
    fireEvent.click(within(facts).getByRole("button", { name: "Trust the note Sign-in" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ trusted: true }));
  });

  it("saves only what was changed in an edit, so a new freshness never trusts a flagged fact (sweep 4, R4B4-1)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const fact = { id: "99999999-9999-4999-8999-999999999998", title: "Sign-in", body: "The app asked for a sign-in.", source: { by: "agent", tools: ["logs.query"], injection: true }, createdAt: ago(600), updatedAt: ago(600), freshUntil: ago(-6000), stale: false, pinned: false, shared: false, readRole: "owner", indexed: false };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        facts: [fact], shared: [], episodes: [], thread: null,
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80 },
        search: { byMeaning: false, model: "fake", pending: 0, vectors: 0 },
      },
      [`PUT /api/v1/agents/${keeperId}/memory/notes/${fact.id}`]: fact,
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const facts = await screen.findByRole("table", { name: "Notes Server Keeper keeps" });
    const edit = async (change: () => void) => {
      fireEvent.click(within(facts).getByRole("button", { name: "Edit the note Sign-in" }));
      await screen.findByRole("combobox", { name: /Stays fresh/ });
      change();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    };
    await edit(() => fireEvent.change(screen.getByRole("combobox", { name: /Stays fresh/ }), { target: { value: "7" } }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ freshDays: 7 }]));
    await edit(() => fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Sign-in prompts" } }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT").map((call) => call.body).at(-1)).toEqual({ title: "Sign-in prompts" }));
    await edit(() => fireEvent.change(screen.getByRole("textbox", { name: "What it remembers" }), { target: { value: "Nothing needs a sign-in." } }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT").map((call) => call.body).at(-1)).toEqual({ body: "Nothing needs a sign-in." }));
  });

  // A failed save went into the page's notice, behind the open sheet, and Save showed nothing while it was out.
  it("says in the Edit sheet why a fact was not changed, and keeps what was typed", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const fact = { id: "99999999-9999-4999-8999-999999999997", title: "Sign-in", body: "The app asked for a sign-in.", source: { by: "agent", tools: [] }, createdAt: ago(600), updatedAt: ago(600), freshUntil: ago(-6000), stale: false, pinned: false, shared: false, readRole: "owner", indexed: false };
    let refuse = true;
    serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        facts: [fact], shared: [], episodes: [], thread: null,
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80, shareFindings: false, useFindings: true },
        search: { byMeaning: false, model: "fake", pending: 0, vectors: 0 },
      },
      [`PUT /api/v1/agents/${keeperId}/memory/notes/${fact.id}`]: () => (refuse ? json({ error: "A title is needed." }, 400) : json(fact)),
      [`GET /api/v1/agents/${keeperId}`]: detail(2),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(within(await screen.findByRole("table", { name: "Notes Server Keeper keeps" })).getByRole("button", { name: "Edit the note Sign-in" }));
    const sheet = screen.getByRole("dialog", { name: "Edit a note" });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "Title" }), { target: { value: "Sign-in prompts" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    expect(await within(sheet).findByText("The note was not changed")).toBeTruthy();
    expect(within(sheet).getByText("A title is needed.")).toBeTruthy();
    expect((within(sheet).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Sign-in prompts");
    refuse = false;
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit a note" })).toBeNull());
    expect(await screen.findByText(/The note is changed/)).toBeTruthy();
    // Where the switch is, as a button: its Build tab.
    fireEvent.click(within(screen.getByRole("region", { name: "Findings this agent shared" })).getByRole("button", { name: "Open its Build tab" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Build" }).getAttribute("aria-selected")).toBe("true"));
  });

  it("says when a fact's words are another account's, and lets the owner trust them (sweep 4, R4B1-2)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const fact = { id: "99999999-9999-4999-8999-999999999997", title: "Fans", body: "The case fan spins up at night.", source: { by: "agent", wordsBy: { id: "acc-operator", role: "operator" } }, createdAt: ago(600), updatedAt: ago(600), freshUntil: ago(-6000), stale: false, pinned: false, shared: true, readRole: "operator", indexed: false, othersWords: true };
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        facts: [fact], shared: [], episodes: [], thread: null,
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80 },
        search: { byMeaning: false, model: "fake", pending: 0, vectors: 0 },
      },
      [`PUT /api/v1/agents/${keeperId}/memory/notes/${fact.id}`]: { ...fact, othersWords: false },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const facts = await screen.findByRole("table", { name: "Notes Server Keeper keeps" });
    expect(facts.textContent).toContain("another account's words");
    fireEvent.click(within(facts).getByRole("button", { name: "Trust the note Fans" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ trusted: true }));
  });

  it("marks another agent's shared fact that is another account's words, and trusts it on that agent (sweep 5, R5B4-6)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const shared = (id: string, extra: Record<string, unknown>) => ({ id, agentId: helperId, title: "Drive readings", body: "sda is 42% full.", from: "IT Support helper", updatedAt: ago(60), stale: false, injection: false, othersWords: true, canTrust: true, ...extra });
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        facts: [], episodes: [], thread: null,
        shared: [shared("n-1", {}), shared("n-2", { title: "Fan speed", othersWords: false }), shared("n-3", { title: "Not mine to trust", canTrust: false })],
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80 },
        search: { byMeaning: false, model: "fake", pending: 0, vectors: 0 },
      },
      [`PUT /api/v1/agents/${helperId}/memory/notes/n-1`]: { id: "n-1", othersWords: false },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const table = await screen.findByRole("table", { name: "Notes other agents share" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0].textContent).toContain("another account's words");
    expect(rows[1].textContent).not.toContain("another account's words");
    expect(within(table).queryByRole("button", { name: "Trust the shared note Fan speed" })).toBeNull();
    expect(within(table).queryByRole("button", { name: "Trust the shared note Not mine to trust" })).toBeNull();
    fireEvent.click(within(table).getByRole("button", { name: "Trust the shared note Drive readings" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")).toMatchObject({ path: `/api/v1/agents/${helperId}/memory/notes/n-1`, body: { trusted: true } }));
  });
});

describe("findings (M44)", () => {
  it("shows both switches on the Build tab, on for an agent saved before them, and saves the owner's choice", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: detail(2),
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json({ ...detail(3), spec: JSON.parse(String(init?.body)).spec }),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const share = await screen.findByRole("switch", { name: "Shares its findings with the other agents" });
    const use = screen.getByRole("switch", { name: "Uses the other agents' findings" });
    expect([share.getAttribute("aria-checked"), use.getAttribute("aria-checked")]).toEqual(["true", "true"]);
    // Each with a line of what it does, in the Team step.
    const team = screen.getByRole("heading", { name: /Team/ }).closest("section") as HTMLElement;
    expect(team.textContent).toContain("so the other agents need not look again");
    expect(team.textContent).toContain("when you ask it to check now");
    // Which limit to raise for a run that keeps running out: each is said by what it does.
    expect(screen.getByText(/the time limit is when the run is stopped\./)).toBeTruthy();
    fireEvent.click(use);
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect((calls.find((call) => call.method === "PUT")?.body as { spec: AgentSpec } | undefined)?.spec.sharing).toEqual({ shareFindings: true, useFindings: false }));
  });

  // The server resolves a helper saved before them (findings.test.mjs); the form shows what it is sent.
  it("shows the findings switches the server sends for an IT Support helper saved before them", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    const saved = detail(2, "IT Support helper");
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: { ...saved, template: "it-support", spec: { ...saved.spec, sharing: { shareFindings: false, useFindings: true } } } }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect((await screen.findByRole("switch", { name: "Shares its findings with the other agents" })).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("switch", { name: "Uses the other agents' findings" }).getAttribute("aria-checked")).toBe("true");
  });

  it("lists on the Memory tab what it shared and what it can use, with their age and freshness, and forgets one it shared", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=memory&agent=${keeperId}`);
    const finding = (id: string, extra: Record<string, unknown>) => ({ id, kind: "routine", title: "Keep a picture of this server.", body: "**All well**: no alerts.", from: "Server Keeper", agentId: keeperId, updatedAt: ago(180), freshUntil: ago(-60 * 23), stale: false, readRole: "owner", runId: "run-1", unsure: false, partial: false, ...extra });
    const shared = finding("f-1", {});
    const usable = finding("f-2", { title: "Survey this server", body: "Where to focus\n1. sdb is failing.", from: "Environment Scout", agentId: helperId, updatedAt: ago(60 * 26), freshUntil: ago(-60 * 24 * 6), unsure: true });
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/memory`]: {
        findings: { shared: [shared, { ...finding("f-3", { kind: "answer", title: "Asked: Is it fine?", stale: true, freshUntil: ago(10) }) }], usable: [usable] },
        facts: [], shared: [], episodes: [], thread: null,
        settings: { enabled: true, share: true, threads: true, turns: 6, freshDays: 14, maxNotes: 80, shareFindings: true, useFindings: true },
        search: { byMeaning: false, model: "fake", pending: 0, vectors: 0 },
      },
      [`DELETE /api/v1/agents/${keeperId}/memory/notes/f-1`]: { forgotten: true },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const mine = await screen.findByRole("table", { name: "Findings Server Keeper shared" });
    const rows = within(mine).getAllByRole("row").slice(1);
    expect(rows[0].textContent).toContain("3 hours ago");
    expect(rows[0].textContent).toContain("for 23 hours more");
    // Its words drawn as prose, never as stars.
    expect(rows[0].querySelector("strong")?.textContent).toBe("All well");
    expect(rows[0].textContent).not.toContain("**");
    expect(rows[1].textContent).toContain("went stale 10 minutes ago");
    const theirs = screen.getByRole("table", { name: "Other agents' findings Server Keeper can use" });
    expect(theirs.textContent).toContain("from Environment Scout");
    expect(theirs.textContent).toContain("26 hours ago");
    expect(theirs.textContent).toContain("not sure");
    expect(screen.getByRole("region", { name: "How it recalls" }).textContent).toContain("Shares its findings");
    // Forgetting asks first (M48.7), and says the other agents then look for themselves.
    fireEvent.click(within(mine).getByRole("button", { name: "Forget the finding Keep a picture of this server." }));
    const dialog = await screen.findByRole("dialog", { name: "Forget “Keep a picture of this server.”?" });
    expect(dialog.textContent).toContain("a run that would have used it looks for itself");
    fireEvent.click(within(dialog).getByRole("button", { name: "Forget" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path.endsWith("/memory/notes/f-1"))).toBe(true));
  });

  it("says on Usage how many runs findings saved this week", async () => {
    window.history.replaceState(null, "", "/?view=agents&tab=usage");
    serve(base({ "GET /api/v1/agents/usage": { ...usage, findings: { days: 7, runsSaved: 3, answers: 5 } }, "GET /api/v1/agents/runtime": runtime }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const today = await screen.findByRole("region", { name: "Today" });
    expect(today.textContent).toContain("Runs saved by using findings this week");
    expect(today.textContent).toMatch(/Runs saved by using findings this week\s*3/);
    expect(today.textContent).toMatch(/Answers that used another agent's findings\s*5/);
  });

  it("draws the latest digest's markdown as prose on the Agents tab, with its script kept as text", async () => {
    serve(base({ "GET /api/v1/agents/glance": { enabled: true, paused: false, runnerOnline: true, digest: { agentId: keeperId, agentName: "Server Keeper", runId: finishedRun.id, at: ago(240), excerpt: "**Daily digest complete.**\n- No alerts [T1].\n- <script>alert(1)</script>", state: "completed" }, cardsWaiting: 1 } }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const digest = await screen.findByRole("region", { name: "Latest digest" });
    await waitFor(() => expect(digest.querySelector("strong")?.textContent).toBe("Daily digest complete."));
    expect(digest.textContent).not.toContain("**");
    expect(digest.querySelectorAll("li")).toHaveLength(2);
    expect(digest.querySelector("script")).toBeNull();
    expect(digest.textContent).toContain("<script>alert(1)</script>");
  });
});

describe("the evaluation", () => {
  it("shows how the last evaluation scored, each answer against what right means, and runs it again", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=evaluation&agent=${keeperId}`);
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}/evaluation`]: {
        questions: [{ id: "q1", question: "What is this server called?", expect: { fact: "hostname" } }, { id: "q2", question: "How do I restore?", expect: { includes: ["backup"] } }],
        runs: [{ id: "99999999-9999-4999-8999-999999999999", version: 2, state: "done", score: 0.5, createdAt: ago(120), finishedAt: ago(118), results: [
          { questionId: "q1", question: "What is this server called?", expected: { fact: "hostname", value: "homebox" }, runId: finishedRun.id, passed: true, found: "homebox" },
          { questionId: "q2", question: "How do I restore?", expected: { includes: ["backup"] }, runId: null, passed: false, found: null },
        ] }],
        canEdit: true,
      },
      [`POST /api/v1/agents/${keeperId}/evaluation/run`]: () => json({ id: "run-e", version: 2, state: "running", results: [], score: null, createdAt: ago(0), finishedAt: null }, 202),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const result = await screen.findByRole("table", { name: "The latest evaluation's answers" });
    const rows = within(result).getAllByRole("row").slice(1);
    expect(rows[0].textContent).toContain("Its name: homebox");
    expect(rows[0].getAttribute("data-status")).toBeNull();
    expect(rows[1].getAttribute("data-status")).toBe("danger");
    expect(screen.getByRole("region", { name: "Latest result" }).textContent).toContain("1 of 2 right");
    fireEvent.click(screen.getByRole("button", { name: "Run the evaluation now" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path.endsWith("/evaluation/run"))).toBe(true));
  });

  // M109: a changed question was dropped by another tab unasked, as the Build tab's changes once were.
  it("asks before another tab, or the browser, drops changed questions", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=evaluation&agent=${keeperId}`);
    serve(base({
      [`GET /api/v1/agents/${keeperId}/evaluation`]: { questions: [{ id: "q1", question: "What is this server called?", expect: { fact: "hostname" } }], runs: [], canEdit: true },
      "GET /api/v1/agents/usage": usage, "GET /api/v1/agents/runtime": runtime,
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const closing = () => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
    const field = await screen.findByDisplayValue("What is this server called?");
    expect(closing()).toBe(false);
    fireEvent.change(field, { target: { value: "What is this box called?" } });
    await waitFor(() => expect(closing()).toBe(true));
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    expect(screen.getByRole("tab", { name: "Evaluation" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText(/Leaving the Evaluation tab drops the questions you changed/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect((screen.getByDisplayValue("What is this box called?") as HTMLInputElement)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    fireEvent.click(screen.getByRole("button", { name: "Drop the changes" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Usage" }).getAttribute("aria-selected")).toBe("true"));
    expect(closing()).toBe(false);
  });

  it("lists the built-in questions, follows accuracy over time and flags a drop (M40)", async () => {
    window.history.replaceState(null, "", `/?view=agents&tab=evaluation&agent=${keeperId}`);
    const point = (id: string, hoursAgo: number, score: number, version: number) => ({ id, at: ago(hoursAgo * 60), score, version, model: "unsloth/Qwen3.5-4B-GGUF", nightly: true, right: Math.round(score * 5), questions: 5 });
    serve(base({
      [`GET /api/v1/agents/${keeperId}/evaluation`]: {
        builtIn: [
          { id: "builtin-drives", question: "Which drives are connected to this server?", expect: { fact: "drives" }, tool: "storage.health", builtIn: true },
          { id: "builtin-pihole", question: "Where does Pi-hole run on this server?", expect: { fact: "piholePlacement" }, tool: "where.runs", builtIn: true },
        ],
        questions: [],
        runs: [{ id: "e3", version: 3, state: "done", score: 0.6, createdAt: ago(60), finishedAt: ago(55), createdBy: null, results: [
          { questionId: "builtin-drives", question: "Which drives are connected to this server?", expected: { fact: "drives", value: [{ device: "/dev/nvme0n1", transport: "nvme", system: true }, { device: "/dev/sda", transport: "usb", system: false }] }, runId: finishedRun.id, passed: false, found: "Wrong: calls /dev/sda the system disk" },
        ] }],
        canEdit: true,
        history: [point("e1", 50, 1, 2), point("e2", 26, 1, 2), point("e3", 1, 0.6, 3)],
        drop: { from: 1, to: 0.6, previous: 1, at: ago(55), evalId: "e3", version: 3, previousVersion: 2, model: "unsloth/Qwen3.5-4B-GGUF", previousModel: "unsloth/Qwen3.5-4B-GGUF" },
        people: [{ day: "2026-09-29", up: 2, down: 1 }],
        nightly: { quietHours: { start: "02:00", end: "06:00" }, next: "tonight" },
      },
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const drop = await screen.findByText("Accuracy dropped to 60%");
    expect(drop.closest("[role]")?.textContent ?? drop.parentElement?.textContent).toMatch(/against 100% before\. Its instructions changed in between \(v2 to v3\)/);
    const builtIn = screen.getByRole("region", { name: "Built-in questions" });
    expect(builtIn.textContent).toContain("Which drives are connected to this server?");
    expect(builtIn.textContent).toContain("asked every night, 02:00 to 06:00");
    expect(within(screen.getByRole("table", { name: "The latest evaluation's answers" })).getAllByRole("row")[1].textContent).toContain("Which drives are connected: /dev/nvme0n1 (system), /dev/sda");
    const accuracy = screen.getByRole("region", { name: "Accuracy over time" });
    expect(accuracy.textContent).toContain("From 100% to 60% over 3 evaluations.");
    expect(accuracy.textContent).toContain("people said 2 right and 1 wrong this month");
    const rows = within(within(accuracy).getByRole("table", { name: "Each evaluation's score" })).getAllByRole("row").slice(1);
    expect(rows[0].getAttribute("data-status")).toBe("warning");
    expect(rows[0].textContent).toContain("60% · 3/5");
  });
});

describe("the list's poll (audit B3.2)", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("reads every five seconds for two minutes while the runner is not answering, then every half minute", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The rate the list last set: only its poll sets an interval of a second or more on this tab
    // (waitFor checks every 50 ms).
    const intervals = vi.spyOn(globalThis, "setInterval");
    const rate = () => intervals.mock.calls.map((call) => call[1] ?? 0).filter((delay) => delay >= 1_000).at(-1);
    let at = now;
    const calls = serve(base({
      "GET /api/v1/agents": overview({ runner: { ...runner, online: false } }),
      "GET /api/v1/agents/runtime": runtime,
    }));
    render(<AgentsPage csrfToken="csrf" now={() => at} />);
    await screen.findByRole("table", { name: "Agents on this server" });
    const reads = () => calls.filter((call) => call.method === "GET" && call.path === "/api/v1/agents").length;
    const wait = async (ms: number) => { at += ms; await vi.advanceTimersByTimeAsync(ms); };
    try {
      // An effect sets the rate, once the first read is drawn.
      await waitFor(() => expect(rate()).toBe(5_000));
      const first = reads();
      await wait(30_000);
      expect(rate()).toBe(5_000);
      expect(reads() - first).toBe(6);
      // Past two minutes with nothing changed: the half-minute rate. It is set when a read renders
      // the page again, and the reads sent during a long jump of the clock land some steps later: on
      // a slow runner the change came in the middle of the half minute counted, and three reads were
      // seen. So one half minute is counted from when the page has changed rate.
      await wait(100_000);
      await waitFor(() => expect(rate()).toBe(30_000));
      const later = reads();
      await wait(30_000);
      expect(reads() - later).toBe(1);
    } finally {
      intervals.mockRestore();
    }
  });
});
