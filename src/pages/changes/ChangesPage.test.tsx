import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openActivityEvent } from "../../activityEvents";
import ChangesPage from "./ChangesPage";
import { SinceLooked } from "./SinceLooked";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const now = Date.parse("2026-12-03T15:00:00.000Z");
const entry = (id: string, at: string, words: string, extra: Record<string, unknown> = {}) => ({ id, at, cursor: `${at}~${id}`, type: "schedule.created", words, who: "alex", failed: false, routine: false, jobId: null, view: "automations", ...extra });

describe("Changes page (M60)", () => {
  it("lists the changes a day a panel, opens a job's log or the page a change belongs to, and pages back", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      asked.push(url);
      if (url.includes("before=")) return json({ entries: [entry("e3", "2026-11-28T09:00:00.000Z", "Schedule created: Nightly backup")], next: null, everyone: true });
      return json({ entries: [
        entry("e1", "2026-12-03T14:00:00.000Z", "Failed: Update Jellyfin", { type: "job.failed", failed: true, jobId: "job-1", view: "catalog" }),
        entry("e2", "2026-12-02T08:00:00.000Z", "People added: olly", { type: "people.added", view: "settings", who: "sam" }),
      ], next: "2026-12-02T08:00:00.000Z~2", everyone: true });
    }));
    const onNavigate = vi.fn();
    const opened: Array<string | null> = [];
    const listen = (event: Event) => opened.push((event as CustomEvent<{ jobId: string | null }>).detail.jobId);
    window.addEventListener(openActivityEvent, listen);
    render(<ChangesPage onNavigate={onNavigate} now={() => now} />);

    const today = await screen.findByRole("region", { name: "Today" });
    expect(within(today).getByText("Failed: Update Jellyfin")).toBeTruthy();
    expect(within(today).getByText("failed")).toBeTruthy();
    expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("1 job failed in a day");
    expect(screen.getByRole("region", { name: "Yesterday" })).toBeTruthy();
    expect(screen.getByText("sam")).toBeTruthy();

    fireEvent.click(within(today).getByRole("button", { name: "Open the log of Failed: Update Jellyfin" }));
    expect(opened).toEqual(["job-1"]);
    fireEvent.click(screen.getByRole("button", { name: "Open People added: olly" }));
    expect(onNavigate).toHaveBeenCalledWith("settings");

    fireEvent.click(screen.getByRole("button", { name: "Show older" }));
    expect(await screen.findByText("Schedule created: Nightly backup")).toBeTruthy();
    expect(new URL(asked.at(-1)!, "http://x").searchParams.get("before")).toBe("2026-12-02T08:00:00.000Z~2");
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();
    window.removeEventListener(openActivityEvent, listen);
  });

  it("asks for sign-ins and job steps only when switched on, and says when the trail could not be read", async () => {
    const asked: string[] = [];
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      asked.push(input.toString());
      return fail ? json({ error: "The database is busy" }, 503) : json({ entries: [], next: null, everyone: false });
    }));
    render(<ChangesPage onNavigate={vi.fn()} now={() => now} />);
    expect(await screen.findByText("The database is busy")).toBeTruthy();
    expect(asked[0]).not.toContain("everything");
    fail = false;
    fireEvent.click(screen.getByRole("switch", { name: "Sign-ins and job steps too" }));
    expect(await screen.findByText("No changes yet")).toBeTruthy();
    expect(asked.at(-1)).toContain("everything=1");
    // Not the owner: their own changes, without a column of their own name.
    expect(screen.getByText(/Your own changes/)).toBeTruthy();
  });
});

describe("Today's since you last looked (M60)", () => {
  it("takes a look with the CSRF token and lists what moved since the one before", async () => {
    let sent: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = init;
      return json({ since: "2026-12-02T22:10:00.000Z", first: false, more: true, everyone: true, entries: [entry("e1", "2026-12-03T03:00:00.000Z", "Done: Update Immich", { type: "job.completed", jobId: "job-2", view: "catalog" })] });
    }));
    const onNavigate = vi.fn();
    render(<SinceLooked csrfToken="csrf-token" onNavigate={onNavigate} now={() => now} />);
    const panel = await screen.findByRole("region", { name: "Since you last looked" });
    expect(within(panel).getByText("Done: Update Immich")).toBeTruthy();
    expect(within(panel).getByText(/^yesterday at /)).toBeTruthy();
    expect(within(panel).getByText("1+")).toBeTruthy();
    expect(sent?.method).toBe("POST");
    expect((sent?.headers as Record<string, string>)["X-BoxPilot-CSRF"]).toBe("csrf-token");
    fireEvent.click(within(panel).getByRole("button", { name: "All the changes" }));
    expect(onNavigate).toHaveBeenCalledWith("changes");
  });

  it("says nothing changed to the owner, and shows nothing to anyone else with nothing of their own", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ since: "2026-12-03T14:30:00.000Z", first: false, more: false, everyone: true, entries: [] })));
    render(<SinceLooked csrfToken="t" onNavigate={vi.fn()} now={() => now} />);
    expect(await screen.findByText(/^Nothing changed since today at /)).toBeTruthy();
    cleanup();

    const read = vi.fn(async () => json({ since: "2026-12-03T14:30:00.000Z", first: false, more: false, everyone: false, entries: [] }));
    vi.stubGlobal("fetch", read);
    const { container } = render(<SinceLooked csrfToken="t" onNavigate={vi.fn()} now={() => now} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.textContent).toBe("");
  });
});
