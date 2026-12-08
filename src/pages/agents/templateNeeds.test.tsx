/**
 * A watcher's app on the Build tab (M110, audit function 2.3): a template whose app is not on this
 * server says so on its card and as it is named, since its schedule waits for the app; nothing is
 * said when the app is there or could not be told. Its own file: the page reads the catalog once a
 * page load, and this one differs from the other tests'.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentsPage from "./AgentsPage";
import type { Catalog, Overview, Template } from "./api";
// The server's own templates and tools. Untyped .mjs, imported on purpose.
// @ts-expect-error -- untyped .mjs
import { agentTemplates } from "../../../server/agents/templates.mjs";
// @ts-expect-error -- untyped .mjs
import { describeTools, toolCategories } from "../../../server/agents/tool-catalog.mjs";
// @ts-expect-error -- untyped .mjs
import { agentEvents, budgetCeilings, outputFormats } from "../../../server/agents/spec.mjs";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });
beforeEach(() => { window.history.replaceState(null, "", "/?view=agents"); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const now = Date.parse("2026-12-03T10:00:00Z");
const needs: Record<string, Template["needs"]> = {
  "spyware-watch": { app: "theyspy", title: "TheySpy", present: false },
  "pihole-watcher": { app: "pihole", title: "Pi-hole", present: true },
  // Not a template that needs one today: here to show "could not be told" says nothing.
  "backup-auditor": { app: "kopia", title: "Kopia", present: null },
};
const templates: Template[] = (agentTemplates as Array<Omit<Template, "questions">>).map(({ id, title, summary, spec }) => ({ id, title, summary, spec, questions: [], needs: needs[id] ?? null }));
const catalog: Catalog = {
  templates,
  tools: describeTools(),
  events: Object.entries(agentEvents as Record<string, string>).map(([id, title]) => ({ id, title })),
  limits: { budget: budgetCeilings, module: { runsPerDay: { min: 10, max: 2_000 }, modelSecondsPerDay: { min: 60, max: 86_400 } } },
  categories: toolCategories, outputFormats, memoryTiers: { fact: "Facts it learned" },
};
const module = { enabled: true, paused: false, pausedUntil: null, killedAt: null, quietHours: { start: "02:00", end: "06:00" }, inQuietHours: false, notify: true };
const overview = { module, runner: { online: true, lastSeenAt: new Date(now).toISOString() }, agents: [], queue: { queued: 0, running: 0, dropped: 0 }, cardsWaiting: 0, can: { create: true, configure: true, pause: true } } as unknown as Overview;
const routes: Record<string, unknown> = {
  "GET /api/v1/agents": overview,
  "GET /api/v1/agents/catalog": catalog,
  "GET /api/v1/agents/proposals": { proposals: [] },
  "GET /api/v1/agents/glance": { enabled: true, paused: false, runnerOnline: true, digest: null, cardsWaiting: 0 },
};

describe("a template whose app is not on this server", () => {
  it("says so on its card and as it is named, and nothing when the app is there or could not be told", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input.toString(), "http://boxpilot.test");
      const route = routes[`${init?.method ?? "GET"} ${url.pathname}`];
      return route === undefined ? json({ error: `unexpected ${url.pathname}` }, 500) : json(route);
    }));
    render(<AgentsPage csrfToken="csrf" now={() => now} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Build" }));
    const said = "TheySpy is not on this server. Its schedule waits until TheySpy is installed; you can still ask it.";
    const spyware = await screen.findByRole("article", { name: "Spyware watch" });
    expect(within(spyware).getByText(said).className).toBe("agents-template__needs");
    for (const title of ["Pi-hole Watcher", "Backup Auditor", "Server Keeper"]) expect(screen.getByRole("article", { name: title }).textContent, title).not.toMatch(/is not on this server/);
    fireEvent.click(within(spyware).getByRole("button", { name: "Make a Spyware watch" }));
    expect(within(screen.getByRole("dialog", { name: "Name your agent" })).getByText(said)).toBeTruthy();
  });
});
