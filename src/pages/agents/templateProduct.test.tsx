/**
 * Templates as a product (M69), in the Builder: a template's parameters asked with its name and
 * filled into its words, and the fields behind its template settled by the maker. Its own file: the
 * page reads the agents' catalog once a page load, and this one has a template the others lack.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentsPage from "./AgentsPage";
import { type AgentDetail, type AgentSpec, type Catalog, type Overview } from "./api";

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
const overview = (): Overview => ({
  module, runner, agents: [summary(keeperId, "Server Keeper"), summary(helperId, "IT Support helper", { template: "it-support", lastRun: null })] as Overview["agents"],
  queue: { queued: 0, running: 0, dropped: 0 }, cardsWaiting: 0, can: { create: true, configure: true, pause: true },
});
const memoryTools = [
  { id: "memory.search", fn: "memory_search", title: "Search memory", description: "What it remembers.", category: "memory", categoryTitle: "Memory", role: "viewer", cost: "cheap", writes: null, defaultOff: false, params: [] },
  { id: "notes.write", fn: "notes_write", title: "Write own notes", description: "Keeps a note.", category: "memory", categoryTitle: "Memory", role: "viewer", cost: "cheap", writes: "notes", defaultOff: false, params: [] },
] as Catalog["tools"];
const catalog: Catalog = {
  operations: [{ id: "app.backup", title: "Back up application data", risk: "medium" }, { id: "app.update", title: "Update an application", risk: "medium" }],
  templates: [
    { id: "server-keeper", title: "Server Keeper", summary: "The resident agent.", spec, questions: [] },
    { id: "blank", title: "Blank", summary: "Start from nothing.", spec: { ...spec, name: "New agent", triggers: { ask: true, schedule: null, events: [], webhook: false } }, questions: [] },
  ],
  tools: [
    { id: "server.facts", fn: "server_facts", title: "Server facts", description: "Name, system, load.", category: "boxpilot", categoryTitle: "BoxPilot's reads", role: "viewer", cost: "cheap", writes: null, defaultOff: false, params: [] },
    { id: "logs.query", fn: "logs_query", title: "Logs", description: "Bounded logs.", category: "boxpilot", categoryTitle: "BoxPilot's reads", role: "operator", cost: "moderate", writes: null, defaultOff: false, params: [] },
    { id: "plan.propose", fn: "plan_propose", title: "Propose a plan", description: "A card.", category: "action", categoryTitle: "Actions", role: "viewer", cost: "cheap", writes: "cards", defaultOff: false, params: [] },
    { id: "web.search", fn: "web_search", title: "Web search (SearXNG)", description: "Opt-in.", category: "web", categoryTitle: "Web (opt-in)", role: "operator", cost: "moderate", writes: null, defaultOff: true, params: [] },
    ...memoryTools,
  ],
  events: [{ id: "health.alert", title: "A health alert is raised" }],
  limits: { budget: { runsPerDay: { min: 1, max: 200, default: 12 }, modelSecondsPerDay: { min: 10, max: 7200, default: 900 }, stepsPerRun: { min: 1, max: 12, default: 6 }, tokensPerRun: { min: 500, max: 32000, default: 12000 }, runSeconds: { min: 30, max: 1800, default: 600 } }, module: { runsPerDay: { min: 10, max: 2000 }, modelSecondsPerDay: { min: 60, max: 86400 } } },
  categories: { boxpilot: "BoxPilot's reads", action: "Actions", web: "Web (opt-in)", memory: "Memory" }, outputFormats: ["text", "json"], memoryTiers: { fact: "Notes it keeps" },
};
const detail = (version = 2, name = "Server Keeper"): AgentDetail => ({
  ...(summary(keeperId, name, { version }) as unknown as AgentDetail), spec: { ...spec, name }, prompt: "BoxPilot's rules.\nLook before you answer.",
  versions: [{ version: 1, note: null, createdBy: null, createdAt: ago(600) }, { version: 2, note: "Tighter budget", createdBy: null, createdAt: ago(60) }], createdBy: null,
  warnings: [], webhook: { enabled: false, minted: false }, specialists: [],
});
type Handler = (init: RequestInit | undefined, url: string) => Response | Promise<Response>;
// The app catalog's summary, as the Builder reads it for the apps installed now.
const appCatalog = { applications: [
  { manifest: { id: "pihole", name: "Pi-hole" }, live: { installed: true } },
  { manifest: { id: "jellyfin", name: "Jellyfin" }, live: { installed: true } },
  { manifest: { id: "nextcloud", name: "Nextcloud" }, live: null },
  { manifest: { id: "kopia", name: "Kopia" }, live: { installed: false } },
] };
function serve(routes: Record<string, Handler | unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input.toString(), "http://boxpilot.test");
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    if (route === undefined) return json({ error: `unexpected ${key}` }, 500);
    return typeof route === "function" ? (route as Handler)(init, url.toString()) : json(route);
  }));
  return calls;
}
const base = (extra: Record<string, Handler | unknown> = {}) => ({
  "GET /api/v1/agents": overview(),
  "GET /api/v1/agents/catalog": catalog,
  "GET /api/v1/agents/proposals": { proposals: [] },
  "GET /api/v1/agents/glance": { enabled: true, paused: false, runnerOnline: true, digest: null, cardsWaiting: 0 },
  "GET /api/v1/catalog": appCatalog,
  ...extra,
});


const librarian = {
  id: "media-librarian", title: "Media Librarian", summary: "Watches a media server's library and the drive under it.",
  spec: { ...spec, name: "Media Librarian", job: "Say how big {{app.name}}'s library is and how long until {{drive}} is full." }, questions: [],
  parameters: [
    { id: "app", kind: "app" as const, label: "Media server", default: "jellyfin", choices: [{ id: "jellyfin", name: "Jellyfin", present: true }, { id: "plex", name: "Plex", present: false }] },
    { id: "drive", kind: "drive" as const, label: "Media drive", default: "/mnt/media" },
  ],
};

describe("templates as a product (M69)", () => {
  it("asks a template's parameters with its name, fills its words with them, and sends them beside its own words", async () => {
    const calls = serve(base({
      "GET /api/v1/agents/catalog": { ...catalog, templates: [...catalog.templates, librarian] },
      "POST /api/v1/agents": detail(1),
      [`GET /api/v1/agents/${keeperId}`]: detail(1),
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Build" }));
    const card = await screen.findByRole("article", { name: "Media Librarian" });
    expect(card.textContent).toContain("Its job: Say how big Jellyfin's library is and how long until /mnt/media is full.");
    fireEvent.click(within(card).getByRole("button", { name: "Make a Media Librarian" }));
    const naming = screen.getByRole("dialog", { name: "Name your agent" });
    fireEvent.change(within(naming).getByLabelText(/^Media server/), { target: { value: "plex" } });
    expect(naming.textContent).toContain("Not on this server yet: its schedule waits until it is installed.");
    fireEvent.change(within(naming).getByLabelText(/^Media drive/), { target: { value: "/mnt/tv" } });
    expect(naming.textContent).toContain("Its job: Say how big Plex's library is and how long until /mnt/tv is full.");
    fireEvent.click(within(naming).getByRole("button", { name: "Make it" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === "/api/v1/agents")?.body).toEqual({ template: "media-librarian", spec: { ...librarian.spec, name: "Media Librarian" }, params: { app: "plex", drive: "/mnt/tv" } }));
  });

  it("shows each field behind its template with both sides, and settles it as the maker chooses", async () => {
    let behind = [{ field: "purpose", label: "Purpose", mine: "Mine.", template: "BoxPilot's." }, { field: "prompt.steps", label: "Steps", mine: "Read.", template: "Read.\nAnswer." }];
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: { ...detail(2), behindTemplate: behind },
      [`POST /api/v1/agents/${keeperId}/template`]: (init: RequestInit | undefined) => {
        const { field } = JSON.parse(String(init?.body));
        behind = field === "*" ? [] : behind.filter((change) => change.field !== field);
        return json({ ...detail(3), behindTemplate: behind });
      },
    }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const panel = await screen.findByRole("region", { name: "Behind its template" });
    expect(panel.textContent).toContain("Behind its template: 2 fields");
    const purpose = within(panel).getByRole("article", { name: "Purpose" });
    expect(purpose.textContent).toContain("Mine.");
    expect(purpose.textContent).toContain("BoxPilot's.");
    fireEvent.click(within(purpose).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Behind its template" })).queryByRole("article", { name: "Purpose" })).toBeNull());
    fireEvent.click(within(screen.getByRole("region", { name: "Behind its template" })).getByRole("button", { name: "Take the template's" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Behind its template" })).toBeNull());
    expect(calls.filter((call) => call.path === `/api/v1/agents/${keeperId}/template`).map((call) => call.body)).toEqual([{ field: "purpose", take: "mine" }, { field: "prompt.steps", take: "template" }]);
  });
});
