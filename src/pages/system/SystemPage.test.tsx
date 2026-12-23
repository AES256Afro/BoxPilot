import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { DatabaseCopies, type DatabaseCopiesReport } from "./DatabaseCopies";
import SystemPage from "./SystemPage";
import { SystemPower, thresholdWords, watchdogWords, type SystemPowerProps } from "./SystemPower";
import type { PowerHardware, PowerOffCheck, PowerOverview } from "./systemTypes";
import { updateLogFacts } from "./SystemUpdates";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const stagedJob = (id: string, tier = "medium") => json({ job: { id: `job-${id}`, type: `op:${id}`, title: id, state: "awaiting_approval", risk: tier, error: null, result: null, steps: [], approvals: [] }, approval: { tier, passwordRequired: tier === "high", elevated: false, mode: "tiered", reason: `${tier} risk` } }, 201);

const settings = {
  hostname: { static: "shiny-box", live: "shiny-box" },
  timezone: "Etc/UTC",
  timezones: ["Etc/UTC", "Europe/Berlin", "America/New_York"],
  locale: "en_US.UTF-8", locales: ["C.UTF-8", "en_US.UTF-8"],
  swappiness: 60,
  swap: [{ device: "/swap.img", type: "file", sizeKiB: 4194300, usedKiB: 0, priority: -2 }],
  memory: { memTotalKiB: 32768000, memAvailableKiB: 16384000, swapTotalKiB: 4194300, swapFreeKiB: 4194300 },
  fstrim: { active: "active", enabled: "enabled", nextRun: "Mon 2026-08-24 00:00:00 UTC" },
};
const release = { current: { version: "0.61.0" }, latest: { tag: "v0.62.0", version: "0.62.0", name: "BoxPilot v0.62.0", url: "https://github.com/AES256Afro/BoxPilot/releases/tag/v0.62.0", publishedAt: "2026-08-21T16:00:00Z", prerelease: false, notes: null }, updateAvailable: true, checkedAt: "2026-08-21T16:05:00Z", error: null };
const housekeeping = {
  generatedAt: "2026-09-29T10:00:00Z", totalBytes: 3 * 1024 ** 3, totalHumanBytes: "3.0 GiB",
  categories: [
    { id: "docker-unused", title: "Orphaned image layers", summary: "Layers nothing references.", items: 6, bytes: 1024 ** 3, humanBytes: "1.0 GiB", detail: ["6 orphaned layers"], keeping: [], safe: true },
    { id: "restore-leftovers", title: "Unfinished restores", summary: "May be the only original.", items: 1, bytes: 2 * 1024 ** 3, humanBytes: "2.0 GiB", detail: [], keeping: ["jellyfin.replaced"], safe: false, unavailable: "Recovery evidence." },
  ],
};

const guidance = {
  id: "power-on-after-outage", title: "Make the server start by itself when the power comes back",
  summary: "Most boards stay off after a power cut until someone presses the button.",
  why: ["\"Last State\" is not enough: after a clean shutdown, the last state is off, so the server stays off.", "With the UPS, BoxPilot shuts the server down when the battery runs low and the UPS then switches its outlets off."],
  board: { vendor: "ASUSTeK COMPUTER INC.", maker: "asus" },
  steps: [
    { maker: "ASUS", id: "asus", key: "Del or F2", path: ["Advanced", "APM Configuration", "Restore AC Power Loss"], value: "Power On", text: "", thisBoard: true },
    { maker: "Gigabyte", id: "gigabyte", key: "Del", path: ["Settings", "Platform Power", "AC BACK"], value: "Always On", text: "", thisBoard: false },
  ],
  other: "Another maker: look for \"AC power loss\".", alsoHelps: "Wake-on-LAN lets another device start the server after a clean shutdown.",
};
const overview: PowerOverview = {
  ups: { installed: true, configured: true, available: true, state: "online", reason: "ok", batteryChargePercent: 100, estimatedRuntimeSeconds: 1260, loadPercent: 18, lowBatteryPercent: 20, lowRuntimeSeconds: 300 },
  events: [
    { at: "2026-09-29T18:44:40Z", event: "on-mains", charge: 96, runtime: 1180 },
    { at: "2026-09-29T18:41:02Z", event: "on-battery", charge: 100, runtime: 1260 },
  ],
  eventsAvailable: "yes",
  policy: { shutdownAtLowBattery: true, lowBatteryPercent: 20, lowRuntimeSeconds: 300, preparationSeconds: 60, configuredAt: "2026-09-29T10:00:00Z" },
  guidance,
};
const hardware: PowerHardware = {
  watchdog: { state: "loadable", usable: true, virtualization: "none", devices: [], driver: { name: "sp5100_tco", available: "module", loaded: false, blacklisted: true }, runtimeSeconds: 0, rebootSeconds: 600, managedByBoxPilot: false },
  wakeOnLan: { ethtool: true, ports: [{ name: "enp5s0", mac: "02:00:00:00:00:01", driver: "r8169", up: true, supports: "pumbg", current: "d", supportsMagic: true, magicOn: false, linkFile: "/usr/lib/systemd/network/99-default.link", keptByBoxPilot: false }] },
  boardVendor: "ASUSTeK COMPUTER INC.",
};

/** The page's reads, and any job it stages, recorded. */
function serve(overrides: Record<string, (init?: RequestInit) => Response> = {}) {
  const staged: Record<string, unknown> = {};
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    for (const [suffix, answer] of Object.entries(overrides)) if (url.endsWith(suffix)) return answer(init);
    const job = url.match(/\/operations\/([^/]+)\/jobs$/);
    if (job) { staged[job[1]] = JSON.parse(String(init?.body)); return stagedJob(job[1], ["system.update", "system.update.signer.set"].includes(job[1]) ? "high" : "medium"); }
    if (url.endsWith("/operations/system.settings.inspect/inspect")) return json({ operation: "system.settings.inspect", result: settings });
    if (url.endsWith("/operations/housekeeping.inspect/inspect")) return json({ operation: "housekeeping.inspect", result: housekeeping });
    if (url.endsWith("/api/v1/system/update")) return json({ ...release, updateAvailable: false, latest: { ...release.latest, tag: "v0.61.0", version: "0.61.0" } });
    if (url.endsWith("/api/v1/power/ups/detect")) return json({ devices: [], nutInstalled: false });
    if (url.endsWith("/api/v1/power/overview")) return json(overview);
    if (url.endsWith("/operations/power.hardware.inspect/inspect")) return json({ operation: "power.hardware.inspect", result: hardware });
    return json({ error: `unexpected ${url}` }, 500);
  }));
  return staged;
}

