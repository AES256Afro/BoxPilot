import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NotificationSettings from "./NotificationsPanel";
import { openViewEvent } from "../../activityEvents";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
// newTopic()'s shape (server/ops/notifications.mjs): boxpilot- and twelve random bytes, base64url.
const randomTopic = /^boxpilot-[A-Za-z0-9_-]{16}$/;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("Notification settings", () => {
  it("offers to open the page a watched condition belongs to, and the weekly report's read failure says so (M49)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false });
      if (url.endsWith("/settings/watch")) return json({ targetConfigured: true, activeCount: 1, conditions: [
        { key: "schedule.failed", label: "A schedule keeps failing", active: true, details: [{ title: "Back up Jellyfin failed twice", since: null }] },
        { key: "drive.reconnected", label: "A drive dropped and came back", active: false, details: [] },
      ] });
      if (url.endsWith("/settings/weekly-report")) return json({ error: "the report store is locked" }, 500);
      if (url.includes("/api/v1/catalog")) return json({ applications: [], host: {} });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    const opened = vi.fn((event: Event) => (event as CustomEvent).detail);
    window.addEventListener(openViewEvent, opened);
    try {
      render(<NotificationSettings csrfToken="csrf-token" />);
      // The chip looked like a link and went nowhere: an active condition has Open, a clear one does not.
      fireEvent.click(await screen.findByRole("button", { name: "Open the page for A schedule keeps failing" }));
      expect(opened).toHaveBeenCalledTimes(1);
      expect(opened.mock.results[0].value).toEqual({ view: "system", options: { tab: "schedules" } });
      expect(screen.queryByRole("button", { name: "Open the page for A drive dropped and came back" })).toBeNull();
      // The panel used to vanish when its read failed.
      expect(await screen.findByText("The weekly report could not be read")).toBeTruthy();
      expect(within(screen.getByRole("region", { name: "Weekly report" })).getByRole("button", { name: "Try again" })).toBeTruthy();
    } finally {
      window.removeEventListener(openViewEvent, opened);
    }
  });

  it("saves an ntfy target with the owner password", async () => {
    let saved: string | undefined;
    let tests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications") && init?.method === "PUT") { saved = init.body as string; return json({ configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false }); }
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false });
      if (url.endsWith("/settings/notifications/test") && init?.method === "POST") { tests += 1; return json({ ok: true }); }
      if (url.endsWith("/catalog?view=summary")) return json({ applications: [{ manifest: { id: "ntfy", name: "ntfy" }, live: null }], host: {} });
      return json({ error: `unexpected ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    const opened = vi.fn();
    const listener = (event: Event) => opened((event as CustomEvent).detail);
    window.addEventListener("boxpilot:open-view", listener);
    render(<NotificationSettings csrfToken="csrf-token" />);

    expect(await screen.findByText("Off")).toBeTruthy();
    // Nothing to send to yet, and neither ntfy nor Gotify installed: where to get one is one press.
    expect(await screen.findByText("No notification server yet")).toBeTruthy();
    expect(screen.getByText("Install ntfy on this server, or use an ntfy server you already have.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open ntfy in Apps" }));
    expect(opened).toHaveBeenCalledWith({ view: "catalog", options: { app: "ntfy" } });
    window.removeEventListener("boxpilot:open-view", listener);
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8093" } });
    // The greyed Save says what it waits for, until the password is typed.
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Type your password to save.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    expect(screen.queryByText("Type your password to save.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // The test goes by itself once it is saved, and the panel says so.
    expect(await screen.findByText("Saved, and a test was sent. Check your device.")).toBeTruthy();
    expect(tests).toBe(1);
    expect(screen.getByText("On · ntfy")).toBeTruthy();
    expect(screen.queryByText("No notification server yet")).toBeNull();
    expect(JSON.parse(saved ?? "{}")).toEqual({ target: { kind: "ntfy", url: "http://127.0.0.1:8093", topic: expect.stringMatching(randomTopic) }, password: "correct horse battery" });
  });

  it("offers the ntfy running on this server, prefilling its loopback address in one click", async () => {
    let saved: string | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications") && init?.method === "PUT") { saved = init.body as string; return json({ configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false }); }
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false });
      if (url.endsWith("/settings/watch")) return json({ targetConfigured: false, activeCount: 0, conditions: [] });
      if (url.includes("/api/v1/catalog")) return json({ applications: [{ manifest: { id: "ntfy", name: "ntfy" }, live: { installed: true, container: { running: true }, urls: [{ host: 8093 }] } }], host: { lanAddress: "192.168.1.10", tailscaleDnsName: "homebox.tail0a1b.ts.net" } });
      return json({ error: `unexpected ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NotificationSettings csrfToken="csrf-token" />);

    // One click fills in the address the owner would otherwise have to know, and only the password is left.
    fireEvent.click(await screen.findByRole("button", { name: "Use the ntfy on this server" }));
    expect((screen.getByLabelText("Server URL") as HTMLInputElement).value).toBe("http://127.0.0.1:8093");
    // Now it explains how the phone actually receives, which loopback does not answer on its own.
    expect(screen.getByText(/subscribe to/)).toBeTruthy();
    expect(screen.getByText(/homebox\.tail0a1b\.ts\.net/)).toBeTruthy();
    // Publishing it on the tailnet is done on its catalog card: a button, not a pointer in prose.
    const opened = vi.fn((event: Event) => (event as CustomEvent).detail);
    window.addEventListener(openViewEvent, opened);
    fireEvent.click(screen.getByRole("button", { name: "Open ntfy in Apps" }));
    window.removeEventListener(openViewEvent, opened);
    expect(opened.mock.results[0].value).toEqual({ view: "catalog", options: { app: "ntfy" } });

    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Saved\./)).toBeTruthy();
    // M72: never "boxpilot", which anyone can subscribe to on a public server.
    expect(JSON.parse(saved ?? "{}").target).toEqual({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: expect.stringMatching(randomTopic) });
  });

  // M72: on public ntfy.sh anyone subscribed to "boxpilot" read every alert, sign-in pushes included.
  it("starts the topic as one nobody can guess, and keeps a saved one when changing the target", async () => {
    const answer = (saved: boolean) => vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications")) return json(saved ? { configured: true, kind: "ntfy", url: "https://ntfy.sh", topic: "my-own-topic", hasToken: false } : { configured: false, kind: null, url: null, topic: null, hasToken: false });
      return json({ applications: [], host: {} });
    });
    vi.stubGlobal("fetch", answer(false));
    render(<NotificationSettings csrfToken="csrf-token" />);
    const first = ((await screen.findByLabelText("Topic")) as HTMLInputElement).value;
    expect(first).toMatch(randomTopic);
    cleanup();
    render(<NotificationSettings csrfToken="csrf-token" />);
    expect(((await screen.findByLabelText("Topic")) as HTMLInputElement).value).toMatch(randomTopic);
    expect((screen.getByLabelText("Topic") as HTMLInputElement).value).not.toBe(first);
    cleanup();

    vi.stubGlobal("fetch", answer(true));
    render(<NotificationSettings csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    expect((screen.getByLabelText("Topic") as HTMLInputElement).value).toBe("my-own-topic");
  });

  // M103: the topic "boxpilot" was saved on many servers before the form stopped suggesting it.
  it("warns about a saved topic anyone can read, and Change fills in a new one", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "ntfy", url: "https://ntfy.sh", topic: "boxpilot", hasToken: false, guessable: true });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    expect(await screen.findByText("Anyone can read these alerts")).toBeTruthy();
    expect(screen.getByText(/readable by anyone/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect((screen.getByLabelText("Topic") as HTMLInputElement).value).toMatch(randomTopic);
  });

  it("warns the same way when the readable topic is the second target's", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "gotify", url: "http://127.0.0.1:8091", topic: null, hasToken: true, guessable: false, second: { configured: true, kind: "ntfy", url: "https://ntfy.sh", topic: "boxpilot", hasToken: false, guessable: true } });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    expect(await screen.findByText("Anyone can read these alerts")).toBeTruthy();
    expect(screen.getByText(/readable by anyone/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change the second target" }));
    expect((screen.getByLabelText("Topic") as HTMLInputElement).value).toMatch(randomTopic);
  });

  it("says a short topic on a public server can be read by anyone who knows it, and not on this house's own", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    await screen.findByLabelText("Topic");
    const warning = "Anyone who knows this topic can read it on a public server";
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://ntfy.sh" } });
    // The random topic it starts with is long enough.
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.change(screen.getByLabelText("Topic"), { target: { value: "boxpilot" } });
    expect(screen.getByText(warning)).toBeTruthy();
    for (const local of ["http://127.0.0.1:8093", "http://192.168.1.10:8093", "http://172.20.0.5", "https://homebox.example.ts.net", "http://100.64.0.5:8093", "http://ntfy.local", "http://homebox:8093", "http://[::1]:8093"]) {
      fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: local } });
      expect(screen.queryByText(warning), local).toBeNull();
    }
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://push.example.net" } });
    expect(screen.getByText(warning)).toBeTruthy();
  });

  // "Change" cannot show the saved token, and saving without retyping it wiped it (Gotify was refused).
  it("says an empty token keeps the saved one when the service is unchanged, and sends none", async () => {
    let saved: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications") && init?.method === "PUT") { saved = init.body as string; return json({ configured: true, kind: "gotify", url: "http://127.0.0.1:8092", topic: null, hasToken: true }); }
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "gotify", url: "http://127.0.0.1:8091", topic: null, hasToken: true });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    expect(screen.getByText(/Leave empty to keep the saved token/)).toBeTruthy();
    // Another service does not keep it, so the hint is not given there.
    fireEvent.change(screen.getByLabelText("Notification service"), { target: { value: "webhook" } });
    expect(screen.queryByText(/Leave empty to keep the saved token/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Notification service"), { target: { value: "gotify" } });
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8092" } });
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Saved\./)).toBeTruthy();
    expect(JSON.parse(saved ?? "{}").target).toEqual({ kind: "gotify", url: "http://127.0.0.1:8092" });
  });

  it("sends a test from a configured target", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications/test") && init?.method === "POST") return json({ sent: true, kind: "gotify" });
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "gotify", url: "http://127.0.0.1:8091", topic: null, hasToken: true });
      return json({ error: `unexpected ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NotificationSettings csrfToken="csrf-token" />);

    fireEvent.click(await screen.findByRole("button", { name: "Send a test" }));
    expect(await screen.findByText(/Test sent/)).toBeTruthy();
    // The service by its name, in the chip and in the facts.
    const panel = screen.getByRole("region", { name: /Where alerts go/ });
    expect(within(panel).getByText("On · Gotify")).toBeTruthy();
    expect(within(panel).getByText("Gotify")).toBeTruthy();
    expect(within(panel).queryByText("gotify")).toBeNull();
  });

  it("says when the settings or quiet hours could not be read, with Try again, rather than keeping the refusal as settings", async () => {
    let failing = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications")) return failing ? json({ error: "the settings store is locked" }, 500) : json({ configured: true, kind: "gotify", url: "http://127.0.0.1:8091", topic: null, hasToken: true });
      if (url.endsWith("/settings/quiet-hours")) return failing ? json({ error: "no" }, 500) : json({ enabled: false, start: "22:00", end: "07:00", holdHigh: false, held: 0, quietNow: false });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    const alerts = await screen.findByRole("region", { name: /Where alerts go/ });
    expect(await within(alerts).findByText("The notification settings could not be read")).toBeTruthy();
    expect(within(alerts).getByText("the settings store is locked")).toBeTruthy();
    // No form over settings that were never read.
    expect(within(alerts).queryByLabelText("Server URL")).toBeNull();
    expect(within(alerts).queryByText("Off")).toBeNull();
    const quiet = await screen.findByRole("region", { name: "Quiet hours" });
    expect(within(quiet).getByText("Quiet hours could not be read")).toBeTruthy();
    failing = false;
    fireEvent.click(within(alerts).getByRole("button", { name: "Try again" }));
    expect(await within(alerts).findByText("On · Gotify")).toBeTruthy();
    expect(within(alerts).queryByText("The notification settings could not be read")).toBeNull();
    fireEvent.click(within(quiet).getByRole("button", { name: "Try again" }));
    expect(await within(await screen.findByRole("region", { name: /Quiet hours/ })).findByRole("switch", { name: "Hold pushes overnight" })).toBeTruthy();
  });

  it("shows the weekly report's schedule, previews it, sends it now and turns it off (M30.4)", async () => {
    const report = { title: "Weekly report, 1 failed", message: "Sep 20 to Sep 27: 12 jobs ran, 1 failed: Back up application data (immich).\nBackups: 7 app backups this week; database backed up today." };
    const calls: string[] = [];
    let enabled = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/settings/weekly-report/preview")) return json(report);
      if (url.endsWith("/settings/weekly-report/send") && init?.method === "POST") return json({ sent: true, ...report });
      if (url.endsWith("/settings/weekly-report") && init?.method === "PUT") { enabled = JSON.parse(init.body as string).enabled; return json({ enabled, cadence: "Sundays at 09:00", nextDueAt: null, lastSentAt: null, lastResult: null, targetConfigured: true }); }
      if (url.endsWith("/settings/weekly-report")) return json({ enabled, cadence: "Sundays at 09:00", nextDueAt: "2026-10-04T13:00:00.000Z", lastSentAt: null, lastResult: "not-announced", targetConfigured: true });
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false });
      return json({ error: `unexpected ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<NotificationSettings csrfToken="csrf-token" />);

    expect(await screen.findByText("Weekly report")).toBeTruthy();
    expect(screen.getByText(/Sundays at 09:00, server time; next/)).toBeTruthy();
    expect(screen.getByText(/The last one reached no one/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Preview the report" }));
    const preview = await screen.findByLabelText("Weekly report preview");
    expect(preview.textContent).toContain("Weekly report, 1 failed");
    expect(preview.textContent).toContain("Back up application data (immich)");

    fireEvent.click(screen.getByRole("button", { name: "Send the report now" }));
    expect(await screen.findByText("Sent. Check your device.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Turn off the weekly report" }));
    expect(await screen.findByText(/^Off\./)).toBeTruthy();
    expect(calls).toContain("PUT /api/v1/settings/weekly-report");
    expect(screen.getByRole("button", { name: "Turn on the weekly report" })).toBeTruthy();
  });

  it("does not offer to send the report now without a target", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/settings/weekly-report")) return json({ enabled: true, cadence: "Sundays at 09:00", nextDueAt: "2026-10-04T13:00:00.000Z", lastSentAt: null, lastResult: null, targetConfigured: false });
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    expect(((await screen.findByRole("button", { name: "Send the report now" })) as HTMLButtonElement).disabled).toBe(true);
    // A greyed-out button says why, and what would enable it.
    expect(screen.getByText("Sending needs a notification target: set one above.")).toBeTruthy();
  });

  it("says a saved target's test was refused, rather than leaving it for the first real alert to find", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications") && init?.method === "PUT") return json({ configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false });
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false });
      if (url.endsWith("/settings/notifications/test")) return json({ error: "The server at 127.0.0.1:8093 refused the connection" }, 502);
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    await screen.findByText("Off");
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:8093" } });
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("The test did not go: The server at 127.0.0.1:8093 refused the connection")).toBeTruthy();
    expect(screen.getByText("Saved.")).toBeTruthy();
  });

  it("holds pushes overnight once quiet hours are on, and says how many are waiting", async () => {
    let saved: unknown;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/quiet-hours") && init?.method === "PUT") { saved = JSON.parse(String(init.body)); return json({ ...(saved as object), held: 0, quietNow: false }); }
      if (url.endsWith("/settings/quiet-hours")) return json({ enabled: false, start: "22:00", end: "07:00", holdHigh: false, held: 3, quietNow: false });
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false });
      if (url.endsWith("/settings/watch")) return json({ targetConfigured: true, activeCount: 0, conditions: [] });
      if (url.endsWith("/settings/weekly-report")) return json({ enabled: false, cadence: "Sundays at 09:00", nextDueAt: null, lastSentAt: null, lastResult: null, targetConfigured: true });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    // The other quiet hours (approval pushes) are somewhere else, and this panel says where.
    expect(await screen.findByText("Approval pushes have their own quiet hours, under the bell.")).toBeTruthy();
    const panel = await screen.findByRole("region", { name: "Quiet hours" });
    expect(within(panel).getByText("3")).toBeTruthy();
    const save = within(panel).getByRole("button", { name: "Save quiet hours" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(within(panel).getByRole("switch", { name: "Hold pushes overnight" }));
    fireEvent.change(within(panel).getByLabelText("From"), { target: { value: "23:00" } });
    fireEvent.change(within(panel).getByLabelText("Until"), { target: { value: "06:30" } });
    fireEvent.click(save);
    expect(await within(panel).findByText("Pushes wait from 23:00 to 06:30, server time.")).toBeTruthy();
    expect(saved).toEqual({ enabled: true, start: "23:00", end: "06:30", holdHigh: false });
  });

  it("switches a watched condition's push off, snoozes another and ends the snooze, for the owner only (M60)", async () => {
    const sent: Array<[string, unknown]> = [];
    let conditions = [
      { key: "storage.root.full", label: "Root disk nearly full", active: true, details: [{ title: "Root disk is 92% full", since: null }], enabled: true, snoozedUntil: null as string | null },
      { key: "docker.unhealthy", label: "A container is unhealthy", active: false, details: [], enabled: true, snoozedUntil: null as string | null },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.includes("/settings/watch/") && init?.method === "PUT") {
        const key = decodeURIComponent(url.split("/settings/watch/")[1]);
        const body = JSON.parse(String(init.body)) as { enabled?: boolean; snoozeHours?: number };
        sent.push([key, body]);
        conditions = conditions.map((condition) => condition.key !== key ? condition : { ...condition, ...(body.enabled !== undefined ? { enabled: body.enabled } : {}), ...(body.snoozeHours !== undefined ? { snoozedUntil: body.snoozeHours ? "2026-12-04T03:00:00.000Z" : null } : {}) });
        return json({ key });
      }
      if (url.endsWith("/settings/watch")) return json({ targetConfigured: true, activeCount: 1, conditions });
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    const list = await screen.findByRole("list", { name: "Conditions BoxPilot watches for" });
    fireEvent.click(within(list).getByRole("switch", { name: "Push Root disk nearly full" }));
    expect(await within(list).findByText("not pushed")).toBeTruthy();
    fireEvent.change(within(list).getByLabelText("Snooze A container is unhealthy"), { target: { value: "4" } });
    expect(await within(list).findByText(/^snoozed until /)).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "End the snooze on A container is unhealthy" }));
    await vi.waitFor(() => expect(within(list).queryByText(/^snoozed until /)).toBeNull());
    expect(sent).toEqual([["storage.root.full", { enabled: false }], ["docker.unhealthy", { snoozeHours: 4 }], ["docker.unhealthy", { snoozeHours: 0 }]]);
    cleanup();

    render(<NotificationSettings csrfToken="csrf-token" decides={false} />);
    const theirs = await screen.findByRole("list", { name: "Conditions BoxPilot watches for" });
    expect(within(theirs).queryByRole("switch")).toBeNull();
    expect(within(theirs).queryByLabelText(/^Snooze /)).toBeNull();
    expect(within(theirs).getByText("not pushed")).toBeTruthy();
  });

  it("asks Matrix for its room and access token, and no longer offers Telegram (M63)", async () => {
    let saved: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications") && init?.method === "PUT") { saved = init.body as string; return json({ configured: true, kind: "matrix", url: "https://matrix.example.org", topic: null, room: "!abc123:example.org", hasToken: true, second: { configured: false, kind: null, url: null, topic: null, hasToken: false } }); }
      if (url.endsWith("/settings/notifications")) return json({ configured: false, kind: null, url: null, topic: null, hasToken: false, second: { configured: false, kind: null, url: null, topic: null, hasToken: false } });
      if (url.endsWith("/settings/notifications/test")) return json({ sent: true, kind: "matrix" });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    const service = await screen.findByLabelText("Notification service") as HTMLSelectElement;
    expect([...service.options].map((option) => option.value)).toEqual(["ntfy", "gotify", "webhook", "discord", "matrix"]);
    fireEvent.change(service, { target: { value: "matrix" } });
    expect(screen.queryByLabelText("Topic")).toBeNull();
    fireEvent.change(screen.getByLabelText("Homeserver URL"), { target: { value: "https://matrix.example.org" } });
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    // No room and no access token yet: nothing a push could reach.
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Room ID"), { target: { value: "!abc123:example.org" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "syt_example_token" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText("Saved, and a test was sent. Check your device.")).toBeTruthy();
    expect(JSON.parse(saved ?? "{}")).toEqual({ target: { kind: "matrix", url: "https://matrix.example.org", room: "!abc123:example.org", token: "syt_example_token" }, password: "correct horse battery" });
    expect(screen.getByText("On · Matrix")).toBeTruthy();
    expect(screen.getByText("!abc123:example.org")).toBeTruthy();
  });

  it("adds a second target beside the first, tests each on its own, and never shows a Discord key (M63)", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const none = { configured: false, kind: null, url: null, topic: null, hasToken: false };
    const first = { configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot-Abc_123-xyz0", hasToken: false };
    const discord = { configured: true, kind: "discord", url: "https://discord.com/api/webhooks/123456789012345678/SecretKey-abc_123", topic: null, hasToken: false };
    let state: Record<string, unknown> = { ...first, second: none };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/settings/notifications")) calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/settings/notifications") && method === "PUT") { state = { ...first, second: discord }; return json(state); }
      if (url.endsWith("/settings/notifications")) return json(state);
      if (url.endsWith("/settings/notifications/test")) return json({ sent: true, kind: "discord" });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a second target…" }));
    const section = screen.getByRole("region", { name: "Also send to" });
    fireEvent.change(within(section).getByLabelText("Notification service"), { target: { value: "discord" } });
    // A Discord address carries its own key: no token field.
    expect(within(section).queryByLabelText(/Token/)).toBeNull();
    fireEvent.change(within(section).getByLabelText("Webhook URL"), { target: { value: discord.url } });
    fireEvent.change(within(section).getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved, and a test was sent. Check your device.")).toBeTruthy();
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ target: { kind: "discord", url: discord.url }, slot: "second", password: "correct horse battery" });
    expect(calls.filter((call) => call.url.endsWith("/test")).map((call) => call.body)).toEqual([{ slot: "second" }]);
    expect(screen.getByText("On · ntfy and Discord")).toBeTruthy();
    const shown = screen.getByRole("region", { name: "Also send to" });
    expect(within(shown).getByText("https://discord.com/api/webhooks/123456789012345678/…")).toBeTruthy();
    expect(document.body.textContent).not.toContain("SecretKey-abc_123");
    // Each target's test goes to it alone.
    fireEvent.click(screen.getByRole("button", { name: "Send a test" }));
    await screen.findByText("Test sent. Check your device.");
    fireEvent.click(within(shown).getByRole("button", { name: "Send a test to the second target" }));
    await vi.waitFor(() => expect(calls.filter((call) => call.url.endsWith("/test")).map((call) => call.body)).toEqual([{ slot: "second" }, { slot: "first" }, { slot: "second" }]));
  });

  it("says the second takes the first's place when the first is turned off (M63)", async () => {
    const discord = { configured: true, kind: "discord", url: "https://discord.com/api/webhooks/1/k", topic: null, hasToken: false };
    const none = { configured: false, kind: null, url: null, topic: null, hasToken: false };
    let saved: unknown;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/settings/notifications") && init?.method === "PUT") { saved = JSON.parse(String(init.body)); return json({ ...discord, second: none }); }
      if (url.endsWith("/settings/notifications")) return json({ configured: true, kind: "gotify", url: "http://127.0.0.1:8091", topic: null, hasToken: true, second: discord });
      return json({ applications: [], host: {} });
    }));
    render(<NotificationSettings csrfToken="csrf-token" />);
    expect(await screen.findByText("On · Gotify and Discord")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    // Only one form at a time: the second's section steps aside while the first is changed.
    expect(screen.queryByRole("region", { name: "Also send to" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await screen.findByText("The first target is off; Discord takes its place.")).toBeTruthy();
    expect(saved).toEqual({ target: null, password: "correct horse battery" });
    expect(screen.getByText("On · Discord")).toBeTruthy();
  });
});
