import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openActivityEvent } from "../../activityEvents";
import type { OverviewReport, OverviewRow } from "./everything";
import type { WindowStatus } from "./ScheduleTab";
import UpdatesPage from "./UpdatesPage";

beforeEach(() => { window.history.replaceState(null, "", "/?tab=schedule"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const row = (more: Partial<OverviewRow>): OverviewRow => ({ id: "x", kind: "app", name: "X", installed: "1.0.0", newest: "1.0.1", state: "behind", reason: null, security: false, next: { by: "window", when: "04:30", only: null }, open: { view: "catalog", app: "x" }, window: { runs: true }, ...more });
const rows = [
  row({ id: "packages", kind: "packages", name: "Ubuntu packages", waiting: 4, securityCount: 1, security: true, next: { by: "window", when: "04:30", only: "security" }, open: { view: "updates", tab: "packages" } }),
  row({ id: "app:photos", name: "Photos" }),
  row({ id: "tool:npm:boxpilot:eslint", kind: "tool", name: "eslint", where: "Node.js 24", window: { runs: true, from: "2026-12-26T14:00:00.000Z" }, open: { view: "updates", tab: "runtimes" } }),
  row({ id: "app:wiki", name: "Wiki", newest: "1.1.0", next: { by: "you", when: null, only: null }, window: { runs: false, why: "A new minor version can change how it works" } }),
  row({ id: "app:dns", name: "Dns", state: "current", window: undefined, next: null }),
];
const overview = (enabled: boolean): OverviewReport => ({
  groups: [{ id: "server", title: "This server", rows }], counts: { behind: 4, held: 0, unknown: 0, current: 1, total: 5, security: 1 }, catalog: { version: "1.271.0", newerBoxPilot: null },
  read: { lists: null, boxpilot: null, node: null }, window: { enabled, startsAt: "04:30", endsAt: "06:30" }, generatedAt: "2026-12-23T14:10:00.000Z",
});
const night = (key: string, more: Partial<WindowStatus["nights"][number]> = {}) => ({ key, openedAt: key, closedAt: key, running: null, waitingFor: null, stopped: null, done: [], left: [], ...more });
const item = { id: "app:photos", kind: "apps" as const, name: "Photos", where: null, from: "0.9.9", to: "1.0.0", count: null };
const status = (more: Partial<WindowStatus> = {}, settings: Partial<WindowStatus["settings"]> = {}): WindowStatus => ({
  settings: { enabled: true, startsAt: "04:30", endsAt: "06:30", kinds: ["security", "tools", "apps", "node"], by: "alex", ...settings },
  next: { startsAt: "2026-12-24T04:30:00.000Z", endsAt: "2026-12-24T06:30:00.000Z", open: false }, blocked: null, open: null, nights: [], zone: "UTC", generatedAt: "2026-12-23T14:10:00.000Z", ...more,
});

function serve(first: WindowStatus, refuse: string | null = null) {
  let current = first;
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url === "/api/v1/updates/window") {
      if (init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as Partial<WindowStatus["settings"]>;
        sent.push(patch);
        if (refuse) return json({ error: refuse }, 400);
        current = { ...current, settings: { ...current.settings, ...patch } };
      }
      return json(current);
    }
    if (url.startsWith("/api/v1/updates/overview")) return json(overview(current.settings.enabled));
    if (url === "/api/v1/schedules") return json({ schedules: [{ id: "s1", operationId: "app.update", title: "Update application", cadence: "daily at 04:00", enabled: false, parameters: { subject: "wiki" } }, { id: "s2", operationId: "app.backup", title: "Back up application data", cadence: "daily at 03:00" }] });
    return json({ error: "no" }, 500);
  }));
  return sent;
}
const region = (name: string | RegExp) => within(screen.getByRole("region", { name }));