describe("System page", () => {
  it("puts the verdict and the host's facts first, and each figure opens its tab", async () => {
    serve();
    render(<SystemPage csrfToken="csrf-token" />);
    await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("Up to date"));
    expect(document.querySelector(".ui-page-header__verdict")?.getAttribute("data-status")).toBe("good");
    expect(screen.getByRole("heading", { level: 1, name: "System" })).toBeTruthy();
    expect(document.querySelector(".ui-page-header__meta")?.textContent).toBe("shiny-box · Etc/UTC · 15.6 GiB free of 31.3 GiB · BoxPilot 0.61.0");
    expect((await screen.findAllByText("3.0 GiB")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /^Name/ }));
    expect(window.location.search).toBe("?tab=time");
    expect(screen.getByRole("tab", { name: "Time & name" }).getAttribute("aria-selected")).toBe("true");
  });

  // The bar's Refresh read the settings alone: the release, the cleanup figures, the UPS and the power settings stayed as they were.
  it("reads everything Check again reads when the bar's Refresh is pressed, and only the settings when a job ends", async () => {
    serve();
    const reads = (suffix: string) => vi.mocked(fetch).mock.calls.filter(([url]) => url.toString().endsWith(suffix)).length;
    const everything = ["/operations/system.settings.inspect/inspect", "/api/v1/system/update", "/operations/housekeeping.inspect/inspect", "/api/v1/power/ups/detect", "/api/v1/power/overview"];
    render(<SystemPage csrfToken="csrf-token" />);
    await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("Up to date"));
    await waitFor(() => { for (const suffix of everything) expect(reads(suffix), suffix).toBeGreaterThan(0); });
    const count = () => everything.map(reads);
    const first = count();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(count()).toEqual(first.map((value) => value + 1)));
    act(() => { window.dispatchEvent(new Event("boxpilot:refresh", { cancelable: true })); });
    await waitFor(() => expect(count()).toEqual(first.map((value) => value + 2)));
    // A job ending somewhere: the settings again, quietly, and nothing else.
    await waitFor(() => expect(screen.getByRole("button", { name: "Check again" }).getAttribute("aria-busy")).toBeNull());
    act(() => { window.dispatchEvent(new CustomEvent("boxpilot:refresh", { cancelable: true, detail: "job" })); });
    await waitFor(() => expect(reads(everything[0])).toBe(first[0] + 3));
    expect(screen.getByRole("button", { name: "Check again" }).getAttribute("aria-busy")).toBeNull();
    expect(count().slice(1)).toEqual(first.slice(1).map((value) => value + 2));
  });

  it("says the look is in Settings, and opens Appearance from here", async () => {
    serve();
    const onOpenAppearance = vi.fn();
    render(<SystemPage csrfToken="csrf-token" onOpenAppearance={onOpenAppearance} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Appearance" }));
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
  });

  it("stages a time zone change through the dialog, and keeps what was typed when the page reads again", async () => {
    const staged = serve();
    window.history.replaceState(null, "", "/?tab=time");
    render(<SystemPage csrfToken="csrf-token" />);
    // Until the settings arrive the zone is typed; then it is chosen from the server's list.
    await waitFor(() => expect((screen.getByLabelText("Set the time zone") as HTMLSelectElement).value).toBe("Etc/UTC"));
    const zone = screen.getByLabelText("Set the time zone");
    expect(zone.tagName).toBe("SELECT");
    const change = screen.getByRole("button", { name: "Change time zone" });
    expect((change as HTMLButtonElement).disabled).toBe(true);
    expect(change.getAttribute("data-risk")).toBe("medium");
    fireEvent.change(zone, { target: { value: "Europe/Berlin" } });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText("Set the time zone") as HTMLSelectElement).value).toBe("Europe/Berlin");
    fireEvent.click(screen.getByRole("button", { name: "Change time zone" }));
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(staged["system.timezone.set"]).toEqual({ parameters: { timezone: "Europe/Berlin" } });
  });

  it("keeps a typed value through a read that changes nothing, and shows a new value in force once it changes", async () => {
    let current = { ...settings };
    serve({ "/operations/system.settings.inspect/inspect": () => json({ operation: "system.settings.inspect", result: current }) });
    window.history.replaceState(null, "", "/?tab=hardware");
    render(<SystemPage csrfToken="csrf-token" />);
    const field = () => screen.getByLabelText("Swappiness") as HTMLInputElement;
    await waitFor(() => expect(field().value).toBe("60"));
    fireEvent.change(field(), { target: { value: "15" } });
    const readAgain = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect((screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement).disabled).toBe(false));
    };
    await readAgain();
    expect(field().value).toBe("15");
    // Set to 10 elsewhere (another tab, the command line): the form starts over from what is in force,
    // rather than keeping an old draft whose Apply would undo that change.
    current = { ...settings, swappiness: 10 };
    await readAgain();
    await waitFor(() => expect(field().value).toBe("10"));
  });

  it("keeps a half-typed hostname through a time zone change, and shows a rename done elsewhere", async () => {
    let current = { ...settings };
    serve({ "/operations/system.settings.inspect/inspect": () => json({ operation: "system.settings.inspect", result: current }) });
    window.history.replaceState(null, "", "/?tab=time");
    render(<SystemPage csrfToken="csrf-token" />);
    const name = () => screen.getByLabelText("Rename this server") as HTMLInputElement;
    await waitFor(() => expect(name().value).toBe("shiny-box"));
    fireEvent.change(name(), { target: { value: "new-na" } });
    const readAgain = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect((screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement).disabled).toBe(false));
    };
    current = { ...settings, timezone: "Europe/Berlin" };
    await readAgain();
    await waitFor(() => expect((screen.getByLabelText("Set the time zone") as HTMLSelectElement).value).toBe("Europe/Berlin"));
    expect(name().value).toBe("new-na");
    current = { ...current, hostname: { static: "renamed-box", live: "renamed-box" } };
    await readAgain();
    await waitFor(() => expect(name().value).toBe("renamed-box"));
  });

  // The update restarts BoxPilot, and approving it while a job runs is refused (server/jobs.mjs):
  // the button says so first, naming the jobs (runningJobs.test.ts: and offers itself again).
  it("holds the update button while jobs run, and says which", async () => {
    const jobs = [
      { id: "j1", type: "op:app.backup", title: "Back up Jellyfin", state: "applying", risk: "low", error: null, result: null, steps: [], approvals: [] },
      { id: "j2", type: "op:system.update", title: "Update BoxPilot to v0.62.0", state: "awaiting_approval", risk: "high", error: null, result: null, steps: [], approvals: [] },
      { id: "j3", type: "op:apt.upgrade", title: "Install updates", state: "completed", risk: "medium", error: null, result: null, steps: [], approvals: [] },
    ];
    serve({
      "/api/v1/system/update": () => json(release),
      "/api/v1/jobs?limit=30": () => json({ jobs }),
      "/operations/system.update.status/inspect": () => json({ operation: "system.update.status", result: { units: [], log: [], outcome: "live" } }),
    });
    render(<SystemPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Update available")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /BoxPilot update/ }));
    const go = await screen.findByRole("button", { name: /Update to v0.62.0/ });
    await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(true));
    const why = "Wait for a running job to finish first: Back up Jellyfin. The update restarts BoxPilot and would interrupt it.";
    expect(document.querySelector(".system-asks")?.textContent).toBe(why);
    // The button carries the same reason, read out with it (ui/Button.tsx).
    expect(go.getAttribute("title")).toBe(why);
    expect(screen.queryByText(/Updating asks for your password/)).toBeNull();
  });

  it("offers the newer GitHub release and stages the high-risk update with only the tag, the tag typed out", async () => {
    const staged = serve({
      "/api/v1/system/update": () => json(release),
      "/operations/system.update.status/inspect": () => json({ operation: "system.update.status", result: { units: [], log: ["[boxpilot-upgrade] BoxPilot 0.61.0 (v0.61.0) is live; 0 unit file(s) updated"], outcome: "live" } }),
    });
    render(<SystemPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Update available")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /BoxPilot update/ }));
    expect(screen.getByText(/Updating asks for your password, then the tag/)).toBeTruthy();
    const go = screen.getByRole("button", { name: /Update to v0.62.0/ });
    expect(go.getAttribute("data-risk")).toBe("high");
    fireEvent.click(go);
    expect(await screen.findByText("High risk")).toBeTruthy();
    expect(screen.getByLabelText("Typed confirmation")).toBeTruthy();
    expect(staged["system.update"]).toEqual({ parameters: { tag: "v0.62.0" } });
    expect(screen.getByText("Last update log, live")).toBeTruthy();
  });

  it("shows whether releases must be signed and stages the release key as high risk, typed out", async () => {
    const fingerprint = "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
    let signer: { type: string; fingerprint: string } | null = null;
    const staged = serve({
      "/api/v1/system/update": () => json(release),
      "/operations/system.update.status/inspect": () => json({ operation: "system.update.status", result: { units: [], log: [], outcome: null, signer } }),
    });
    render(<SystemPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("tab", { name: /BoxPilot update/ }));
    expect(await screen.findByText("not required")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release key…" }));
    const require = screen.getByRole("button", { name: "Require this key" }) as HTMLButtonElement;
    expect(require.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("SSH public key"), { target: { value: "  ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl owner@laptop\n" } });
    expect(require.getAttribute("data-risk")).toBe("high");
    fireEvent.click(require);
    expect(await screen.findByText("High risk")).toBeTruthy();
    expect(screen.getByLabelText("Typed confirmation")).toBeTruthy();
    expect(staged["system.update.signer.set"]).toEqual({ parameters: { publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl owner@laptop" } });
    cleanup();
    signer = { type: "ssh-ed25519", fingerprint };
    render(<SystemPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("tab", { name: /BoxPilot update/ }));
    expect(await screen.findByText(`required, key ${fingerprint}`)).toBeTruthy();
  });

  // "Updating to X" was never cleared when the update stopped or ran past ten minutes: the verdict
  // said it was updating for good, and the Update button stayed hidden.
  describe("an update that does not go live", () => {
    afterEach(() => { vi.useRealTimers(); });
    /** Approves the update and waits until the page follows it; `outcome` is what its log says. */
    async function runUpdate(outcome: () => string) {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      serve({
        "/api/v1/system/update": () => json(release),
        "/api/v1/health": () => json({ status: "ok", version: "0.61.0" }),
        "/operations/system.update.status/inspect": () => json({ operation: "system.update.status", result: { units: [], outcome: outcome(), log: outcome() === "failed" ? ["[boxpilot-upgrade] ERROR: the build failed. Nothing was changed."] : ["[boxpilot-upgrade] building"] } }),
        "/jobs/job-system.update/approve": () => json({ job: { id: "job-system.update", state: "applying" }, elevatedUntil: null }, 202),
        "/jobs/job-system.update/output": () => json({ jobId: "job-system.update", state: "completed", output: "", live: false }),
        "/jobs/job-system.update": () => json({ job: { id: "job-system.update", type: "op:system.update", title: "Update", state: "completed", risk: "high", error: null, result: {}, steps: [], approvals: [] } }),
      });
      render(<SystemPage csrfToken="csrf-token" />);
      fireEvent.click(await screen.findByRole("tab", { name: /BoxPilot update/ }));
      fireEvent.click(await screen.findByRole("button", { name: /Update to v0.62.0/ }));
      fireEvent.change(await screen.findByLabelText("Typed confirmation"), { target: { value: "v0.62.0" } });
      fireEvent.change(screen.getByLabelText("Approval password"), { target: { value: "correct horse battery" } });
      fireEvent.click(screen.getByRole("button", { name: "Approve and run" }));
      fireEvent.click(await screen.findByRole("button", { name: "Close" }));
      await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("Updating to 0.62.0"));
      expect(screen.queryByRole("button", { name: /Update to v0.62.0/ })).toBeNull();
    }

    it("stops saying it is updating once the update's log says it stopped, and offers it again", async () => {
      let outcome = "running";
      await runUpdate(() => outcome);
      outcome = "failed";
      await act(async () => { vi.advanceTimersByTime(6500); });
      await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("Last update failed"));
      expect(screen.getByText("The last update stopped")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Update to v0.62.0/ })).toBeTruthy();
    });

    it("stops saying it is updating after ten minutes without the new version, says so, and offers it again", async () => {
      await runUpdate(() => "running");
      await act(async () => { vi.advanceTimersByTime(10 * 60 * 1000 + 6000); });
      await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).not.toBe("Updating to 0.62.0"));
      expect(screen.getByText("The update is taking longer than ten minutes")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Update to v0.62.0/ })).toBeTruthy();
    });
  });

  it("says the last update stopped, and why, in the verdict and on its tab", async () => {
    serve({
      "/operations/system.update.status/inspect": () => json({ operation: "system.update.status", result: { units: [], outcome: "failed", log: [
        "[boxpilot-upgrade] ERROR: could not copy the database to /var/lib/boxpilot: database or disk is full. Nothing was changed: BoxPilot 0.61.0 is still running from /opt/boxpilot.",
      ] } }),
    });
    render(<SystemPage csrfToken="csrf-token" />);
    await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("Last update failed"));
    expect(document.querySelector(".ui-page-header__verdict")?.getAttribute("data-status")).toBe("danger");
    fireEvent.click(screen.getByRole("tab", { name: /BoxPilot update/ }));
    const notice = screen.getByText("The last update stopped").closest(".ui-notice");
    expect(notice?.getAttribute("data-status")).toBe("danger");
    expect(notice?.textContent).toMatch(/database or disk is full\. Nothing was changed/);
  });

  it("reclaims only the categories chosen, and never one that needs a review", async () => {
    const staged = serve();
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" />);
    const layers = await screen.findByRole("checkbox", { name: /Orphaned image layers/ });
    expect((screen.getByRole("checkbox", { name: /Unfinished restores/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/Review needed/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Reclaim space/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(layers);
    fireEvent.click(screen.getByRole("button", { name: /Reclaim 1.0 GiB/ }));
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(staged["housekeeping.reclaim"]).toEqual({ parameters: { targets: ["docker-unused"] } });
  });

  // R4B3-5: a machine snapshot that cannot be read stops every app's older backups from being pruned,
  // and nothing could remove it. Housekeeping names it, and the owner removes it by name.
  it("offers the owner the removal of each unreadable machine snapshot, by name", async () => {
    const damaged = "machine-snapshot-20260811T000000Z-abcdef01.tar.gz";
    const unreadable = { id: "unreadable-snapshots", title: "Unreadable machine snapshots", summary: "Machine snapshots BoxPilot cannot open.", items: 1, bytes: 8, humanBytes: "8 B", detail: [damaged], keeping: [], safe: false, unavailable: "The owner removes these one at a time." };
    const report = { ...housekeeping, categories: [...housekeeping.categories, unreadable] };
    const staged = serve({ "/operations/housekeeping.inspect/inspect": () => json({ operation: "housekeeping.inspect", result: report }) });
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" />);
    expect((await screen.findByRole("checkbox", { name: /Unreadable machine snapshots/ }) as HTMLInputElement).disabled).toBe(true);
    const remove = screen.getByRole("button", { name: `Remove ${damaged}` });
    expect(remove.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(remove);
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(staged["housekeeping.unreadable-snapshot.remove"]).toEqual({ parameters: { name: damaged } });
    cleanup();

    // An operator sees the name, and no way to remove it.
    serve({ "/operations/housekeeping.inspect/inspect": () => json({ operation: "housekeeping.inspect", result: report }) });
    render(<SystemPage csrfToken="csrf-token" role="operator" />);
    expect(await screen.findByRole("checkbox", { name: /Unreadable machine snapshots/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: `Remove ${damaged}` })).toBeNull();
  });

  // R5B4-3: Housekeeping read itself again only after a reclaim; a snapshot removed by name stayed
  // listed, with its Remove button, until the page was read again by hand.
  it("reads Housekeeping again once an unreadable snapshot has been removed", async () => {
    const damaged = "machine-snapshot-20260811T000000Z-abcdef01.tar.gz";
    const unreadable = { id: "unreadable-snapshots", title: "Unreadable machine snapshots", summary: "Machine snapshots BoxPilot cannot open.", items: 1, bytes: 8, humanBytes: "8 B", detail: [damaged], keeping: [], safe: false, unavailable: "The owner removes these one at a time." };
    let removed = false;
    const jobId = "job-housekeeping.unreadable-snapshot.remove";
    serve({
      "/operations/housekeeping.inspect/inspect": () => json({ operation: "housekeeping.inspect", result: removed ? housekeeping : { ...housekeeping, categories: [...housekeeping.categories, unreadable] } }),
      [`/jobs/${jobId}/approve`]: () => json({ job: { id: jobId, state: "applying" }, elevatedUntil: null }, 202),
      [`/jobs/${jobId}`]: () => { removed = true; return json({ job: { id: jobId, type: "op:housekeeping.unreadable-snapshot.remove", title: "Remove", state: "completed", risk: "medium", error: null, result: { removed: damaged }, steps: [], approvals: [] } }); },
    });
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: `Remove ${damaged}` }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and run" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: `Remove ${damaged}` })).toBeNull());
  });

  it("switches the weekly trim through its own tiered switch", async () => {
    const staged = serve({ "/operations/system.settings.inspect/inspect": () => json({ operation: "system.settings.inspect", result: { ...settings, fstrim: { active: "inactive", enabled: "disabled", nextRun: null } } }) });
    window.history.replaceState(null, "", "/?tab=hardware");
    render(<SystemPage csrfToken="csrf-token" />);
    const trim = await screen.findByRole("switch", { name: "Weekly trim" });
    expect(trim.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Weekly trim is off\. It keeps SSDs/)).toBeTruthy();
    fireEvent.click(trim);
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(staged["service.action"]).toEqual({ parameters: { unit: "fstrim.timer", action: "enable" } });
  });

  it("gives a viewer the settings and no changes, and leaves housekeeping to an operator", async () => {
    serve();
    window.history.replaceState(null, "", "/?tab=time");
    render(<SystemPage csrfToken="csrf-token" role="viewer" />);
    expect(await screen.findByText("Etc/UTC", { selector: "dd" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Change/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Housekeeping/ }));
    expect(screen.getByText("Housekeeping is for an operator")).toBeTruthy();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("housekeeping"))).toEqual([]);
  });

  it("says a release check that answered in another shape was not checked, rather than failing the page", async () => {
    serve({ "/api/v1/system/update": () => json({ status: "ok", mode: "host-aware" }) });
    render(<SystemPage csrfToken="csrf-token" />);
    await waitFor(() => expect(document.querySelector(".ui-page-header__verdict")?.textContent).toBe("Not checked"));
    fireEvent.click(screen.getByRole("tab", { name: /BoxPilot update/ }));
    expect(screen.getByText("The release check did not answer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Update to/ })).toBeNull();
  });

  it("says when the settings could not be read, and offers to try again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "The helper is not answering" }, 503)));
    render(<SystemPage csrfToken="csrf-token" />);
    expect(await screen.findByText("System settings could not be read")).toBeTruthy();
    expect(screen.getByText("Not read").closest(".ui-chip")?.getAttribute("data-status")).toBe("unknown");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

// M30.8: the journal, job logs, APT's cache and dangling images, measured when asked, previewed
// with the chosen bounds, and cleaned with exactly the parameters the preview was made for.
describe("logs and caches", () => {
  const MiB = 1024 ** 2;
  const spaceReport = {
    generatedAt: "2026-10-18T09:00:00.000Z",
    categories: [
      { id: "journal", title: "System journal", path: "/var/log/journal", bytes: 1288 * MiB, inodes: 26, available: true, unavailable: null, humanBytes: "1.3 GiB", filesystem: "2049",
        detail: { journaldReportedBytes: 1288 * MiB, folders: 1, activeFiles: 2, activeBytes: 96 * MiB, archivedFiles: 23, archivedBytes: 1192 * MiB } },
      { id: "job-logs", title: "BoxPilot job logs", path: "/run/boxpilot/job-logs", bytes: 22_000, inodes: 6, available: true, unavailable: null, humanBytes: "21.5 KiB", filesystem: "25",
        detail: { retentionDays: 14, active: { count: 2, bytes: 9000 }, "past-retention": { count: 1, bytes: 2000 }, completed: { count: 1, bytes: 4000 }, failed: { count: 1, bytes: 5000 }, unlisted: { count: 1, bytes: 2000 } } },
      { id: "apt-cache", title: "APT download cache", path: "/var/cache/apt", bytes: 312 * MiB, inodes: 91, available: true, unavailable: null, humanBytes: "312.0 MiB", filesystem: "2049",
        detail: { cleanableFiles: 84, cleanableBytes: 300 * MiB, packages: 82 } },
      { id: "docker", title: "Docker", available: false, unavailable: "Docker did not answer", bytes: null, inodes: null, humanBytes: null, detail: null },
      { id: "backups", title: "Local backups", path: "/var/lib/boxpilot-managed/backups/catalog", bytes: 5020, inodes: 12, available: true, unavailable: null, humanBytes: "4.9 KiB", filesystem: "2049",
        detail: { roots: [
          { id: "application", title: "Application backups", path: "/var/lib/boxpilot-managed/backups/catalog", bytes: 5020, inodes: 12, files: 10, retention: "Each backup keeps the newest copies of its own kind.", beyondNewest: { count: 2, bytes: 2001, keepsPerKind: 3 } },
          { id: "machine-snapshots", title: "Machine snapshots", path: "/var/lib/boxpilot-managed/machine-snapshots", bytes: null, inodes: null, files: null, retention: "Each new snapshot keeps the newest 3.", unavailable: "Not created yet" },
        ] } },
    ],
    filesystems: [
      { key: "2049", path: "/var/log/journal", freeBytes: 3 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, freeInodes: 6_000_000, totalInodes: 6_553_600, categories: ["journal", "apt-cache", "backups"] },
      { key: "25", path: "/run/boxpilot/job-logs", freeBytes: 1600 * MiB, totalBytes: 1600 * MiB, freeInodes: 400_000, totalInodes: 400_100, categories: ["job-logs"] },
    ],
  };
  const plan = (parameters: { categories: string[]; journalMaxBytes?: number; journalMaxAgeDays?: number; jobLogRetentionDays?: number }) => ({
    generatedAt: "2026-10-18T09:01:00.000Z",
    bounds: { journalMaxBytes: parameters.journalMaxBytes ?? null, journalMaxAgeDays: parameters.journalMaxAgeDays ?? null, jobLogRetentionDays: parameters.jobLogRetentionDays ?? 14 },
    categories: [
      { id: "journal", title: "System journal", available: true, unavailable: null, bound: "Archived journal files, oldest first, until no archived file starts more than 30 days ago (journalctl --vacuum-time=30d).", bytes: 256 * MiB, inodes: 2,
        items: [{ what: "/var/log/journal/0123456789abcdef0123456789abcdef/system@aaaa-0001.journal", bytes: 128 * MiB, at: "2026-09-01T00:00:00.000Z" }, { what: "/var/log/journal/0123456789abcdef0123456789abcdef/system@aaaa-0002.journal", bytes: 128 * MiB, at: "2026-09-10T00:00:00.000Z" }],
        more: 0, keeping: ["2 active journal files (96.0 MiB), which journald is writing and never deletes"], humanBytes: "256.0 MiB" },
      { id: "job-logs", title: "BoxPilot job logs", available: true, unavailable: null, bound: "Logs of completed jobs last written more than 14 days ago.", bytes: 2000, inodes: 1,
        items: [{ what: "job-0001.log", bytes: 2000, at: "2026-09-20T00:00:00.000Z", detail: "Activity keeps its output" }], more: 0, keeping: ["1 log of failed or canceled jobs, the record of what went wrong (4.9 KiB)"], humanBytes: "2.0 KiB" },
      ...(parameters.categories.includes("apt-cache") ? [{ id: "apt-cache", title: "APT download cache", available: true, unavailable: null, bound: "Downloaded package files and APT's rebuildable package cache (apt-get clean).", bytes: 300 * MiB, inodes: 84, items: [], more: 84, keeping: ["The package lists, so the next install only downloads its own packages"], humanBytes: "300.0 MiB" }] : []),
    ].filter((category) => parameters.categories.includes(category.id)),
    totalBytes: 556 * MiB + 2000, totalHumanBytes: "556.0 MiB", totalInodes: 87,
  });

  function serveSpace() {
    const previews: unknown[] = [];
    const staged = serve({
      "/operations/space.inspect/inspect": () => json({ operation: "space.inspect", result: spaceReport }),
      "/operations/space.cleanup.preview/run": (init) => {
        const { parameters } = JSON.parse(String(init?.body));
        previews.push(parameters);
        return json({ operation: "space.cleanup.preview", result: plan(parameters) });
      },
    });
    return { staged, previews };
  }
  const asked = () => (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([url]) => String(url));

  it("measures only when asked, and shows a category it could not read as unavailable, never zero", async () => {
    serveSpace();
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Not measured")).toBeTruthy();
    expect(asked().filter((url) => url.includes("space."))).toEqual([]);
    fireEvent.click(screen.getAllByRole("button", { name: "Measure" })[0]);
    const table = await screen.findByRole("table", { name: "Where the disk space went" });
    const row = (name: string) => within(table).getByText(name).closest("tr")!;
    expect(within(row("System journal")).getByText("1.3 GiB")).toBeTruthy();
    expect(within(row("System journal")).getByText(/23 archived files/)).toBeTruthy();
    expect(within(row("APT download cache")).getByText("91")).toBeTruthy();
    expect(within(row("Docker")).getByText("Unavailable")).toBeTruthy();
    expect(within(row("Docker")).getByText("Docker did not answer")).toBeTruthy();
    expect(within(row("Docker")).queryByText(/^0/)).toBeNull();
    expect(screen.getByText("3.0 GiB free of 100.0 GiB")).toBeTruthy();
    expect(asked().filter((url) => url.includes("space.inspect"))).toHaveLength(1);
  });

  it("previews the chosen bounds, then stages the cleanup with exactly the parameters previewed", async () => {
    const { staged, previews } = serveSpace();
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Measure" }))[0]);
    await screen.findByRole("table", { name: "Where the disk space went" });
    const free = () => screen.getByRole("button", { name: /^Free/ }) as HTMLButtonElement;
    expect(free().disabled).toBe(true);
    expect(free().getAttribute("data-risk")).toBe("medium");

    // The defaults: journal 30 days, job logs 14 days, the APT cache.
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(previews).toEqual([{ categories: ["journal", "job-logs", "apt-cache"], journalMaxAgeDays: 30, jobLogRetentionDays: 14 }]));
    expect(await screen.findByRole("list", { name: "What the cleanup removes" })).toBeTruthy();
    expect(screen.getByText(/journalctl --vacuum-time=30d/)).toBeTruthy();

    // A change makes the preview stale: nothing can be freed until it is made again.
    fireEvent.click(screen.getByRole("checkbox", { name: "APT download cache" }));
    fireEvent.click(screen.getByRole("radio", { name: "Size" }));
    fireEvent.change(screen.getByLabelText(/Journal: keep at most/), { target: { value: "2048" } });
    fireEvent.change(screen.getByLabelText(/Job logs: keep the last/), { target: { value: "30" } });
    expect(free().disabled).toBe(true);
    expect(screen.getByText("The choices changed. Preview again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const exact = { categories: ["journal", "job-logs"], journalMaxBytes: 2048 * MiB, jobLogRetentionDays: 30 };
    await waitFor(() => expect(previews.at(-1)).toEqual(exact));
    await waitFor(() => expect(free().disabled).toBe(false));
    fireEvent.click(free());
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Medium risk")).toBeTruthy();
    expect(within(dialog).getByText(/Removes what the preview listed/)).toBeTruthy();
    expect(staged["space.cleanup"]).toEqual({ parameters: exact });
  });

  it("refuses a journal bound below the server's floor before asking", async () => {
    const { previews } = serveSpace();
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Measure" }))[0]);
    await screen.findByRole("table", { name: "Where the disk space went" });
    fireEvent.click(screen.getByRole("radio", { name: "Size" }));
    fireEvent.change(screen.getByLabelText(/Journal: keep at most/), { target: { value: "32" } });
    expect(screen.getByText("64 to 1048576 MiB")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(true);
    expect(previews).toEqual([]);
  });

  it("gives an operator the cleanup, and a viewer neither the measurement nor the cleanup", async () => {
    serveSpace();
    window.history.replaceState(null, "", "/?tab=housekeeping");
    render(<SystemPage csrfToken="csrf-token" role="operator" />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Measure" }))[0]);
    await screen.findByRole("table", { name: "Where the disk space went" });
    expect(screen.getByRole("button", { name: "Preview" })).toBeTruthy();
    cleanup();

    serveSpace();
    render(<SystemPage csrfToken="csrf-token" role="viewer" />);
    expect(await screen.findByText("Housekeeping is for an operator")).toBeTruthy();
    expect(screen.queryByText("Logs and caches")).toBeNull();
    expect(screen.queryByRole("button", { name: "Measure" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Free/ })).toBeNull();
    expect(asked().filter((url) => url.includes("space."))).toEqual([]);
  });
});

// M36: the update copies the database first, and says so; a copy it could not make stops it.
describe("what the update log says", () => {
  const line = (text: string) => `2026-09-29T10:15:00+0000 homebox boxpilot-upgrade[4242]: [boxpilot-upgrade] ${text}`;

  it("finds the database copy the last update took", () => {
    expect(updateLogFacts([
      line("copying the database 1.138.0 wrote to /var/lib/boxpilot/boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3"),
      line("database copy: /var/lib/boxpilot/boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3 (2048000 bytes, integrity ok)"),
      line("BoxPilot 1.139.0 (abc) is live; 0 unit file(s) updated; previous tree at /opt/boxpilot.prev.20260929T101500Z"),
    ])).toEqual({ error: null, databaseCopy: "/var/lib/boxpilot/boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3" });
  });

  it("says why an update stopped, in the script's own words", () => {
    expect(updateLogFacts([
      line("copying the database 1.138.0 wrote to /var/lib/boxpilot/boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3"),
      line("ERROR: could not copy the database to /var/lib/boxpilot: database or disk is full. Nothing was changed: BoxPilot 1.138.0 is still running from /opt/boxpilot."),
    ])).toEqual({ error: "could not copy the database to /var/lib/boxpilot: database or disk is full. Nothing was changed: BoxPilot 1.138.0 is still running from /opt/boxpilot.", databaseCopy: null });
    expect(updateLogFacts(["an unrelated journal line with ERROR: in it"])).toEqual({ error: null, databaseCopy: null });
  });
});

describe("the database copies updates took", () => {
  const copies: DatabaseCopiesReport = {
    directory: "/var/lib/boxpilot",
    rule: { keep: 3, keepDays: 30 },
    defaults: { keep: 3, keepDays: 30 },
    limits: { keep: [1, 50], keepDays: [0, 3650] },
    secretScrubVersion: "1.127.0",
    copies: [
      { name: "boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3", version: "1.138.0", takenAt: "2026-09-29T10:15:00.000Z", bytes: 4, humanBytes: "46.0 MiB", heldSecrets: false, goes: false, keptBecause: "newest" },
      { name: "boxpilot-rollback-1.121.0-20260816T101700Z.sqlite3", version: "1.121.0", takenAt: "2026-08-16T10:17:00.000Z", bytes: 2, humanBytes: "38.0 MiB", heldSecrets: true, goes: true, keptBecause: null },
      { name: "boxpilot-rollback-1.121.0-20260816T101500Z.sqlite3", version: "1.121.0", takenAt: "2026-08-16T10:15:00.000Z", bytes: 2, humanBytes: "38.0 MiB", heldSecrets: true, goes: true, keptBecause: null },
    ],
    goes: ["boxpilot-rollback-1.121.0-20260816T101700Z.sqlite3", "boxpilot-rollback-1.121.0-20260816T101500Z.sqlite3"],
    goesHumanBytes: "76.0 MiB",
    totalHumanBytes: "122.0 MiB",
  };

  it("lists each copy with what the rule does with it, and stages exactly the ones that go", async () => {
    let staged: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/operations/housekeeping.database-copies.inspect/inspect")) return json({ operation: "housekeeping.database-copies.inspect", result: copies });
      if (url.endsWith("/operations/housekeeping.database-copies.remove/jobs")) { staged = init?.body as string; return stagedJob("housekeeping.database-copies.remove"); }
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<DatabaseCopies csrfToken="csrf-token" role="owner" />);
    const table = await screen.findByRole("table", { name: "Database copies, newest first" });
    expect(within(table).getAllByText("Goes")).toHaveLength(2);
    expect(within(table).getByText("Kept: newest")).toBeTruthy();
    expect(screen.getByText(/2 copies were taken from a version before 1\.127\.0/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove 2 copies (76.0 MiB)" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Medium risk")).toBeTruthy();
    expect(within(dialog).getByText("boxpilot-rollback-1.121.0-20260816T101700Z.sqlite3")).toBeTruthy();
    expect(JSON.parse(staged ?? "{}")).toEqual({ parameters: { keep: 3, keepDays: 30, names: copies.goes } });
  });

  it("puts a copy back as a high-risk job with its name typed out", async () => {
    let staged: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/operations/housekeeping.database-copies.inspect/inspect")) return json({ operation: "housekeeping.database-copies.inspect", result: copies });
      if (url.endsWith("/operations/housekeeping.database-copies.restore/jobs")) { staged = init?.body as string; return stagedJob("housekeeping.database-copies.restore", "high"); }
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<DatabaseCopies csrfToken="csrf-token" role="owner" />);
    const putBack = await screen.findByRole("button", { name: /^Put back the copy from 1\.138\.0/ });
    expect(putBack.getAttribute("data-risk")).toBe("high");
    fireEvent.click(putBack);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("High risk")).toBeTruthy();
    expect(within(dialog).getByLabelText("Typed confirmation")).toBeTruthy();
    expect(JSON.parse(staged ?? "{}")).toEqual({ parameters: { name: "boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3" } });
  });

  it("says how the last restore ended", async () => {
    const lastRestore = { at: "2026-10-19T13:00:00.000Z", copy: "boxpilot-rollback-1.138.0-20260929T101500Z.sqlite3", outcome: "rolled-back", message: "BoxPilot did not answer on it", saved: null };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/operations/housekeeping.database-copies.inspect/inspect")) return json({ operation: "housekeeping.database-copies.inspect", result: { ...copies, lastRestore } });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<DatabaseCopies csrfToken="csrf-token" role="owner" />);
    expect(await screen.findByText(/boxpilot-rollback-1\.138\.0-20260929T101500Z\.sqlite3 did not work, so the database it had was put back/)).toBeTruthy();
    expect(screen.getByText("BoxPilot did not answer on it")).toBeTruthy();
  });

  it("asks again when the rule changes, and offers nothing until the answer matches it", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/inspect")) return json({ operation: "housekeeping.database-copies.inspect", result: copies });
      if (url.endsWith("/operations/housekeeping.database-copies.inspect/run")) {
        asked.push(init?.body as string);
        return json({ operation: "housekeeping.database-copies.inspect", result: { ...copies, rule: { keep: 1, keepDays: 30 } } });
      }
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<DatabaseCopies csrfToken="csrf-token" role="owner" />);
    const keep = await screen.findByLabelText(/Keep the newest/);
    fireEvent.change(keep, { target: { value: "1" } });
    expect((screen.getByRole("button", { name: /Remove 2 copies/ }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(asked).toEqual([JSON.stringify({ parameters: { keep: 1, keepDays: 30 } })]));
    await waitFor(() => expect((screen.getByRole("button", { name: /Remove 2 copies/ }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("keeps the rule for after every update, and stops it, as the owner's medium-risk job (M62)", async () => {
    const staged: string[] = [];
    let automatic: DatabaseCopiesReport["automatic"] = null;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/operations/housekeeping.database-copies.inspect/inspect")) return json({ operation: "housekeeping.database-copies.inspect", result: { ...copies, automatic } });
      if (url.endsWith("/operations/housekeeping.database-copies.automatic/jobs")) { staged.push(init?.body as string); return stagedJob("housekeeping.database-copies.automatic"); }
      return json({ error: `unexpected ${url}` }, 500);
    }));
    const { unmount } = render(<DatabaseCopies csrfToken="csrf-token" role="owner" />);
    expect(await screen.findByText(/None is removed on its own unless you keep a rule for it below/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop removing them on their own" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Apply after every update" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Medium risk")).toBeTruthy();
    expect(within(dialog).getByText(/Now that is 2 copies, 76\.0 MiB/)).toBeTruthy();
    expect(JSON.parse(staged[0])).toEqual({ parameters: { enabled: true, keep: 3, keepDays: 30 } });
    unmount();
    // Kept: the page opens on it, says so, and offers only to stop it.
    automatic = { keep: 3, keepDays: 30 };
    render(<DatabaseCopies csrfToken="csrf-token" role="owner" />);
    expect(await screen.findByText(/After every update, all but the newest 3 and any younger than 30 days go on their own/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Apply after every update|Keep this rule instead/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop removing them on their own" }));
    await screen.findByRole("dialog");
    expect(JSON.parse(staged[1])).toEqual({ parameters: { enabled: false } });
  });

  it("shows an operator the list but not the removal, which is the owner's", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ operation: "housekeeping.database-copies.inspect", result: copies })));
    render(<DatabaseCopies csrfToken="csrf-token" role="operator" />);
    expect(await screen.findByRole("table", { name: "Database copies, newest first" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Put back/ })).toBeNull();
  });
});

describe("power", () => {
  const apc = { vendorId: "051d", productId: "0002", manufacturer: "American Power Conversion", product: "Back-UPS ES 700G", driver: "usbhid-ups", confidence: "vendor-id" as const, sysfs: "1-2" };
  const notSetUp: PowerOverview = { ...overview, ups: { installed: false, configured: false, available: false, state: "unavailable", reason: "nut-client-not-installed", batteryChargePercent: null, estimatedRuntimeSeconds: null, loadPercent: null }, events: [], policy: null };
  const props = (overrides: Partial<SystemPowerProps> = {}): SystemPowerProps => ({
    role: "owner", start: vi.fn(), ups: { devices: [], nutInstalled: false }, upsError: null, onLookAgain: vi.fn(),
    overview: notSetUp, overviewError: null, hardware, hardwareError: null, hardwareLoading: false, onReadHardware: vi.fn(),
    checkPowerOff: vi.fn(async (): Promise<PowerOffCheck> => ({ readAt: "2026-12-19T22:00:00Z", drives: [] })), ...overrides,
  });

  it("explains when nothing is found, and what is still to do", () => {
    render(<SystemPower {...props()} />);
    expect(screen.getByText("No UPS found on USB")).toBeTruthy();
    expect(screen.getByText("No UPS found on USB yet")).toBeTruthy();
    expect(screen.getByText("Not set up")).toBeTruthy();
    expect(screen.getByText("No power events yet")).toBeTruthy();
  });

  it("offers to install NUT, then sets up the detected UPS with the chosen shutdown and thresholds", () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    const { unmount } = render(<SystemPower {...props({ start, ups: { devices: [apc], nutInstalled: false } })} />);
    fireEvent.click(screen.getByRole("button", { name: /Install NUT first/ }));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ operationId: "apt.install", parameters: { packages: ["nut"] } }));
    unmount();

    const setUp = vi.fn<(operation: PendingOperation) => void>();
    render(<SystemPower {...props({ start: setUp, ups: { devices: [apc], nutInstalled: true } })} />);
    expect(screen.getByText("Found: American Power Conversion Back-UPS ES 700G")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Shut this server down/));
    fireEvent.change(screen.getByLabelText(/Low below/), { target: { value: "95" } });
    expect(screen.getByText("A whole number from 10 to 90")).toBeTruthy();
    const button = screen.getByRole("button", { name: /Set up monitoring/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Low below/), { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText(/Or under/), { target: { value: "5" } });
    expect(button.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(button);
    expect(setUp).toHaveBeenCalledWith(expect.objectContaining({ operationId: "ups.setup", parameters: { driver: "usbhid-ups", vendorId: "051d", productId: "0002", description: "American Power Conversion Back-UPS ES 700G", shutdownAtLowBattery: false, lowBatteryPercent: 30, lowRuntimeSeconds: 300 } }));
  });

  it("with the UPS watched, says its state, when the shutdown starts, what it does, and the events in words", () => {
    render(<SystemPower {...props({ overview, ups: { devices: [apc], nutInstalled: true } })} />);
    expect(screen.getByText("Watching; shuts down on a low battery")).toBeTruthy();
    expect(screen.getByText("below 20% or under 5 min left")).toBeTruthy();
    expect(screen.getByText("Apps stop, drives unmount, power off")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Apply/ })).toBeTruthy();
    const table = screen.getByRole("table", { name: "Power events, newest first" });
    expect(within(table).getByText("The power came back after 4 min")).toBeTruthy();
    expect(within(table).getByText("The power went out; the UPS took over")).toBeTruthy();
    expect(thresholdWords(20, 300)).toBe("below 20% or under 5 min left");
    expect(thresholdWords(null, null)).toBeNull();
  });

  it("turns the watchdog on with a preview that says a hang now reboots the server", () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    render(<SystemPower {...props({ start })} />);
    expect(screen.getByText(/Ubuntu does not load its driver \(sp5100_tco\) by itself/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Restart after the server is silent for/), { target: { value: "120" } });
    const button = screen.getByRole("button", { name: /Turn on/ });
    expect(button.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(button);
    const staged = start.mock.calls[0][0];
    expect(staged).toMatchObject({ operationId: "power.watchdog.enable", parameters: { runtimeSeconds: 120 } });
    render(<>{staged.preview}</>);
    expect(screen.getByText("From now on a hang causes an automatic reboot.")).toBeTruthy();
  });

  it("offers the watchdog's off switch when it is on, and says why it cannot be used elsewhere", () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    const on: PowerHardware = { ...hardware, watchdog: { ...hardware.watchdog, state: "on", runtimeSeconds: 60, devices: [{ device: "/dev/watchdog0", identity: "SP5100 TCO timer", software: false, state: "active", timeoutSeconds: 60, nowayout: false }] } };
    render(<SystemPower {...props({ start, hardware: on })} />);
    const off = screen.getByRole("button", { name: /Turn off/ });
    expect(off.getAttribute("data-risk")).toBe("low");
    fireEvent.click(off);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ operationId: "power.watchdog.disable", parameters: {} }));
    expect(watchdogWords({ state: "virtual-machine", usable: false, virtualization: "kvm" }).sentence).toContain("virtual machine (kvm)");
    expect(watchdogWords({ state: "software-only", usable: false }).sentence).toContain("cannot restart a kernel that has frozen");
    expect(watchdogWords(null).status).toBe("unknown");
  });

  it("puts this board's firmware setting first, and offers Wake-on-LAN with its address", () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    render(<SystemPower {...props({ start, overview })} />);
    const panel = screen.getByRole("region", { name: "Power back on after an outage" });
    expect(panel.id).toBe("power-on");
    expect(within(panel).getByText("This board: ASUSTeK COMPUTER INC.")).toBeTruthy();
    expect(within(panel).getByText("Advanced › APM Configuration › Restore AC Power Loss")).toBeTruthy();
    expect(within(panel).getByText("02:00:00:00:00:01")).toBeTruthy();
    const wake = within(panel).getByRole("switch", { name: /Wake-on-LAN for enp5s0/ });
    fireEvent.click(wake);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ operationId: "power.wake-on-lan.set", parameters: { interface: "enp5s0", enabled: true } }));
    // The command another computer runs, with a Copy that takes all of it.
    expect(within(panel).getByText("wakeonlan 02:00:00:00:00:01")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Copy command to wake enp5s0" })).toBeTruthy();
  });

  it("restarts the server from the Power tab, through the approval, saying what stops and what comes back", () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    render(<SystemPower {...props({ start, overview })} />);
    const panel = screen.getByRole("region", { name: "Restart or power off the server" });
    expect(panel.textContent).toContain("The apps come back by themselves");
    fireEvent.click(within(panel).getByRole("button", { name: /Restart the server/ }));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ operationId: "system.reboot", title: "Restart the server", parameters: {} }));
    cleanup();
    render(<SystemPower {...props({ role: "viewer", hardware: null, overview })} />);
    expect(screen.queryByRole("region", { name: "Restart or power off the server" })).toBeNull();
  });

  it("powers the server off beside Restart, saying nothing starts it again without a person (M63)", async () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    render(<SystemPower {...props({ start, overview })} />);
    const panel = screen.getByRole("region", { name: "Restart or power off the server" });
    fireEvent.click(within(panel).getByRole("button", { name: /Power off/ }));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    const staged = start.mock.calls[0][0];
    expect(staged).toMatchObject({ operationId: "system.poweroff", title: "Power off the server", parameters: {} });
    render(<>{staged.preview}</>);
    expect(screen.getByText(/this page cannot start the server again/)).toBeTruthy();
    expect(screen.getByText("BoxPilot manages no drives here.")).toBeTruthy();
    cleanup();
    render(<SystemPower {...props({ role: "operator", hardware: null, overview })} />);
    expect(screen.queryByRole("button", { name: /Power off/ })).toBeNull();
  });

  it("checks the drives before it asks to power off, and shows what it found in the approval", async () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    const check: PowerOffCheck = { readAt: "2026-12-19T22:00:00Z", drives: [{
      name: "the-dump", mountpoint: "/mnt/the-dump", mounted: true, connected: true, apps: ["bp-plex"], shares: ["Media"], clients: ["192.168.1.23"],
      others: [{ pid: 777, command: "bash" }], disks: [{ disk: "/dev/sda", health: "critical", readAt: "2026-12-17T20:12:41Z", atPowerOff: "sleep" }],
    }] };
    let answer: (value: PowerOffCheck) => void = () => {};
    const checkPowerOff = vi.fn(() => new Promise<PowerOffCheck>((resolve) => { answer = resolve; }));
    render(<SystemPower {...props({ start, overview, checkPowerOff })} />);
    const panel = screen.getByRole("region", { name: "Restart or power off the server" });
    fireEvent.click(within(panel).getByRole("checkbox", { name: /Power off even if a drive is still in use/ }));
    fireEvent.click(within(panel).getByRole("button", { name: "Power off" }));
    // Nothing is asked until the check answers, and the button says what it is doing meanwhile.
    expect((within(panel).getByRole("button", { name: "Checking the drives…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(start).not.toHaveBeenCalled();
    await act(async () => { answer(check); });
    const staged = start.mock.calls[0][0];
    expect(staged.parameters).toEqual({ evenIfInUse: true });
    cleanup();
    render(<>{staged.preview}</>);
    const drive = screen.getByRole("list", { name: "The drives now" }).textContent ?? "";
    expect(drive).toContain("stops bp-plex first; disconnects 192.168.1.23 from Media; /dev/sda is put to sleep before the power goes.");
    expect(drive).toContain("Open in bash (777): close it first, or the power goes with the drive in use.");
    expect(drive).toContain("/dev/sda was failing at its last health reading: copy what matters off it before you power off.");
    expect(screen.getByText("Powers off even if a drive is still in use.")).toBeTruthy();
  });

  it("still offers the power-off when the check cannot be read, saying so", async () => {
    const start = vi.fn<(operation: PendingOperation) => void>();
    render(<SystemPower {...props({ start, overview, checkPowerOff: vi.fn(async () => { throw new Error("The helper did not answer"); }) })} />);
    fireEvent.click(screen.getByRole("button", { name: "Power off" }));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    const staged = start.mock.calls[0][0];
    expect(staged.parameters).toEqual({});
    cleanup();
    render(<>{staged.preview}</>);
    expect(screen.getByText("The drives could not be checked (The helper did not answer); the power-off still gets them ready.")).toBeTruthy();
    expect(screen.getByText("If a drive is still in use when the time comes, the server stays on and the job says what holds it.")).toBeTruthy();
  });

  it("keeps the root reads from a viewer and offers them nothing to start", () => {
    render(<SystemPower {...props({ role: "viewer", hardware: null, overview, ups: { devices: [apc], nutInstalled: true } })} />);
    expect(screen.getByText("Reading the watchdog is for an operator")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Turn on|Apply|Set up monitoring/ })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    // The firmware guidance is for everyone.
    expect(screen.getByText("This board: ASUSTeK COMPUTER INC.")).toBeTruthy();
  });

  it("opens on the Power tab with the UPS, the watchdog read as an operator, and the Overview's Power figure", async () => {
    serve();
    window.history.replaceState(null, "", "/?tab=power");
    render(<SystemPage csrfToken="csrf-token" role="operator" />);
    expect(await screen.findByText("below 20% or under 5 min left")).toBeTruthy();
    expect(await screen.findByText(/Ubuntu does not load its driver/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    const tile = await screen.findByRole("button", { name: /^Power/ });
    expect(tile.textContent).toContain("On mains");
    fireEvent.click(tile);
    expect(window.location.search).toBe("?tab=power");
  });
});
