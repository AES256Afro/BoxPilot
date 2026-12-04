/**
 * The Builder (M111, audit design 2.1, 3.2, 7.3 and QoL 2.1 to 2.4): the form at full width with links
 * to its sections, the tools it uses rather than all of them, apps and operations chosen by name, a
 * copy in one step, Ctrl+S, and the agent chosen in one bar that asks before it drops changes. Its own
 * file: the page reads the agents' catalog once a page load, and this one has tools the others lack.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unsavedChanges } from "../../shell/unsaved";
import AgentsPage from "./AgentsPage";
import { installedApps, type AgentDetail, type AgentSpec, type Catalog, type Overview } from "./api";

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

describe("a Builder you can finish (M111)", () => {
  const keeper = (changes: Partial<AgentSpec> = {}): AgentDetail => ({ ...detail(2), spec: { ...spec, ...changes } });
  const open = (agent: AgentDetail, extra: Record<string, unknown> = {}) => {
    const calls = serve(base({
      [`GET /api/v1/agents/${keeperId}`]: agent,
      [`PUT /api/v1/agents/${keeperId}`]: (init: RequestInit | undefined) => json({ ...agent, version: 3, spec: JSON.parse(String(init?.body)).spec }),
      ...extra,
    }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    return calls;
  };
  const permission = (title: string) => screen.queryByRole("radiogroup", { name: `${title}: permission` });
  const chosen = (title: string) => within(permission(title) as HTMLElement).getAllByRole("radio").find((radio) => radio.getAttribute("aria-checked") === "true");
  const put = (calls: ReturnType<typeof serve>) => (calls.filter((call) => call.method === "PUT").at(-1)?.body as { spec: AgentSpec } | undefined)?.spec;

  it("lists the tools it uses, offers the rest to add, and turns a tool off with the control it follows, saying why", async () => {
    const calls = open(keeper({ tools: { ...spec.tools, "memory.search": "auto", "notes.write": "auto" } }));
    await screen.findByLabelText("Name");
    // Its five tools, by kind; the opt-in web search is not drawn until it is added.
    expect(["Server facts", "Logs", "Propose a plan", "Search memory", "Write own notes"].map((title) => permission(title) !== null)).toEqual([true, true, true, true, true]);
    expect(permission("Web search (SearXNG)")).toBeNull();
    expect(screen.getByRole("table", { name: "Memory: tools and their permissions" })).toBeTruthy();
    expect(chosen("Logs")?.textContent).toBe("On questions only");
    // What each does, on request.
    expect(screen.queryByText("Name, system, load.")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Say what each tool does" }));
    expect(screen.getByText("Name, system, load.")).toBeTruthy();
    // Added, it is on.
    const adding = screen.getByRole("combobox", { name: "A tool to add" }) as HTMLSelectElement;
    expect(Array.from(adding.options).filter((option) => option.value).map((option) => option.value)).toEqual(["web.search"]);
    const add = screen.getByRole("button", { name: "Add it" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.change(adding, { target: { value: "web.search" } });
    fireEvent.click(add);
    expect(chosen("Web search (SearXNG)")?.textContent).toBe("On");
    expect(screen.queryByRole("combobox", { name: "A tool to add" })).toBeNull();

    // Memory off: both memory tools go off with it, locked, and say why; on again, they come back.
    const remembers = screen.getByRole("switch", { name: /^Remembers between runs/ });
    const writes = screen.getByRole("checkbox", { name: /^Writes notes/ }) as HTMLInputElement;
    expect(writes.checked).toBe(true);
    fireEvent.click(remembers);
    for (const title of ["Search memory", "Write own notes"]) {
      expect(chosen(title)?.textContent, title).toBe("Off");
      expect(within(permission(title) as HTMLElement).getAllByRole("radio").every((radio) => (radio as HTMLButtonElement).disabled), title).toBe(true);
    }
    expect(screen.getAllByText("Off while it remembers nothing between runs (Memory).")).toHaveLength(2);
    expect(writes.checked).toBe(false);
    expect(writes.disabled).toBe(true);
    fireEvent.click(remembers);
    expect([chosen("Search memory")?.textContent, chosen("Write own notes")?.textContent]).toEqual(["On", "On"]);
    expect(writes.checked).toBe(true);
    // No notes: the tool that writes them goes off, and only that one.
    fireEvent.click(writes);
    expect([chosen("Search memory")?.textContent, chosen("Write own notes")?.textContent]).toEqual(["On", "Off"]);
    expect(screen.getByText("Off while it writes no notes (Memory).")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect(put(calls)).toBeTruthy());
    expect(put(calls)?.tools).toEqual({ "server.facts": "auto", "logs.query": "ask", "plan.propose": "auto", "memory.search": "auto", "notes.write": "off", "web.search": "auto" });
    expect(put(calls)?.outputs.notes).toBe(false);
    expect(put(calls)?.memory.enabled).toBe(true);
  });

  it("chooses apps and operations by name, and keeps an id the server no longer has until it is removed", async () => {
    const calls = open(keeper({ allow: { apps: ["pihole", "gone-app"], operations: ["app.backup"] } }));
    await screen.findByLabelText("Name");
    const apps = screen.getByRole("group", { name: "Apps it may look at" });
    expect(apps.textContent).toContain("Pi-hole");
    expect(apps.textContent).toContain("gone-appnot on this server");
    const appToAdd = within(apps).getByRole("combobox", { name: "An app to add" }) as HTMLSelectElement;
    expect(Array.from(appToAdd.options).filter((option) => option.value).map((option) => option.textContent)).toEqual(["Jellyfin"]);
    fireEvent.change(appToAdd, { target: { value: "jellyfin" } });
    fireEvent.click(within(apps).getByRole("button", { name: "Add" }));
    fireEvent.click(within(apps).getByRole("button", { name: "Remove gone-app" }));
    expect(apps.textContent).not.toContain("gone-app");
    const operations = screen.getByRole("group", { name: "Operations it may propose" });
    const operationToAdd = within(operations).getByRole("combobox", { name: "An operation to add" }) as HTMLSelectElement;
    expect(Array.from(operationToAdd.options).filter((option) => option.value).map((option) => option.textContent)).toEqual(["Update an application (app.update, medium risk)"]);
    fireEvent.change(operationToAdd, { target: { value: "app.update" } });
    fireEvent.click(within(operations).getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect(put(calls)?.allow).toEqual({ apps: ["pihole", "jellyfin"], operations: ["app.backup", "app.update"] }));
  });

  it("reads the apps installed only once an agent is open, not for the templates", async () => {
    const calls = serve(base());
    window.history.replaceState(null, "", "/?view=agents&tab=build");
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    expect(await screen.findByRole("button", { name: "Make a Server Keeper" })).toBeTruthy();
    expect(calls.some((call) => call.path === "/api/v1/catalog")).toBe(false);
  });

  it("types the app ids when the app catalog could not be read", async () => {
    const calls = open(keeper({ allow: { apps: ["pihole"], operations: "*" } }), { "GET /api/v1/catalog": () => json({ error: "The helper did not answer" }, 503) });
    const apps = await screen.findByLabelText("Apps it may look at") as HTMLInputElement;
    expect(apps.value).toBe("pihole");
    fireEvent.change(apps, { target: { value: "pihole, jellyfin" } });
    // The operations come with the agents' catalog, and are still chosen by name.
    fireEvent.click(screen.getByRole("button", { name: "Only some operations" }));
    expect(within(screen.getByRole("group", { name: "Operations it may propose" })).getByRole("combobox", { name: "An operation to add" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save as version 3" }));
    await waitFor(() => expect(put(calls)?.allow).toEqual({ apps: ["pihole", "jellyfin"], operations: [] }));
  });

  it("holds the save bar above the shell's dock along the window's foot, and not above one along the top", async () => {
    // A dock row in the bottom half of the window, one across the top, and the demo's strip.
    const dock = (top: number) => {
      const holder = document.createElement("nav");
      holder.className = "shell-dock";
      const row = holder.appendChild(document.createElement("ul"));
      row.getBoundingClientRect = () => ({ top, bottom: top + 74, left: 40, right: 350, width: 310, height: 74, x: 40, y: top, toJSON: () => null });
      return document.body.appendChild(holder);
    };
    const docks = [dock(window.innerHeight - 86), dock(0)];
    document.documentElement.style.setProperty("--shell-bottom-inset", "40px");
    try {
      open(keeper());
      const name = await screen.findByLabelText("Name");
      const lift = () => (document.querySelector(".agents-builder") as HTMLElement).style.getPropertyValue("--agents-savebar-lift");
      expect(lift()).toBe("0px");
      fireEvent.change(name, { target: { value: "Keeper" } });
      expect(lift()).toBe("94px");
      // No dock along the foot: only the strip.
      docks[0].remove();
      fireEvent(window, new Event("resize"));
      expect(lift()).toBe("40px");
    } finally {
      for (const element of docks) element.remove();
      document.documentElement.style.removeProperty("--shell-bottom-inset");
    }
  });

  it("saves with Ctrl+S or Cmd+S, and holds the save bar to the foot of the window while there is something to save", async () => {
    const calls = open(keeper());
    const name = await screen.findByLabelText("Name");
    const bar = screen.getByRole("group", { name: "Save" });
    expect(bar.classList.contains("agents-savebar--sticky")).toBe(false);
    // Nothing to save: the keys do nothing.
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    fireEvent.change(name, { target: { value: "Keeper" } });
    expect(bar.classList.contains("agents-savebar--sticky")).toBe(true);
    // Another chord is not Save.
    fireEvent.keyDown(window, { key: "S", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "s" });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    const pressed = new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true });
    window.dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true);
    await waitFor(() => expect(put(calls)?.name).toBe("Keeper"));
    expect(await screen.findByText("Saved as version 3.")).toBeTruthy();
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  });

  it("shows its versions and what the model is told as views of their own", async () => {
    open({ ...keeper({ triggers: { ...spec.triggers, webhook: true } }), webhook: { enabled: true, minted: false } });
    await screen.findByLabelText("Name");
    expect(screen.getByRole("region", { name: "Webhook" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete Server Keeper" })).toBeTruthy();
    const show = screen.getByRole("radiogroup", { name: "Show" });
    expect(screen.queryByText("The system prompt")).toBeNull();
    fireEvent.click(within(show).getByRole("radio", { name: "What the model is told" }));
    expect(screen.getByText("The system prompt")).toBeTruthy();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.queryByRole("group", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Webhook" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete Server Keeper" })).toBeNull();
    fireEvent.click(within(show).getByRole("radio", { name: "Versions (2)" }));
    expect(screen.getByRole("button", { name: "Compare version 1" })).toBeTruthy();
    fireEvent.click(within(show).getByRole("radio", { name: "Edit" }));
    expect(screen.getByLabelText("Name")).toBeTruthy();
  });

  it("makes a copy of the saved version under a new name and opens it, asking first about changes not saved", async () => {
    const copy = { ...detail(1, "Keeper two"), id: helperId };
    const definition = { boxpilotAgent: 1, template: "server-keeper", spec, questions: [] };
    const calls = open(keeper(), {
      [`GET /api/v1/agents/${keeperId}/export`]: definition,
      "POST /api/v1/agents/import": () => json(copy, 201),
      [`GET /api/v1/agents/${helperId}`]: copy,
    });
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Make a copy" }));
    const sheet = screen.getByRole("dialog", { name: "Make a copy" });
    const name = within(sheet).getByLabelText(/^Its name/) as HTMLInputElement;
    expect(name.value).toBe("Server Keeper (copy)");
    fireEvent.change(name, { target: { value: "  " } });
    expect((within(sheet).getByRole("button", { name: "Make the copy" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(name, { target: { value: " Keeper two " } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Make the copy" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/api/v1/agents/import")?.body).toEqual({ definition: JSON.stringify({ ...definition, spec: { ...spec, name: "Keeper two" } }) }));
    // The changes are not in the copy: the page stays until the owner says what to do with them.
    const notice = await screen.findByText("Your changes are not saved");
    expect(new URLSearchParams(window.location.search).get("agent")).toBe(keeperId);
    fireEvent.click(within(notice.closest(".ui-notice") as HTMLElement).getByRole("button", { name: "Drop the changes" }));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("agent")).toBe(helperId));
    expect(((await screen.findByLabelText("Name")) as HTMLInputElement).value).toBe("Keeper two");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("picks the agent in the bar under the tabs, through the Builder's question while changes are not saved, which the shell knows of too", async () => {
    const helper = { ...detail(1, "IT Support helper"), id: helperId };
    const calls = open(keeper(), { [`GET /api/v1/agents/${helperId}`]: helper, [`POST /api/v1/agents/${keeperId}/pause`]: summary(keeperId, "Server Keeper", { paused: true }) });
    const name = await screen.findByLabelText("Name");
    const bar = screen.getByRole("group", { name: "Agent" });
    expect(unsavedChanges()).toBeNull();
    fireEvent.change(name, { target: { value: "Changed" } });
    expect(unsavedChanges()?.words).toContain("Build tab");
    fireEvent.change(within(bar).getByLabelText("Which agent"), { target: { value: helperId } });
    const notice = screen.getByText("Your changes are not saved").closest(".ui-notice") as HTMLElement;
    expect(within(notice).getByRole("button", { name: "Save, then switch" })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get("agent")).toBe(keeperId);
    expect((within(bar).getByLabelText("Which agent") as HTMLSelectElement).value).toBe(keeperId);
    fireEvent.click(within(notice).getByRole("button", { name: "Keep editing" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Changed");
    fireEvent.change(within(bar).getByLabelText("Which agent"), { target: { value: helperId } });
    fireEvent.click(within(screen.getByText("Your changes are not saved").closest(".ui-notice") as HTMLElement).getByRole("button", { name: "Drop the changes" }));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("agent")).toBe(helperId));
    expect(((await screen.findByLabelText("Name")) as HTMLInputElement).value).toBe("IT Support helper");
    expect(unsavedChanges()).toBeNull();
    // The agent's state and Pause are in the bar too.
    fireEvent.change(within(bar).getByLabelText("Which agent"), { target: { value: keeperId } });
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("agent")).toBe(keeperId));
    fireEvent.click(within(bar).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === `/api/v1/agents/${keeperId}/pause`)).toBe(true));
  });
});


describe("the apps installed now, from the app catalog", () => {
  it("keeps only what is installed and named by a string id, and answers null for a reply it cannot read", async () => {
    const reply = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => json(body, status)));
    reply({ applications: [
      null, { manifest: null, live: { installed: true } }, { manifest: { id: 5, name: "Five" }, live: { installed: true } },
      { manifest: { id: "", name: "Blank" }, live: { installed: true } }, { manifest: { id: "half", name: "Half" }, live: { installed: "yes" } },
      { manifest: { id: "nameless", name: "  " }, live: { installed: true } }, { manifest: { id: "pihole", name: "Pi-hole" }, live: { installed: true } },
    ] });
    expect(await installedApps()).toEqual([{ id: "nameless", title: "nameless" }, { id: "pihole", title: "Pi-hole" }]);
    reply({ applications: "all of them" });
    expect(await installedApps()).toBeNull();
    reply({ error: "The helper did not answer" }, 503);
    expect(await installedApps()).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    expect(await installedApps()).toBeNull();
  });
});

describe("each limit against what the last runs used (M67.2)", () => {
  it("draws each per-run limit against its last runs and each day's against today, and moves as the figure is changed", async () => {
    const agent: AgentDetail = { ...detail(2), use: {
      runs: 14, stepsPerRun: { most: 6, typical: 3, stopped: 2, of: 14 }, tokensPerRun: { most: 9_100, typical: 4_000, stopped: 0, of: 14 },
      runSeconds: { most: 240, typical: 90, stopped: 0, of: 14 }, context: { most: 12_000, typical: 8_000, stopped: 0, of: 14, size: 16_384 },
    } };
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: agent }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    const rounds = await screen.findByLabelText("Tool rounds");
    const limits = document.getElementById("agents-form-limits")?.closest("section") as HTMLElement;
    const lines = () => [...limits.querySelectorAll(".agents-use")].map((line) => [line.textContent?.replace(/\s+/g, " ").trim(), (line as HTMLElement).dataset.status]);
    expect(lines()).toEqual([
      ["Today: 3 of 24 runs.", "good"],
      ["Today: 42 s of 30 min.", "good"],
      ["Its last 14 runs: up to 6 rounds, usually 3 rounds; 2 stopped at this limit.", "danger"],
      ["Its last 14 runs: up to 9,100 tokens, usually 4,000 tokens.", "good"],
      ["Its last 14 runs: up to 4 min, usually 1 min 30 s.", "good"],
      ["The model's context: its fullest run filled 12,000 of 16,384 tokens (73%), usually 49%. It is this server's, set on the Usage tab.", "good"],
    ]);
    // Lowered below what a run used, the line says so before it is saved.
    fireEvent.change(screen.getByLabelText("Reading room"), { target: { value: "8000" } });
    expect(lines()[3]).toEqual(["Its last 14 runs: up to 9,100 tokens, usually 4,000 tokens; more than this allows.", "danger"]);
    expect((rounds as HTMLInputElement).value).toBe("6");
  });

  it("draws nothing beside a limit when no run reported it", async () => {
    serve(base({ [`GET /api/v1/agents/${keeperId}`]: { ...detail(2), use: { runs: 0, stepsPerRun: null, tokensPerRun: null, runSeconds: null, context: null } } }));
    window.history.replaceState(null, "", `/?view=agents&tab=build&agent=${keeperId}`);
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    await screen.findByLabelText("Tool rounds");
    const limits = document.getElementById("agents-form-limits")?.closest("section") as HTMLElement;
    expect([...limits.querySelectorAll(".agents-use")].map((line) => line.textContent?.split(":")[0])).toEqual(["Today", "Today"]);
  });
});
