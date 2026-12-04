import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openViewEvent } from "../../activityEvents";
import SchedulesPanel from "./SchedulesPanel";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const schedule = {
  id: "s1", operationId: "app.backup", parameters: { id: "jellyfin" }, frequency: "daily", minute: 0, hour: 3, weekday: null,
  enabled: true, nextDueAt: "2026-08-21T03:00:00.000Z", lastRunAt: "2026-08-20T03:00:05.000Z", lastJobId: "j1", lastResult: "completed", lastOutcome: "ran", lastReason: null,
  title: "Back up application data", cadence: "daily at 03:00",
};

const answer = (schedules: unknown[]) => vi.fn(async (input: RequestInfo | URL) => {
  const url = input.toString();
  if (url.endsWith("/api/v1/schedules")) return json({ schedules });
  if (url.includes("/api/v1/catalog")) return json({ applications: [], host: {} });
  return json({ error: `unexpected ${url}` }, 500);
});

describe("Schedules panel", () => {
  it("lists schedules and creates a nightly app backup from its sheet", async () => {
    let created: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/schedules") && init?.method === "POST") { created = init.body as string; return json({ schedule }, 201); }
      if (url.endsWith("/api/v1/schedules")) return json({ schedules: [schedule] });
      if (url.includes("/api/v1/catalog")) return json({ applications: [{ manifest: { id: "jellyfin", name: "Jellyfin" }, live: { installed: true } }], host: {} });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<SchedulesPanel csrfToken="csrf-token" serverTimezone="Europe/Berlin" />);

    expect(await screen.findByText("daily at 03:00")).toBeTruthy();
    expect(screen.getByText(/^ran /)).toBeTruthy();
    // The app the schedule is for, by its name rather than its id.
    expect((await screen.findByText("Jellyfin")).className).toBe("automations-what__for");
    expect(screen.queryByText("jellyfin")).toBeNull();
    expect(screen.getByRole("columnheader", { name: /When \(Europe\/Berlin\)/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add a schedule" }));
    const sheet = await screen.findByRole("dialog", { name: "Run something on its own" });
    await within(sheet).findByRole("option", { name: "Back up Jellyfin" });
    fireEvent.change(within(sheet).getByLabelText("What to run"), { target: { value: "backup:jellyfin" } });
    fireEvent.change(within(sheet).getByLabelText("Time of day"), { target: { value: "02:30" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add schedule" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(JSON.parse(created ?? "{}")).toEqual({ operationId: "app.backup", parameters: { id: "jellyfin" }, frequency: "daily", minute: 30, hour: 2, weekday: null });
  });

  it("offers the reboot night to the owner only (M59)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/schedules")) return json({ schedules: [] });
      if (url.includes("/api/v1/catalog")) return json({ applications: [], host: {} });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a schedule" }));
    let sheet = await screen.findByRole("dialog", { name: "Run something on its own" });
    expect(within(sheet).getByRole("option", { name: "Restart the server if an update needs it" })).toBeTruthy();
    cleanup();

    render(<SchedulesPanel csrfToken="csrf-token" role="operator" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a schedule" }));
    sheet = await screen.findByRole("dialog", { name: "Run something on its own" });
    expect(within(sheet).queryByRole("option", { name: "Restart the server if an update needs it" })).toBeNull();
    expect(within(sheet).getByRole("option", { name: "Install all package updates" })).toBeTruthy();
  });

  it("asks before deleting a schedule, says what stops, and deletes only on the dialog's Delete (M49)", async () => {
    const deleted: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (init?.method === "DELETE") { deleted.push(url); return json({ deleted: true }); }
      if (url.endsWith("/api/v1/schedules")) return json({ schedules: deleted.length ? [] : [schedule] });
      if (url.includes("/api/v1/catalog")) return json({ applications: [], host: {} });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete the schedule: Back up application data" }));
    expect(deleted).toEqual([]);
    const dialog = await screen.findByRole("dialog", { name: "Delete the schedule: Back up application data?" });
    expect(dialog.textContent).toContain("To stop it for a while instead, pause it.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deleted).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Delete the schedule: Back up application data" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete the schedule: Back up application data?" })).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(deleted).toEqual(["/api/v1/schedules/s1"]));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows the approval-mode skip clearly", async () => {
    const blocked = { ...schedule, id: "s2", lastResult: "blocked-by-approval-mode", lastOutcome: "did-not-run", lastReason: "Approvals are set to always ask" };
    vi.stubGlobal("fetch", answer([blocked]));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    expect(await screen.findByText("did not run: approvals always ask for the password")).toBeTruthy();
    // Not a dead end: the row says what stops it, and where that is changed is a button away.
    expect(screen.getByText(/^Schedules are skipped while approvals always ask for the password\./)).toBeTruthy();
    const opened: unknown[] = [];
    const onOpen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, onOpen);
    fireEvent.click(screen.getByRole("button", { name: "Open Approvals" }));
    window.removeEventListener(openViewEvent, onOpen);
    expect(opened).toEqual([{ view: "settings", options: { tab: "approvals" } }]);
    // The catalog no longer knows this app: its id stands in.
    expect(screen.getByText("jellyfin").tagName).toBe("CODE");
    // Each row's buttons say which schedule they act on.
    expect(screen.getByRole("button", { name: "Pause Back up application data" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete the schedule: Back up application data" })).toBeTruthy();
  });

  it("pauses once however often the button is pressed, and says when the apps could not be listed", async () => {
    const puts: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (init?.method === "PUT") { puts.push(String(init.body)); await gate; return json({ schedule: { ...schedule, enabled: false } }); }
      if (url.endsWith("/api/v1/schedules")) return json({ schedules: [{ ...schedule, enabled: puts.length === 0 }] });
      if (url.includes("/api/v1/catalog")) return json({ error: "the catalog could not be read" }, 500);
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    const pause = await screen.findByRole("button", { name: "Pause Back up application data" });
    fireEvent.click(pause);
    await vi.waitFor(() => expect(pause.getAttribute("aria-busy")).toBe("true"));
    fireEvent.click(pause);
    expect((screen.getByRole("button", { name: "Delete the schedule: Back up application data" }) as HTMLButtonElement).disabled).toBe(true);
    release();
    expect(await screen.findByRole("button", { name: "Resume Back up application data" })).toBeTruthy();
    expect(puts).toEqual([JSON.stringify({ enabled: false })]);
    // "What to run" has no app's backup to offer, and says why.
    fireEvent.click(screen.getByRole("button", { name: "Add a schedule" }));
    const sheet = await screen.findByRole("dialog", { name: "Run something on its own" });
    expect(await within(sheet).findByText("The installed apps could not be listed, so their backups are not offered. Close and open this again.")).toBeTruthy();
  });

  it("shows a run whose job failed as failed, and one that could not start as did not run (M27.2)", async () => {
    // Starting the job used to be all the panel knew, so this backup read "ran" all week.
    const failed = { ...schedule, id: "s4", title: "Back up application data", lastResult: "failed: tar failed: disk full", lastOutcome: "failed", lastReason: "tar failed: disk full" };
    const refused = { ...schedule, id: "s5", title: "Refresh package lists", parameters: {}, lastResult: "error: previous run still active", lastOutcome: "did-not-run", lastReason: "previous run still active" };
    const running = { ...schedule, id: "s6", title: "Clean up Docker disk space", parameters: {}, lastResult: "started", lastOutcome: "running", lastReason: null };
    vi.stubGlobal("fetch", answer([failed, refused, running]));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    expect(await screen.findByText(/^failed /)).toBeTruthy();
    expect(screen.getByText("tar failed: disk full")).toBeTruthy();
    expect(screen.getByText(/^did not run /)).toBeTruthy();
    expect(screen.getByText("previous run still active")).toBeTruthy();
    expect(screen.getByText("running")).toBeTruthy();
    expect(screen.queryByText(/^ran /)).toBeNull();
    expect(screen.getByText(/^failed /).closest("tr")?.getAttribute("data-status")).toBe("danger");
  });

  it("marks an overdue schedule as behind", async () => {
    vi.stubGlobal("fetch", answer([{ ...schedule, id: "s3", overdue: true }]));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    expect(await screen.findByText("behind")).toBeTruthy();
    expect(screen.getByText("behind").closest("tr")?.getAttribute("data-status")).toBe("warning");
  });

  it("opens the last run's log in a sheet", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/schedules")) return json({ schedules: [schedule] });
      if (url.endsWith("/api/v1/jobs/j1")) return json({ job: { id: "j1", type: "op:app.backup", title: "Back up", state: "completed", risk: "medium", error: null, result: null, createdAt: "x", updatedAt: "x", steps: [], approvals: [] } });
      if (url.endsWith("/api/v1/jobs/j1/output")) return json({ output: "archive written" });
      return json({ applications: [] });
    }));
    render(<SchedulesPanel csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "View log: Back up application data" }));
    const sheet = await screen.findByRole("dialog", { name: "Back up application data" });
    expect(await within(sheet).findByText("archive written")).toBeTruthy();
  });
});