describe("Updates, Schedule", () => {
  it("says when the window opens, what goes in by itself, and why the rest waits", async () => {
    serve(status());
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await screen.findByRole("switch", { name: "Install small updates by themselves" })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/Every day from 04:30 to 06:30, as jobs in alex's name/)).toBeTruthy();
    await waitFor(() => expect(region(/^Goes in by itself/).getByRole("button", { name: "Photos" })).toBeTruthy());
    const itself = region(/^Goes in by itself/);
    expect(itself.getByRole("button", { name: "eslint" }).closest("tr")!.textContent).toContain("three days after BoxPilot first saw it");
    expect(itself.getByRole("button", { name: "Ubuntu packages" }).closest("tr")!.textContent).toContain("1 security update; the others wait for you");
    const yours = region(/^Waits for you/);
    expect(yours.getByRole("button", { name: "Wiki" }).closest("tr")!.textContent).toContain("A new minor version can change how it works");
    expect(yours.queryByRole("button", { name: "Dns" })).toBeNull();
    // Only the schedules that update something.
    expect(region(/^Your own schedules/).getByRole("listitem").textContent).toContain("Update application: wikidaily at 04:00Paused");
  });

  it("saves the hours and kinds together, and keeps them on the page when they are refused", async () => {
    const sent = serve(status());
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.change(await screen.findByLabelText("From"), { target: { value: "03:30" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Apps" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(sent).toEqual([{ startsAt: "03:30", endsAt: "06:30", kinds: ["security", "tools", "node"] }]);
    cleanup();
    serve(status(), "The window must be one to eight hours long");
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.change(await screen.findByLabelText("From"), { target: { value: "06:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("The window must be one to eight hours long")).toBeTruthy();
    expect((screen.getByLabelText("From") as HTMLInputElement).value).toBe("06:00");
  });

  it("shows a viewer the window and lets them change nothing", async () => {
    serve(status());
    render(<UpdatesPage csrfToken="csrf-token" role="viewer" />);
    expect((await screen.findByRole("switch", { name: "Install small updates by themselves" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Apps" }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText("Only the owner changes this.")).toBeTruthy();
  });

  it("lists the last nights with what happened to each update, and folds the older ones", async () => {
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openActivityEvent, listen);
    serve(status({ nights: [
      night("2026-12-23T04:30:00.000Z", { done: [{ ...item, result: "failed", reason: "The previous image was restored", jobId: "j1", at: "2026-12-23T04:36:00.000Z" }], stopped: "The system disk is nearly full", left: [{ ...item, id: "security", name: "Ubuntu's security updates", from: null, to: null, count: 2 }] }),
      ...[22, 21, 20, 19, 18, 17].map((day) => night(`2026-12-${day}T04:30:00.000Z`)),
    ] }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    await screen.findByRole("switch", { name: "Install small updates by themselves" });
    const nights = region(/^Last nights/);
    const last = nights.getAllByRole("listitem")[0];
    expect(last.textContent).toContain("1 did not hold, 1 left");
    expect(last.textContent).toContain("Photos 0.9.9 to 1.0.0");
    expect(last.textContent).toContain("The previous image was restored");
    expect(last.textContent).toContain("Ubuntu's security updates 2 packages");
    expect(nights.getByText("Show 2 more")).toBeTruthy();
    fireEvent.click(within(last).getByRole("button", { name: "See the job: Photos", hidden: true }));
    expect(opened).toEqual([{ jobId: "j1" }]);
    window.removeEventListener(openActivityEvent, listen);
  });

  it("says what runs now, what it waits for, and when nothing may start at all", async () => {
    serve(status({ open: night("2026-12-23T04:30:00.000Z", { closedAt: null, running: { ...item, jobId: "j2", at: "2026-12-23T04:31:00.000Z" } }) }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Updating now: Photos 0.9.9 to 1.0.0")).toBeTruthy();
    cleanup();
    serve(status({ open: night("2026-12-23T04:30:00.000Z", { closedAt: null, waitingFor: "Back up application data is running" }) }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Waiting: Back up application data is running.")).toBeTruthy();
    cleanup();
    serve(status({ blocked: "Approvals are set to always ask for your password" }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("The window is on, but nothing starts in it")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Approvals" })).toBeTruthy();
  });
});

describe("the window on Everything", () => {
  beforeEach(() => { window.history.replaceState(null, "", "/"); });

  it("is offered to the owner while it is off, and turned on with one press", async () => {
    const sent = serve(status({ next: null }, { enabled: false, by: null }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await screen.findByText(/3 of what is behind would go in/)).textContent).toContain("From 04:30 to 06:30");
    fireEvent.click(screen.getByRole("button", { name: "Turn it on" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Turn it on" })).toBeNull());
    expect(sent).toEqual([{ enabled: true }]);
    cleanup();
    serve(status({ next: null }, { enabled: false, by: null }));
    render(<UpdatesPage csrfToken="csrf-token" role="operator" />);
    await screen.findByRole("button", { name: "Photos" });
    expect(screen.queryByRole("button", { name: "Turn it on" })).toBeNull();
  });

  it("says on each row when it goes in, or why it waits", async () => {
    serve(status());
    render(<UpdatesPage csrfToken="csrf-token" />);
    const text = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!.textContent;
    expect(await text("Photos")).toContain("In the update window, at 04:30Or now, in Apps");
    expect(await text("Ubuntu packages")).toContain("The security ones in the update window, at 04:30");
    expect(await text("eslint")).toMatch(/In the update window, from .*26/);
    expect(await text("Wiki")).toContain("A new minor version can change how it works");
  });
});
