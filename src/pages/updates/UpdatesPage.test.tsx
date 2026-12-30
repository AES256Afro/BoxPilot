import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UpdatesPage from "./UpdatesPage";

// These are about the Packages tab and the page around it; Everything has its own file.
beforeEach(() => { window.history.replaceState(null, "", "/?tab=packages"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const staged = (id: string, type: string) => json({ job: { id, type: `op:${type}`, title: type, state: "awaiting_approval", risk: "medium", error: null, result: null, steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "medium risk" } }, 201);

const twoUpdates = { count: 2, securityCount: 1, rebootRequired: true, upgradable: [
  { name: "htop", suite: "noble", candidate: "3.3.0-4", installed: "3.2.2-2", architecture: "amd64" },
  { name: "libssl3t64", suite: "noble-security", candidate: "3.0.13-0ubuntu3.5", installed: "3.0.13-0ubuntu3.4", architecture: "amd64" },
] };

describe("Updates page", () => {
  it("says what waits first: the verdict, the counts and the strip, with the explanation behind the toggle", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: twoUpdates });
      if (url.endsWith("/operations/apt.unattended.inspect/inspect")) return json({ result: { installed: true, enabled: false } });
      return json({ error: "no" }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("htop")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Updates" })).toBeTruthy();
    // The verdict is about everything, so packages alone being read does not make one.
    expect(document.querySelector(".ui-page-header__verdict")?.textContent).toContain("Not read");
    expect(screen.getByRole("tab", { name: /Packages.*2.*1 security update/ })).toBeTruthy();
    expect(screen.getByText("Required")).toBeTruthy();
    const about = screen.getByRole("button", { name: "About Updates" });
    expect(about.getAttribute("aria-expanded")).toBe("false");
    // The security update carries its mark and its word.
    const row = screen.getByText("libssl3t64").closest("tr")!;
    expect(row.getAttribute("data-status")).toBe("warning");
    expect(within(row).getByText("security")).toBeTruthy();
  });

  it("routes the systemd manager to its own approval action and preserves normal service restarts", async () => {
    const calls: Array<{ url: string; body?: BodyInit | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      calls.push({ url, body: init?.body });
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: { count: 0, upgradable: [], servicesNeedingRestart: ["systemd-manager", "cron.service", "systemd-user"] } });
      if (url.endsWith("/operations/packages.curated.inspect/inspect")) return json({ result: { packages: [] } });
      if (url.endsWith("/operations/apt.unattended.inspect/inspect")) return json({ result: { installed: false, enabled: false } });
      if (url.endsWith("/jobs")) return json({ job: { id: "job-manager", state: "awaiting_approval", risk: "medium", steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false } }, 201);
      return json({ error: "unexpected request" }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    const refresh = await screen.findByRole("button", { name: "Finish applying updates" });
    expect(refresh.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(refresh);
    // The approval says what happens, not the command (sweep four).
    expect(await screen.findByText(/Starts the system manager again on the updated libraries/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("systemctl");
    expect(await screen.findByRole("button", { name: "Confirm and run" })).toBeTruthy();
    expect(calls.find((call) => call.url.endsWith("/operations/system.manager.reexec/jobs"))?.body).toBe(JSON.stringify({ parameters: {} }));
    expect(screen.queryByRole("button", { name: "Restart systemd-manager" })).toBeNull();
    expect(screen.getByRole("button", { name: "Restart cron" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restart systemd-user" })).toBeNull();
    expect(screen.getByText("Restart the server to refresh this process.")).toBeTruthy();
  });

  it("says in plain words what each approval does, with no apt command", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: { ...twoUpdates, servicesNeedingRestart: ["cron.service"] } });
      if (url.endsWith("/operations/apt.unattended.inspect/inspect")) return json({ result: { installed: true, enabled: false } });
      if (url.endsWith("/operations/packages.curated.inspect/inspect")) return json({ result: { packages: [] } });
      const staging = /\/operations\/([a-z.]+)\/jobs$/.exec(url);
      if (staging) return staged(`job-${staging[1]}`, staging[1]);
      return json({ error: "no" }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    const said = async (button: string, words: string) => {
      // Off while the lists are being read.
      const starts = await screen.findByRole("button", { name: button });
      await waitFor(() => expect(starts.hasAttribute("disabled")).toBe(false));
      fireEvent.click(starts);
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByText(words)).toBeTruthy();
      expect(dialog.textContent).not.toMatch(/apt-get|APT::|systemctl/);
      // Escape waits for the job to be staged, as Cancel does.
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false));
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await said("Install all updates", "Installs all 2 waiting updates, after asking Ubuntu for the newest list.");
    await said("Refresh lists", "Asks Ubuntu's mirrors what is new. Installs nothing.");
    await said("Turn on automatic updates", "Security updates install by themselves every night.");
    await said("Restart cron", "Stops and starts cron; anything using it is cut off for a moment.");
    fireEvent.click(screen.getByRole("tab", { name: /Install/ }));
    await said("Remove unused packages", "Removes packages nothing needs any more, with their settings.");
  });

  it("lists upgradable packages and upgrades selected ones through the approval dialog", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let jobPolls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      calls.push({ url, init });
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ operation: "apt.upgradable.inspect", result: twoUpdates });
      if (url.endsWith("/operations/apt.upgrade/jobs")) return json({ job: { id: "job-1", type: "op:apt.upgrade", title: "Install package updates", state: "awaiting_approval", risk: "medium", error: null, result: null, steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "medium risk" } }, 201);
      if (url.endsWith("/jobs/job-1/approve")) return json({ job: { id: "job-1", state: "applying" }, elevatedUntil: null }, 202);
      if (url.endsWith("/jobs/job-1")) {
        jobPolls += 1;
        return json({ job: { id: "job-1", type: "op:apt.upgrade", title: "Install package updates", state: jobPolls > 1 ? "completed" : "applying", risk: "medium", error: null, result: { upgraded: true }, steps: [{ name: "verify", state: "completed", detail: "Install package updates completed", createdAt: "2026-08-19T12:00:00.000Z" }], approvals: [] } });
      }
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);

    expect(await screen.findByText("htop")).toBeTruthy();
    expect(screen.getByText("noble-security")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Select all packages"));
    expect(screen.getByRole("button", { name: "Upgrade selected (2)" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Select all packages"));
    expect(screen.getByRole("button", { name: "Upgrade selected (0)" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Select htop"));
    const upgrade = screen.getByRole("button", { name: "Upgrade selected (1)" });
    expect(upgrade.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(upgrade);

    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(screen.queryByLabelText("Approval password")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    expect(await screen.findByText(/Completed\./, {}, { timeout: 6000 })).toBeTruthy();

    const stagedCall = calls.find((call) => call.url.endsWith("/operations/apt.upgrade/jobs"));
    expect(stagedCall?.init?.headers).toMatchObject({ "X-BoxPilot-CSRF": "csrf-token" });
    expect(stagedCall?.init?.body).toBe(JSON.stringify({ parameters: { packages: ["htop"] } }));
    expect(calls.find((call) => call.url.endsWith("/jobs/job-1/approve"))?.init?.body).toBe("{}");
  }, 10000);

  it("installs any package by name from its own tab, and asks for the password when the policy requires it", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/inspect")) return json({ operation: "apt.upgradable.inspect", result: { count: 0, securityCount: 0, rebootRequired: false, upgradable: [] } });
      if (url.endsWith("/operations/apt.remove/jobs")) return json({ job: { id: "job-2", type: "op:apt.remove", title: "Remove packages", state: "awaiting_approval", risk: "medium", error: null, result: null, steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: true, elevated: false, mode: "always-password", reason: "always-password mode" } }, 201);
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Everything is up to date")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Packages/ }).textContent).not.toContain("security");
    fireEvent.click(screen.getByRole("tab", { name: "Install" }));
    expect(window.location.search).toBe("?tab=install");
    fireEvent.change(screen.getByLabelText("Package names"), { target: { value: "htop" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const input = await screen.findByLabelText("Approval password");
    const button = screen.getByRole("button", { name: "Approve and run" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "correct horse battery" } });
    expect(button.disabled).toBe(false);
  });

  it("shows the automatic-updates toggle and stages curated tool installs", async () => {
    let stagedUnattended: string | undefined;
    let stagedInstall: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ operation: "apt.upgradable.inspect", result: { count: 0, securityCount: 0, rebootRequired: false, upgradable: [] } });
      if (url.endsWith("/operations/apt.unattended.inspect/inspect")) return json({ operation: "apt.unattended.inspect", result: { installed: false, enabled: false } });
      if (url.endsWith("/operations/packages.curated.inspect/inspect")) return json({ operation: "packages.curated.inspect", result: { packages: [
        { name: "htop", installed: true, version: "3.3.0-4" },
        { name: "restic", installed: false, version: null },
      ] } });
      if (url.endsWith("/operations/apt.unattended.set/jobs")) { stagedUnattended = init?.body as string; return staged("job-u", "apt.unattended.set"); }
      if (url.endsWith("/operations/apt.install/jobs")) { stagedInstall = init?.body as string; return staged("job-i", "apt.install"); }
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);

    expect(await screen.findByText("Security upgrades wait for you")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on automatic updates" }));
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(JSON.parse(stagedUnattended ?? "{}")).toEqual({ parameters: { enabled: true } });
    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));

    fireEvent.click(screen.getByRole("tab", { name: /Common tools/ }));
    expect(screen.getByText("backup engine")).toBeTruthy();
    expect(screen.getByText("installed 3.3.0-4")).toBeTruthy();
    // Each tool's button names its package, so a screen reader's list of buttons is not twenty "Install"s.
    expect(screen.getByRole("button", { name: "Remove htop" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install restic" }));
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(JSON.parse(stagedInstall ?? "{}")).toEqual({ parameters: { packages: ["restic"] } });
    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
    fireEvent.click(screen.getByRole("tab", { name: "Install" }));
    expect(screen.getByRole("button", { name: "Remove unused packages" }).getAttribute("data-risk")).toBe("medium");
  });

  it("gives a viewer what waits and no buttons that would run anything", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: twoUpdates });
      if (url.endsWith("/operations/apt.unattended.inspect/inspect")) return json({ result: { installed: true, enabled: true } });
      return json({ error: "no" }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" role="viewer" />);
    expect(await screen.findByText("htop")).toBeTruthy();
    expect(document.querySelectorAll("button[data-risk]").length).toBe(0);
    expect(screen.queryByLabelText("Select htop")).toBeNull();
  });

  // A job ending anywhere reads the page again. Read loudly, Check everything spun and "Refresh lists"
  // and "Install all updates" went grey and back each time, and a shown error blinked away.
  it("reads quietly when a job ends: nothing spins, no button goes grey, and the bar's Refresh is Check everything", async () => {
    let hold: Array<() => void> | null = null;
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) {
        reads += 1;
        if (hold) await new Promise<void>((resolve) => { hold!.push(resolve); });
        return json({ result: twoUpdates });
      }
      if (url.endsWith("/operations/apt.unattended.inspect/inspect")) return json({ result: { installed: true, enabled: false } });
      return json({ error: "no" }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    await screen.findByText("htop");
    const again = screen.getByRole("button", { name: "Check everything" });
    const lists = screen.getByRole("button", { name: "Refresh lists" });
    const all = screen.getByRole("button", { name: "Install all updates" });
    await waitFor(() => expect(lists.hasAttribute("disabled")).toBe(false));
    hold = [];
    act(() => { window.dispatchEvent(new CustomEvent("boxpilot:refresh", { cancelable: true, detail: "job" })); });
    await waitFor(() => expect(hold).toHaveLength(1));
    expect(again.getAttribute("aria-busy")).toBeNull();
    expect(lists.hasAttribute("disabled")).toBe(false);
    expect(all.hasAttribute("disabled")).toBe(false);
    // More jobs ending while that read is out do not stack reads; one more follows it.
    act(() => { window.dispatchEvent(new CustomEvent("boxpilot:refresh", { cancelable: true, detail: "job" })); });
    act(() => { window.dispatchEvent(new CustomEvent("boxpilot:refresh", { cancelable: true, detail: "job" })); });
    expect(reads).toBe(2);
    await act(async () => { hold!.shift()!(); });
    await waitFor(() => expect(reads).toBe(3));
    await act(async () => { hold!.shift()!(); });
    // The bar's Refresh is the page's own Check everything: it says it is reading.
    await waitFor(() => expect(hold).toHaveLength(0));
    act(() => { window.dispatchEvent(new Event("boxpilot:refresh", { cancelable: true })); });
    await waitFor(() => expect(again.getAttribute("aria-busy")).toBe("true"));
    expect(lists.hasAttribute("disabled")).toBe(true);
    await act(async () => { hold!.shift()!(); });
    await waitFor(() => expect(again.getAttribute("aria-busy")).toBeNull());
  });

  it("leaves a shown error where it is while a job's quiet read is out", async () => {
    let hold: Array<() => void> | null = null;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (hold) await new Promise<void>((resolve) => { hold!.push(resolve); });
      return json({ error: "The helper is not answering" }, 503);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("The helper is not answering")).toBeTruthy();
    hold = [];
    act(() => { window.dispatchEvent(new CustomEvent("boxpilot:refresh", { cancelable: true, detail: "job" })); });
    await waitFor(() => expect(hold!.length).toBeGreaterThan(0));
    expect(screen.getByText("The helper is not answering")).toBeTruthy();
    await act(async () => { for (const land of hold!.splice(0)) land(); });
  });

  it("sets up the reboot night for the owner, and then says when it restarts by itself (M59)", async () => {
    let created: string | undefined;
    let schedules: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: twoUpdates });
      if (url === "/api/v1/schedules" && init?.method === "POST") {
        created = init.body as string;
        schedules = [{ id: "s1", operationId: "system.reboot.when-needed", cadence: "daily at 04:00", enabled: true }];
        return json({ schedule: schedules[0] }, 201);
      }
      if (url === "/api/v1/schedules") return json({ schedules });
      return json({ error: "no" }, 500);
    }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart at 04:00 when needed" }));
    expect(await screen.findByText(/Restarts by itself daily at 04:00 when an update needs it/)).toBeTruthy();
    expect(JSON.parse(created ?? "{}")).toEqual({ operationId: "system.reboot.when-needed", parameters: {}, frequency: "daily", minute: 0, hour: 4, weekday: null });
    expect(screen.queryByRole("button", { name: "Restart at 04:00 when needed" })).toBeNull();
  });

  it("says why the reboot night could not be set up, and offers it to no one but the owner", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: twoUpdates });
      if (url === "/api/v1/schedules" && init?.method === "POST") return json({ error: "Schedules are skipped while approvals always ask for the password" }, 400);
      if (url === "/api/v1/schedules") return json({ schedules: [] });
      return json({ error: "no" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart at 04:00 when needed" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Schedules are skipped while approvals always ask for the password");
    cleanup();

    fetchMock.mockClear();
    render(<UpdatesPage csrfToken="csrf-token" role="operator" />);
    expect(await screen.findByText("htop")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restart at 04:00 when needed" })).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => input.toString() === "/api/v1/schedules")).toBe(false);
  });

  it("says when updates could not be read, and offers to try again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "The helper is not answering" }, 503)));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("The helper is not answering")).toBeTruthy();
    const verdict = document.querySelector(".ui-page-header__verdict");
    expect(verdict?.textContent).toContain("Not read");
    expect(verdict?.getAttribute("data-status")).toBe("unknown");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
