import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BackupsPage from "./BackupsPage";
import { SessionProvider } from "../../ownerPassword";
import { nightlySlot } from "./types";

beforeEach(() => { window.history.replaceState(null, "", "/?view=backups"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const day = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * day).toISOString();

const backup = {
  id: "10000000-0000-4000-8000-000000000001", applicationId: "boxpilot-controller", destination: "local-managed",
  checksumSha256: "a".repeat(64), sizeBytes: 4 * 1024 * 1024, downtimeMs: 0,
  restoreDrill: { passed: true }, createdAt: daysAgo(0.2),
};
const machineState = {
  snapshots: [{ artifact: "machine-snapshot-20260821T020000Z-11111111.tar.gz", sizeBytes: 5 * 1024 * 1024, checksumSha256: "b".repeat(64), createdAt: daysAgo(1), contents: { apps: [{ id: "vaultwarden", backups: 1 }, { id: "immich", backups: 0 }], vms: { domains: ["snapshot-lab"] } } }],
  keep: 3,
  sync: { destination: "/mnt/boxpilot/backup/boxpilot-local-mirror", mount: { mounted: true, freeBytes: 9 * 1024 ** 3 }, lastSync: { completedAt: daysAgo(0.1), copiedCount: 4 } },
};
const providers = {
  b2: { label: "Backblaze B2", fields: ["account", "bucket", "path"], secrets: ["key"], help: "Create an application key." },
  s3: { label: "S3-compatible", fields: ["endpoint", "region", "bucket", "path", "accessKeyId"], secrets: ["secretAccessKey"], help: "S3 help." },
  drive: { label: "Google Drive", fields: ["path"], secrets: ["token"], help: "Run rclone authorize." },
};
const staging = (id: string, risk = "medium") => json({ job: { id: `job-${id}`, type: `op:${id}`, title: id, state: "awaiting_approval", risk, error: null, result: null, steps: [], approvals: [] }, approval: { tier: risk, passwordRequired: risk === "high", elevated: false, mode: "tiered", reason: `${risk} risk` } }, 201);

interface World {
  backups?: unknown[];
  apps?: unknown[];
  schedules?: unknown[];
  machine?: unknown;
  remote?: unknown;
  remoteSettings?: unknown;
  cloud?: unknown;
  cloudSettings?: unknown;
  extra?: (url: string, init?: RequestInit) => Response | null;
}

/** A lived-in server by default; each test changes what it is about. */
function mockFetch(world: World = {}) {
  const staged: string[] = [];
  const bodies: Record<string, string> = {};
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    const handled = world.extra?.(url, init);
    if (handled) return handled;
    if (url.endsWith("/api/v1/backups")) return json({ backups: world.backups ?? [backup] });
    if (url.endsWith("/controller-backup-protection")) return json({ destination: { ready: true, encrypted: true, repositoryId: "restic-controller", blockers: [] }, protections: [] });
    if (url.endsWith("/controller-backup-retention")) return json({ policy: { minimumCopies: 3, minimumAgeDays: 30 }, candidates: [] });
    if (url.endsWith("/operations/host.snapshot.inspect/inspect")) return json({ result: world.machine ?? machineState });
    if (url.endsWith("/operations/backup.remote.inspect/inspect")) return json({ result: world.remote ?? { keyReady: true, publicKey: "ssh-ed25519 AAAA boxpilot-backup-mirror", fingerprint: "SHA256:abc", hostKeysPinned: 1, rsyncInstalled: true } });
    if (url.endsWith("/api/v1/settings/backup-destination")) return json(world.remoteSettings ?? { destination: null, lastSync: null });
    if (url.endsWith("/operations/backup.cloud.inspect/inspect")) return json({ result: world.cloud ?? { rcloneInstalled: true, configured: false, provider: null, providers } });
    if (url.endsWith("/api/v1/settings/cloud-destination")) return json(world.cloudSettings ?? { destination: null, lastSync: null });
    if (url.endsWith("/operations/app.backup.protection/inspect")) return json({ result: { available: true, apps: world.apps ?? [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 3, newestAt: daysAgo(0.5) }] } });
    if (url.endsWith("/api/v1/schedules") && init?.method !== "POST") return json({ schedules: world.schedules ?? [{ operationId: "app.backup", parameters: { subject: "vaultwarden" }, enabled: true }, { operationId: "backup.sync", parameters: {}, enabled: true }] });
    if (url.endsWith("/operations/host.snapshot.restores/inspect")) return json({ result: { restores: [] } });
    if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: { sources: [], mount: { mounted: true, blocker: null } } });
    if (url.endsWith("/operations/host.snapshot.discover/inspect")) return json({ result: { locations: [] } });
    const match = url.match(/\/operations\/([a-z.-]+)\/jobs$/);
    if (match) { staged.push(match[1]); bodies[match[1]] = init?.body as string; return staging(match[1], match[1] === "host.snapshot.restore" ? "high" : match[1] === "controller.backup.create" ? "low" : "medium"); }
    return json({ error: `unexpected ${url}` }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { staged, bodies, fetchMock };
}
const openTab = (name: RegExp) => fireEvent.click(screen.getByRole("tab", { name }));

describe("when the nightly backups are scheduled for", () => {
  // Spacing them an hour apart put the seventh app at 08:42, hours after the off-box copy at
  // 04:15 had run, so half the backups sat on the machine for another day.
  const minutes = (slot: { hour: number; minute: number }) => slot.hour * 60 + slot.minute;

  it("fits every app into the window before the off-box copy, however many there are", () => {
    for (const total of [1, 3, 7, 14, 30, 60]) {
      expect(minutes(nightlySlot(total - 1, total))).toBeLessThan(4 * 60 + 15);
      expect(minutes(nightlySlot(0, total))).toBe(2 * 60);
    }
  });

  it("keeps them in order and never doubles up while there is room", () => {
    const seven = Array.from({ length: 7 }, (_, index) => minutes(nightlySlot(index, 7)));
    expect(seven).toEqual([...seven].sort((left, right) => left - right));
    expect(new Set(seven).size).toBe(7);
  });
});

describe("Backups page", () => {
  it("says protected only when every app, the schedules and the off-box copy say so, with the facts in mono", async () => {
    mockFetch();
    render(<BackupsPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Protected")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Backups" })).toBeTruthy();
    expect(screen.getByText("Protected").closest(".ui-chip")?.getAttribute("data-status")).toBe("good");
    expect(document.querySelector(".ui-page-header__meta")?.textContent).toBe("1 apps with data · 1 nightly · 1 database backups · 1 machine snapshots · off this server today");
    expect(screen.getAllByRole("tab").map((tab) => /^[A-Za-z -]+/.exec(tab.textContent ?? "")?.[0].trim())).toEqual(["Apps", "This server", "Off this server", "Policy", "Restore"]);
    fireEvent.click(screen.getByRole("button", { name: "About Backups" }));
    expect(screen.getByText(/an app with no backup comes back installed and empty/).closest("[hidden]")).toBeNull();
  });

  // M91: a rebuild starts from a machine snapshot and a database backup. A server that backed every
  // app up nightly and mirrored them, with no snapshot, read "Protected" with nothing to rebuild from.
  describe("what a rebuild needs", () => {
    it("is not protected with no machine snapshot, and says why on This server", async () => {
      mockFetch({ machine: { ...machineState, snapshots: [] } });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("No machine snapshot")).toBeTruthy();
      expect(screen.queryByText("Protected")).toBeNull();
      expect(screen.getByText("No machine snapshot").closest(".ui-chip")?.getAttribute("data-status")).toBe("warning");
      openTab(/^This server/);
      expect(screen.getByText(/nothing to rebuild from/)).toBeTruthy();
    });

    it("is not protected when the newest snapshot is more than eight days old", async () => {
      mockFetch({ machine: { ...machineState, snapshots: [{ ...machineState.snapshots[0], createdAt: daysAgo(9) }, { ...machineState.snapshots[0], artifact: "older.tar.gz", createdAt: daysAgo(16) }] } });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("Machine snapshot out of date")).toBeTruthy();
      openTab(/^This server/);
      expect(screen.getByText(/newest machine snapshot is 9 days old/)).toBeTruthy();
    });

    it("is not protected when an app was installed after the newest snapshot", async () => {
      mockFetch({ apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 3, newestAt: daysAgo(0.5) }, { id: "jellyfin", name: "Jellyfin", protectable: false, backups: 0, newestAt: null }] });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("Machine snapshot out of date")).toBeTruthy();
      openTab(/^This server/);
      expect(screen.getByText(/taken before jellyfin was installed/)).toBeTruthy();
    });

    it("is not protected with no recent database backup", async () => {
      mockFetch({ backups: [{ ...backup, createdAt: daysAgo(20) }] });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("Database backup out of date")).toBeTruthy();
    });

    it("is not protected with no database backup at all", async () => {
      mockFetch({ backups: [] });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("No database backup")).toBeTruthy();
    });

    it("says not read, never protected, when the snapshots could not be read", async () => {
      mockFetch({ extra: (url) => (url.endsWith("/operations/host.snapshot.inspect/inspect") ? json({ error: "The helper did not answer" }, 503) : null) });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("Not read")).toBeTruthy();
      expect(screen.queryByText("Protected")).toBeNull();
    });
  });

  it("never says protected about an app list it could not read", async () => {
    mockFetch({ extra: (url) => (url.endsWith("/operations/app.backup.protection/inspect") ? json({ error: "The helper did not answer" }, 503) : null) });
    render(<BackupsPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Not read")).toBeTruthy();
    expect(screen.getByText("App protection could not be read")).toBeTruthy();
    expect(screen.queryByText("Protected")).toBeNull();
  });

  it("says what it could not read when answers come back in a shape it does not know, and never crashes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    render(<BackupsPage csrfToken="csrf-token" />);
    expect(await screen.findByText("The backups could not be read")).toBeTruthy();
    expect(screen.getByText("Not read")).toBeTruthy();
    for (const tab of [/^This server/, /^Off this server/, /^Restore/]) openTab(tab);
    expect(screen.getByText("Restore from a machine snapshot")).toBeTruthy();
  });

  // "Apps' data" asked the shell for Backups at its Apps tab, from inside Backups: the whole page opened again.
  it("turns to Apps' data from Restore in place, without asking the shell to open the page again", async () => {
    mockFetch();
    render(<BackupsPage csrfToken="csrf-token" />);
    await screen.findByText("Protected");
    const asked = vi.fn();
    window.addEventListener("boxpilot:open-view", asked);
    openTab(/^Restore/);
    expect(window.location.search).toBe("?view=backups&tab=restore");
    fireEvent.click(screen.getByRole("button", { name: "Apps' data" }));
    expect(screen.getByRole("tab", { name: /^Apps/ }).getAttribute("aria-selected")).toBe("true");
    expect(window.location.search).toBe("?view=backups");
    expect(asked).not.toHaveBeenCalled();
    window.removeEventListener("boxpilot:open-view", asked);
  });

  describe("Apps", () => {
    it("backs up an app from its row, through the approval dialog, with its tier on the button", async () => {
      const { bodies } = mockFetch({ apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 0, newestAt: null }], schedules: [] });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("1 app never backed up")).toBeTruthy();
      // Named by its visible words first, so saying "Back up now" to voice control finds it (WCAG 2.5.3).
      const button = screen.getByRole("button", { name: "Back up now: Vaultwarden" });
      expect(screen.getByRole("button", { name: "Schedule it: back up Vaultwarden nightly" })).toBeTruthy();
      expect(button.getAttribute("data-risk")).toBe("medium");
      fireEvent.click(button);
      expect(await screen.findByText("Medium risk")).toBeTruthy();
      expect(JSON.parse(bodies["app.backup"] ?? "{}")).toEqual({ parameters: { id: "vaultwarden" } });
    });

    it("backs up every app now in one job, naming them and saying each stops briefly", async () => {
      const { bodies } = mockFetch({ apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 3, newestAt: daysAgo(0.5) }, { id: "immich", name: "Immich", protectable: true, backups: 0, newestAt: null }] });
      render(<BackupsPage csrfToken="csrf-token" />);
      const button = await screen.findByRole("button", { name: "Back up all now" });
      expect(button.getAttribute("data-risk")).toBe("medium");
      fireEvent.click(button);
      expect(await screen.findByText(/^Backs up Immich, Vaultwarden in one job, one at a time\. Each stops briefly/)).toBeTruthy();
      expect(JSON.parse(bodies["app.backup.many"] ?? "{}")).toEqual({ parameters: { ids: ["immich", "vaultwarden"] } });
    });

    it("opens an app's own Backups from its row, where one app or one file is restored", async () => {
      mockFetch({ apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 3, newestAt: daysAgo(0.5) }, { id: "immich", name: "Immich", protectable: true, backups: 0, newestAt: null }] });
      const opened = vi.fn();
      const listener = (event: Event) => opened((event as CustomEvent).detail);
      window.addEventListener("boxpilot:open-view", listener);
      render(<BackupsPage csrfToken="csrf-token" />);
      fireEvent.click(await screen.findByRole("button", { name: "Restore Vaultwarden: open its backups" }));
      expect(opened).toHaveBeenCalledWith({ view: "catalog", options: { app: "vaultwarden", sheet: "backups" } });
      // Nothing to restore from yet: no button.
      expect(screen.queryByRole("button", { name: "Restore Immich: open its backups" })).toBeNull();
      openTab(/^Restore/);
      expect(await screen.findByText("One app, or one file from it: open the app's Backups.")).toBeTruthy();
      window.removeEventListener("boxpilot:open-view", listener);
    });

    it("schedules nightly backups for the apps with none, and says what it did", async () => {
      const posted: unknown[] = [];
      mockFetch({
        apps: [{ id: "immich", name: "Immich", protectable: true, backups: 2, newestAt: daysAgo(63) }, { id: "nextcloud", name: "Nextcloud", protectable: true, backups: 0, newestAt: null }],
        schedules: [],
        extra: (url, init) => (url.endsWith("/api/v1/schedules") && init?.method === "POST" ? (posted.push(JSON.parse(init.body as string)), json({ schedule: { id: "s" } }, 201)) : null),
      });
      render(<BackupsPage csrfToken="csrf-token" />);
      fireEvent.click(await screen.findByRole("button", { name: "Back up all nightly" }));
      expect(await screen.findByText("Scheduled nightly backups for 2 apps. The first runs tonight.")).toBeTruthy();
      expect(posted).toEqual([
        { operationId: "app.backup", parameters: { id: "immich" }, frequency: "daily", hour: 2, minute: 0 },
        { operationId: "app.backup", parameters: { id: "nextcloud" }, frequency: "daily", hour: 3, minute: 0 },
      ]);
    });

    it("says when a scheduled backup has stopped running, and where to look", async () => {
      const onNavigate = vi.fn();
      mockFetch({ schedules: [{ operationId: "app.backup", parameters: { subject: "vaultwarden" }, enabled: true, overdue: true, title: "Back up Vaultwarden" }] });
      render(<BackupsPage csrfToken="csrf-token" onNavigate={onNavigate} />);
      expect(await screen.findByText("1 backup stopped running")).toBeTruthy();
      expect(screen.getByText("A scheduled backup has stopped running")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open Automations" }));
      expect(onNavigate).toHaveBeenCalledWith("automations");
    });

    it("leaves out the actions a viewer cannot take", async () => {
      mockFetch({ apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 0, newestAt: null }], schedules: [] });
      render(<BackupsPage csrfToken="csrf-token" role="viewer" />);
      expect(await screen.findByText("Vaultwarden")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Back up/ })).toBeNull();
      expect(screen.getByText("not scheduled")).toBeTruthy();
    });
  });

  describe("This server", () => {
    it("lists verified database backups, stages a one-click backup, and offers Protect when the store is ready", async () => {
      const { bodies } = mockFetch({ backups: [backup, { ...backup, id: "x", applicationId: "legacy-app" }] });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByText("Protected");
      openTab(/^This server/);
      const table = screen.getByRole("table", { name: "Backups of BoxPilot's database" });
      expect(within(table).getAllByRole("row")).toHaveLength(2); // the controller's only
      expect(within(table).getByText("passed")).toBeTruthy();
      const backUp = screen.getByRole("button", { name: "Back up now" });
      expect(backUp.getAttribute("data-risk")).toBe("low");
      fireEvent.click(backUp);
      expect(await screen.findByText("Low risk")).toBeTruthy();
      expect(JSON.parse(bodies["controller.backup.create"] ?? "{}")).toEqual({ parameters: {} });
      fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
      fireEvent.click(screen.getByRole("button", { name: /^Protect the backup of/ }));
      await waitFor(() => expect(JSON.parse(bodies["controller.backup.protect"] ?? "{}")).toEqual({ parameters: { backupId: backup.id } }));
    });

    it("says how many apps in a machine snapshot would come back with their data, and creates one", async () => {
      const { staged } = mockFetch();
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByText("Protected");
      openTab(/^This server/);
      expect(screen.getByText("5.0 MiB")).toBeTruthy();
      expect(screen.getByText("1 of 2").closest(".ui-chip")?.getAttribute("data-status")).toBe("warning");
      fireEvent.click(screen.getByRole("button", { name: "Create machine snapshot" }));
      expect(await screen.findByText(/contains secrets/)).toBeTruthy();
      expect(staged).toEqual(["host.snapshot.create"]);
    });

    // M91: only the first blocker was shown, the command to run was dropped, and the fallback said
    // Repair sets the repository up, which it does not (it installs restic and nothing else).
    it("lists every blocker of the encrypted store in plain words, with the command to run", async () => {
      mockFetch({ extra: (url) => (url.endsWith("/controller-backup-protection") ? json({
        destination: { ready: false, encrypted: false, repositoryId: null, setupCommand: "sudo /opt/boxpilot/scripts/boxpilot-controller-restic-setup.sh", blockers: [
          "Install restic before configuring controller disaster protection",
          "Mount a writable filesystem independent from both BoxPilot state locations at /mnt/boxpilot/backup",
          "Create the separate root-owned mode-0600 controller recovery password from the server terminal",
        ] },
        protections: [],
      }) : null) });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^This server/ });
      openTab(/^This server/);
      const notice = (await screen.findByText("Encrypted second copies are not ready")).closest(".ui-notice") as HTMLElement;
      expect(within(notice).getAllByRole("listitem")).toHaveLength(3);
      expect(within(notice).getByText(/Repair offers to install it/)).toBeTruthy();
      expect(within(notice).getByText(/Mount a backup drive at \/mnt\/boxpilot\/backup/)).toBeTruthy();
      expect(within(notice).getByText(/Create the recovery password/)).toBeTruthy();
      expect(within(notice).getByText("sudo /opt/boxpilot/scripts/boxpilot-controller-restic-setup.sh")).toBeTruthy();
      expect(notice.textContent).not.toMatch(/sets the repository up/);
    });

    it("shows an empty database history as a fact with its one action", async () => {
      mockFetch({ backups: [] });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^This server/ });
      openTab(/^This server/);
      expect(await screen.findByText("No database backups yet")).toBeTruthy();
    });
  });

  describe("Off this server", () => {
    it("syncs to the backup drive and says when the copy was made", async () => {
      const { staged } = mockFetch();
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByText("Protected");
      openTab(/^Off this server/);
      expect(screen.getByText("Copied off this server today")).toBeTruthy();
      expect(screen.getByText("A nightly copy is scheduled.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Sync to backup drive" }));
      expect(await screen.findByText(/hash-verified copies/)).toBeTruthy();
      expect(staged).toEqual(["backup.sync"]);
    });

    // R5B4-7: the drive's sync record kept only counts, so a sync that left a damaged archive behind
    // showed "Last synced ... 4 files" with nothing amiss, here and on Home.
    it("says what the last sync to the drive left out", async () => {
      const said = "application-backups/immich/20260816T030000Z.tar.gz was not copied: it does not match the checksum recorded when it was written, so it may be damaged.";
      mockFetch({ machine: { ...machineState, sync: { ...machineState.sync, lastSync: { completedAt: daysAgo(0.1), copiedCount: 4, skippedCount: 1, skipped: [said] } } } });
      render(<BackupsPage csrfToken="csrf-token" />);
      expect(await screen.findByText("Copy off this server incomplete")).toBeTruthy();
      openTab(/^Off this server/);
      const last = screen.getByText(/1 not copied/);
      expect(last.closest("[data-status]")?.getAttribute("data-status")).toBe("warning");
      expect(screen.getByText(said)).toBeTruthy();
    });

    it("says backups are only on this server when there is nowhere else, and points at Storage", async () => {
      const onNavigate = vi.fn();
      mockFetch({ machine: { ...machineState, sync: { ...machineState.sync, mount: { mounted: false, blocker: null }, lastSync: null } }, schedules: [{ operationId: "app.backup", parameters: { subject: "vaultwarden" }, enabled: true }] });
      render(<BackupsPage csrfToken="csrf-token" onNavigate={onNavigate} />);
      expect(await screen.findByText("Only on this server")).toBeTruthy();
      openTab(/^Off this server/);
      expect(screen.getByText("Backups are only on this server. A disk failure would take them with it")).toBeTruthy();
      expect(screen.getByText("No backup drive is mounted")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open Storage" }));
      expect(onNavigate).toHaveBeenCalledWith("storage");
    });

    // Inside the window a password already opened, the destination is saved without one (ownerPassword.tsx).
    it("saves the SSH destination without the owner's password inside the window, and asks for it once that has lapsed", async () => {
      const saves: Array<Record<string, unknown>> = [];
      mockFetch({ extra: (url, init) => {
        if (url.endsWith("/api/v1/settings/approval-mode")) return json({ approvalMode: "tiered", modes: [] });
        if (url.endsWith("/api/v1/settings/backup-destination") && init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          saves.push(body);
          return body.password ? json({ destination: body.destination, lastSync: null }) : json({ error: "Owner password required", code: "reauthentication_required" }, 401);
        }
        return null;
      } });
      const elevatedUntil = new Date(Date.now() + 10 * 60_000).toISOString();
      render(<SessionProvider value={{ elevatedUntil, accountId: "o1" }}><BackupsPage csrfToken="csrf-token" /></SessionProvider>);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      fireEvent.click(within(await screen.findByRole("region", { name: "Another computer over SSH" })).getByRole("button", { name: "Set destination" }));
      const sheet = screen.getByRole("dialog", { name: "Set the destination" });
      fireEvent.change(within(sheet).getByLabelText("Host"), { target: { value: "nas.local" } });
      fireEvent.change(within(sheet).getByLabelText("User"), { target: { value: "backup" } });
      fireEvent.change(within(sheet).getByLabelText("Path"), { target: { value: "/srv/boxpilot" } });
      await waitFor(() => expect(within(sheet).queryByLabelText("Owner password")).toBeNull());
      expect(within(sheet).getByText(/^No password needed until/)).toBeTruthy();
      expect(within(sheet).queryByText(/Still needed/)).toBeNull();
      fireEvent.click(within(sheet).getByRole("button", { name: "Save destination" }));
      const field = await within(sheet).findByLabelText("Owner password");
      expect(within(sheet).getByText("Type your password to continue.")).toBeTruthy();
      expect((within(sheet).getByLabelText("Host") as HTMLInputElement).value).toBe("nas.local");
      fireEvent.change(field, { target: { value: "correct horse battery" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Save destination" }));
      await waitFor(() => expect(saves).toHaveLength(2));
      const destination = { host: "nas.local", port: 22, user: "backup", path: "/srv/boxpilot" };
      expect(saves).toEqual([{ destination }, { password: "correct horse battery", destination }]);
    });

    it("walks the SSH destination from its sheet to a test and a mirror", async () => {
      let saved: string | undefined;
      let destination: unknown = null;
      const { staged } = mockFetch({ extra: (url, init) => {
        if (url.endsWith("/api/v1/settings/backup-destination") && init?.method === "PUT") { saved = init.body as string; destination = { host: "nas.local", port: 22, user: "backup", path: "/srv/boxpilot" }; return json({ destination, lastSync: null }); }
        if (url.endsWith("/api/v1/settings/backup-destination")) return json({ destination, lastSync: null });
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      expect(await screen.findByLabelText("Mirror public key")).toBeTruthy();
      fireEvent.click(within(screen.getByRole("region", { name: "Another computer over SSH" })).getByRole("button", { name: "Set destination" }));
      const sheet = screen.getByRole("dialog", { name: "Set the destination" });
      fireEvent.change(within(sheet).getByLabelText("Host"), { target: { value: "nas.local" } });
      fireEvent.change(within(sheet).getByLabelText("User"), { target: { value: "backup" } });
      fireEvent.change(within(sheet).getByLabelText("Path"), { target: { value: "/srv/boxpilot" } });
      // A greyed-out Save says what it waits for.
      expect(within(sheet).getByRole("button", { name: "Save destination" })).toHaveProperty("disabled", true);
      expect(within(sheet).getByText("Still needed: Owner password.")).toBeTruthy();
      fireEvent.change(within(sheet).getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
      // The port can be emptied to retype it; nothing is saved without one.
      const port = within(sheet).getByLabelText("Port") as HTMLInputElement;
      fireEvent.change(port, { target: { value: "" } });
      expect(port.value).toBe("");
      expect(within(sheet).getByText("Still needed: a port from 1 to 65535.")).toBeTruthy();
      fireEvent.submit(sheet.querySelector("form")!);
      expect(saved).toBeUndefined();
      fireEvent.change(port, { target: { value: "22" } });
      expect(within(sheet).queryByText(/Still needed/)).toBeNull();
      // Enter in a field saves, as the button does.
      fireEvent.submit(sheet.querySelector("form")!);
      expect(await screen.findByText("backup@nas.local:/srv/boxpilot")).toBeTruthy();
      expect(JSON.parse(saved ?? "{}")).toEqual({ password: "correct horse battery", destination: { host: "nas.local", port: 22, user: "backup", path: "/srv/boxpilot" } });
      const ssh = screen.getByRole("region", { name: "Another computer over SSH" });
      fireEvent.click(within(ssh).getByRole("button", { name: "Test connection" }));
      expect(await screen.findByText(/pins the destination's host key/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
      fireEvent.click(within(ssh).getByRole("button", { name: "Copy now" }));
      const mirror = await screen.findByRole("dialog", { name: "Copy backups to nas.local" });
      expect(mirror.textContent).toContain("Copies the database backups, app backups and machine snapshots to nas.local. Files already there are not sent again; nothing there is ever deleted.");
      expect(mirror.textContent).not.toMatch(/rsync|checksum|System page/);
      expect(staged).toEqual(["backup.remote.test", "backup.remote.sync"]);
    });

    it("names the cloud fields still missing, then stages the destination with its secret", async () => {
      const { bodies } = mockFetch();
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      const cloud = await screen.findByRole("region", { name: "Cloud bucket" });
      fireEvent.click(within(cloud).getByRole("button", { name: "Set destination" }));
      const sheet = screen.getByRole("dialog", { name: "Set the cloud destination" });
      const hint = within(sheet).getByText(/Still needed:/);
      expect(hint.textContent).toContain("Key ID");
      expect(hint.textContent).toContain("Bucket");
      expect(hint.textContent).toContain("Application key");
      expect(within(sheet).getByRole("button", { name: "Save destination" })).toHaveProperty("disabled", true);
      fireEvent.change(within(sheet).getByLabelText("Key ID"), { target: { value: "0012abc" } });
      fireEvent.change(within(sheet).getByLabelText("Bucket"), { target: { value: "home-backups" } });
      fireEvent.change(within(sheet).getByLabelText("Application key"), { target: { value: "K123" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Save destination" }));
      expect(await screen.findByText("Medium risk")).toBeTruthy();
      expect(JSON.parse(bodies["backup.cloud.setup"] ?? "{}")).toEqual({ parameters: { provider: "b2", account: "0012abc", bucket: "home-backups", key: "K123" } });
    });

    // The sheet closed before the approval opened: cancelling it lost the key and everything typed.
    it("puts the cloud destination's sheet back as it was filled in when its approval is cancelled", async () => {
      mockFetch();
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      const cloud = await screen.findByRole("region", { name: "Cloud bucket" });
      fireEvent.click(within(cloud).getByRole("button", { name: "Set destination" }));
      let sheet = screen.getByRole("dialog", { name: "Set the cloud destination" });
      fireEvent.change(within(sheet).getByLabelText("Key ID"), { target: { value: "0012abc" } });
      fireEvent.change(within(sheet).getByLabelText("Bucket"), { target: { value: "home-backups" } });
      fireEvent.change(within(sheet).getByLabelText("Application key"), { target: { value: "K123" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Save destination" }));
      expect(await screen.findByText("Medium risk")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      sheet = await screen.findByRole("dialog", { name: "Set the cloud destination" });
      expect((within(sheet).getByLabelText("Key ID") as HTMLInputElement).value).toBe("0012abc");
      expect((within(sheet).getByLabelText("Bucket") as HTMLInputElement).value).toBe("home-backups");
      expect((within(sheet).getByLabelText("Application key") as HTMLInputElement).value).toBe("K123");
    });

    // The passphrase was typed once, masked, with only "not empty" checked: a slip sealed every copy
    // with a passphrase nobody knew.
    it("asks for the encryption passphrase twice, and says what is wrong with it before Save is offered", async () => {
      const sealedProviders = { ...providers, b2: { ...providers.b2, secrets: ["key", "passphrase"] } };
      const { bodies } = mockFetch({ cloud: { rcloneInstalled: true, configured: false, provider: null, providers: sealedProviders }, extra: (url, init) => {
        if (url.endsWith("/api/v1/jobs/job-backup.cloud.setup/approve") && init?.method === "POST") return json({ job: { id: "job-backup.cloud.setup", state: "running" } });
        if (url.endsWith("/api/v1/jobs/job-backup.cloud.setup")) return json({ job: { id: "job-backup.cloud.setup", type: "op:backup.cloud.setup", title: "t", state: "failed", risk: "medium", error: "This folder is already sealed with another passphrase. Use that one, or choose an empty folder.", result: null, steps: [], approvals: [] } });
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      fireEvent.click(within(await screen.findByRole("region", { name: "Cloud bucket" })).getByRole("button", { name: "Set destination" }));
      let sheet = screen.getByRole("dialog", { name: "Set the cloud destination" });
      const save = () => within(sheet).getByRole("button", { name: "Save destination" }) as HTMLButtonElement;
      fireEvent.change(within(sheet).getByLabelText("Key ID"), { target: { value: "0012abc" } });
      fireEvent.change(within(sheet).getByLabelText("Bucket"), { target: { value: "home-backups" } });
      fireEvent.change(within(sheet).getByLabelText("Application key"), { target: { value: "K123" } });
      fireEvent.change(within(sheet).getByLabelText("Encryption passphrase"), { target: { value: "too short" } });
      expect(within(sheet).getByText("At least 12 characters.")).toBeTruthy();
      expect(save().disabled).toBe(true);
      fireEvent.change(within(sheet).getByLabelText("Encryption passphrase"), { target: { value: "long enough to seal" } });
      expect(within(sheet).queryByText("At least 12 characters.")).toBeNull();
      expect(within(sheet).getByText("Still needed: the passphrase typed again.")).toBeTruthy();
      fireEvent.change(within(sheet).getByLabelText("Type it again"), { target: { value: "long enough to seel" } });
      expect(within(sheet).getByText("The two do not match.")).toBeTruthy();
      expect(save().disabled).toBe(true);
      fireEvent.change(within(sheet).getByLabelText("Type it again"), { target: { value: "long enough to seal" } });
      expect(within(sheet).queryByText("The two do not match.")).toBeNull();
      expect(save().disabled).toBe(false);
      fireEvent.click(save());
      const approval = await screen.findByRole("dialog", { name: "Save the Backblaze B2 backup destination" });
      // The second typing is the form's own: only the passphrase is sent.
      expect(JSON.parse(bodies["backup.cloud.setup"] ?? "{}")).toEqual({ parameters: { provider: "b2", account: "0012abc", bucket: "home-backups", key: "K123", passphrase: "long enough to seal" } });
      expect(approval.textContent).not.toMatch(/rclone/);
      // A save the server refuses is said in the sheet it came from, with everything still typed.
      await waitFor(() => expect((approval.querySelector(".approve-go") as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(approval.querySelector(".approve-go") as HTMLButtonElement);
      expect(await within(approval).findByText(/already sealed with another passphrase/)).toBeTruthy();
      fireEvent.click(within(approval).getByRole("button", { name: "Close dialog" }));
      sheet = await screen.findByRole("dialog", { name: "Set the cloud destination" });
      expect(within(sheet).getByText("The destination was not saved")).toBeTruthy();
      expect(within(sheet).getByText(/already sealed with another passphrase/)).toBeTruthy();
      expect((within(sheet).getByLabelText("Bucket") as HTMLInputElement).value).toBe("home-backups");
    });

    it("tells a viewer a second copy is set without saying where", async () => {
      mockFetch({ remoteSettings: { destination: { hidden: true }, lastSync: { completedAt: daysAgo(1), filesTransferred: 3, bytesTransferred: 10, destination: null } }, cloudSettings: { destination: { provider: "b2" }, lastSync: null } });
      render(<BackupsPage csrfToken="csrf-token" role="viewer" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      expect(await screen.findByText("set (an operator or the owner can see where)")).toBeTruthy();
      expect(screen.queryByText(/undefined/)).toBeNull();
      expect(screen.queryByRole("button", { name: /Test connection|Copy now|Change destination/ })).toBeNull();
    });

    it("offers rclone when it is missing, and a saved cloud destination's test and mirror to the owner only", async () => {
      const cloudSettings = { destination: { provider: "b2", account: "0012abc", bucket: "home-backups", path: "homebox" }, lastSync: { completedAt: daysAgo(1), filesTransferred: 7, bytesTransferred: "1.2 GiB", destination: "boxpilot:home-backups/homebox" } };
      mockFetch({ cloud: { rcloneInstalled: false, configured: true, provider: "b2", providers }, cloudSettings });
      render(<BackupsPage csrfToken="csrf-token" role="operator" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      const cloud = await screen.findByRole("region", { name: "Cloud bucket" });
      expect(within(cloud).getByText("home-backups")).toBeTruthy();
      expect(within(cloud).getByRole("button", { name: "Install rclone" })).toBeTruthy();
      // The cloud destination is the owner's: an operator sees it, and none of its actions.
      expect(within(cloud).queryByRole("button", { name: /destination|Test connection|Copy now/ })).toBeNull();
      cleanup();

      const { staged } = mockFetch({ cloud: { rcloneInstalled: true, configured: true, provider: "b2", providers }, cloudSettings });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Off this server/ });
      openTab(/^Off this server/);
      const owned = await screen.findByRole("region", { name: "Cloud bucket" });
      fireEvent.click(within(owned).getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(staged).toEqual(["backup.cloud.test"]));
      fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
      fireEvent.click(within(owned).getByRole("button", { name: "Change destination" }));
      const sheet = screen.getByRole("dialog", { name: "Change the cloud destination" });
      expect((within(sheet).getByLabelText("Bucket") as HTMLInputElement).value).toBe("home-backups");
      fireEvent.change(within(sheet).getByLabelText("Provider"), { target: { value: "drive" } });
      expect(within(sheet).getByLabelText("Token (from rclone authorize)")).toBeTruthy();
    });
  });

  describe("Restore", () => {
    const sources = { sources: [{ source: "local", root: "/var/lib/boxpilot-managed/machine-snapshots", available: true, snapshots: [{ artifact: "machine-snapshot-a.tar.gz", sizeBytes: 41 * 1024 ** 2, createdAt: daysAgo(1), checksumSha256: null, apps: 2 }] }], mount: { mounted: true, blocker: null } };
    const described = { source: "local", artifact: "machine-snapshot-a.tar.gz", createdAt: daysAgo(1), apps: [{ id: "immich", installed: true, newestBackup: "x", dataAvailable: true, dataLocation: "local" }, { id: "jellyfin", installed: false, newestBackup: null, dataAvailable: false, dataLocation: null }], system: null, vms: { domains: ["dev-lab"], diskRepositoryReachable: false } };

    it("restores the chosen apps from a snapshot's sheet, as a high-risk action", async () => {
      let describedWith: string | undefined;
      const { bodies } = mockFetch({ extra: (url, init) => {
        if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: sources });
        if (url.endsWith("/operations/host.snapshot.discover/inspect")) return json({ result: { locations: [], unanswered: [{ target: "/mnt/backup-drive", source: "//nas.local/backups", error: "EIO" }] } });
        if (url.endsWith("/operations/host.snapshot.describe/run")) { describedWith = init?.body as string; return json({ result: described }); }
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      expect(await screen.findByText("//nas.local/backups did not answer when read")).toBeTruthy();
      const restore = await screen.findByRole("button", { name: /^Restore from the snapshot of/ });
      expect(restore.getAttribute("data-risk")).toBe("high");
      fireEvent.click(restore);
      const sheet = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      expect(await within(sheet).findByText("immich")).toBeTruthy();
      expect(JSON.parse(describedWith ?? "{}")).toEqual({ parameters: { source: "local", artifact: "machine-snapshot-a.tar.gz" } });
      expect(within(sheet).getByText("The VM disk repository is not reachable")).toBeTruthy();
      // What was installed is chosen to start with.
      expect((within(sheet).getByLabelText("Restore immich") as HTMLInputElement).checked).toBe(true);
      fireEvent.click(within(sheet).getByLabelText("Restore jellyfin"));
      fireEvent.click(within(sheet).getByRole("button", { name: "Restore 2 apps" }));
      expect(await screen.findByText("High risk")).toBeTruthy();
      expect(JSON.parse(bodies["host.snapshot.restore"] ?? "{}")).toEqual({ parameters: { source: "local", artifact: "machine-snapshot-a.tar.gz", apps: ["immich", "jellyfin"], restoreData: true } });
      // The snapshot by its date, not its file name.
      const approval = screen.getByRole("dialog", { name: "Restore 2 apps from snapshot" });
      expect(approval.textContent).toContain("from the snapshot of ");
      expect(approval.textContent).not.toContain("machine-snapshot-a.tar.gz");
      // Cancelling the approval puts the sheet back with the same apps ticked.
      fireEvent.click(within(approval).getByRole("button", { name: "Cancel" }));
      const again = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      expect((within(again).getByLabelText("Restore immich") as HTMLInputElement).checked).toBe(true);
      expect((within(again).getByLabelText("Restore jellyfin") as HTMLInputElement).checked).toBe(true);
      expect(within(again).getByRole("button", { name: "Restore 2 apps" })).toBeTruthy();
    });

    // Sweep 4: an app whose data archive would start its compose file as it was backed up, giving it
    // more than the catalog does, is listed with those settings and must be allowed before the
    // restore is offered; the request then allows exactly that file. One that cannot be restored at
    // all says why, and holds the restore until it is left out.
    it("lists what an app's data archive would start, and allows exactly that file once the owner says so", async () => {
      const hash = "c".repeat(64);
      const powerful = { verbatim: true, reason: "edited", findings: [{ service: "immich", setting: "privileged", value: "true", detail: "runs privileged: every device and capability, no confinement - root on this server", system: true }, { service: "immich", setting: "volumes", value: "/:/host", detail: "mounts / (the whole server) from the server at /host", system: true }], refusals: [], sha256: hash, sameAsRunning: false, needsAllow: true };
      const reviewed = { ...described, apps: [{ ...described.apps[0], compose: powerful }, described.apps[1]] };
      const { bodies } = mockFetch({ extra: (url) => {
        if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: sources });
        if (url.endsWith("/operations/host.snapshot.describe/run")) return json({ result: reviewed });
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      fireEvent.click(await screen.findByRole("button", { name: /^Restore from the snapshot of/ }));
      const sheet = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      expect(await within(sheet).findByText("immich's compose file would start exactly as it was backed up")).toBeTruthy();
      expect(within(sheet).getByText(/mounts \/ \(the whole server\) from the server at \/host/)).toBeTruthy();
      expect(within(sheet).getAllByText("reaches the server")).toHaveLength(2);
      const go = within(sheet).getByRole("button", { name: "Restore 1 app" }) as HTMLButtonElement;
      expect(go.disabled).toBe(true);
      // Without its data, nothing is started from the archive, and nothing needs allowing.
      fireEvent.click(within(sheet).getByLabelText(/^Restore each app's data after installing it/));
      expect(within(sheet).queryByText("immich's compose file would start exactly as it was backed up")).toBeNull();
      expect(go.disabled).toBe(false);
      fireEvent.click(within(sheet).getByLabelText(/^Restore each app's data after installing it/));
      fireEvent.click(within(sheet).getByLabelText("Start immich with these settings"));
      expect(go.disabled).toBe(false);
      fireEvent.click(go);
      expect(await screen.findByText("High risk")).toBeTruthy();
      expect(JSON.parse(bodies["host.snapshot.restore"] ?? "{}")).toEqual({ parameters: { source: "local", artifact: "machine-snapshot-a.tar.gz", apps: ["immich"], restoreData: true, allowCompose: { immich: hash } } });
    });

    it("holds the restore of an app that cannot be restored from its data until it is left out", async () => {
      const refused = { verbatim: true, reason: "edited", findings: [], refusals: ["Media folder is set to \"/etc\", which points at a protected system location"], sha256: null, sameAsRunning: false, needsAllow: false };
      const reviewed = { ...described, apps: [{ ...described.apps[0], compose: refused }, described.apps[1]] };
      const { bodies } = mockFetch({ extra: (url) => {
        if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: sources });
        if (url.endsWith("/operations/host.snapshot.describe/run")) return json({ result: reviewed });
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      fireEvent.click(await screen.findByRole("button", { name: /^Restore from the snapshot of/ }));
      const sheet = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      expect(await within(sheet).findByText("immich cannot be restored from this snapshot's data; leave it out")).toBeTruthy();
      expect(within(sheet).getByText(/points at a protected system location/)).toBeTruthy();
      expect((within(sheet).getByRole("button", { name: "Restore 1 app" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(within(sheet).getByLabelText("Restore immich"));
      fireEvent.click(within(sheet).getByLabelText("Restore jellyfin"));
      fireEvent.click(within(sheet).getByRole("button", { name: "Restore 1 app" }));
      await waitFor(() => expect(JSON.parse(bodies["host.snapshot.restore"] ?? "{}")).toEqual({ parameters: { source: "local", artifact: "machine-snapshot-a.tar.gz", apps: ["jellyfin"], restoreData: true } }));
    });

    it("says where each app's data archive was found", async () => {
      const placed = { ...described, apps: [
        { id: "immich", installed: true, newestBackup: "x", dataAvailable: true, dataLocation: "local" },
        { id: "jellyfin", installed: true, newestBackup: "x", dataAvailable: true, dataLocation: "mirror" },
        { id: "vaultwarden", installed: true, newestBackup: "x", dataAvailable: true, dataLocation: "drive" },
      ] };
      mockFetch({ extra: (url) => {
        if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: sources });
        if (url.endsWith("/operations/host.snapshot.discover/inspect")) return json({ result: { locations: [], unanswered: [] } });
        if (url.endsWith("/operations/host.snapshot.describe/run")) return json({ result: placed });
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      fireEvent.click(await screen.findByRole("button", { name: /^Restore from the snapshot of/ }));
      const sheet = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      expect(await within(sheet).findByText("vaultwarden")).toBeTruthy();
      expect(within(sheet).getByText("local")).toBeTruthy();
      expect(within(sheet).getByText("on backup drive")).toBeTruthy();
      expect(within(sheet).getByText("on the snapshot's drive")).toBeTruthy();
    });

    // R5B4-4: the snapshot's own archive gone, a restore uses an older one it lists, and says so in
    // its job; the sheet said "newest data archive" and showed the same green chip either way.
    it("says when an app's data would come from an older archive than the snapshot names", async () => {
      const older = { ...described, apps: [
        { id: "immich", installed: true, newestBackup: "20260816T030000Z.tar.gz", dataAvailable: true, dataLocation: "local", dataArchive: "20260815T030000Z.tar.gz" },
        { id: "jellyfin", installed: true, newestBackup: "20260816T030000Z.tar.gz", dataAvailable: true, dataLocation: "local", dataArchive: "20260816T030000Z.tar.gz" },
      ] };
      mockFetch({ extra: (url) => {
        if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: sources });
        if (url.endsWith("/operations/host.snapshot.discover/inspect")) return json({ result: { locations: [], unanswered: [] } });
        if (url.endsWith("/operations/host.snapshot.describe/run")) return json({ result: older });
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      fireEvent.click(await screen.findByRole("button", { name: /^Restore from the snapshot of/ }));
      const sheet = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      await within(sheet).findByText("immich");
      const chip = within(sheet).getByText(/^older copy, /);
      expect(chip.textContent).toContain(new Date("2026-08-15T03:00:00Z").toLocaleDateString());
      expect(chip.closest("[data-status]")?.getAttribute("data-status")).toBe("warning");
      expect(within(sheet).getAllByText(/^older copy, /)).toHaveLength(1);
      expect(within(sheet).queryByText(/newest data archive/)).toBeNull();
    });

    it("never shows one snapshot's apps in another's sheet when the first answers late", async () => {
      // A slow answer for the snapshot opened first used to land in the sheet of the one opened
      // next: B's sheet listed A's apps, and restoring staged B's artifact with A's app list.
      const two = { ...sources, sources: [{ ...sources.sources[0], snapshots: [
        { artifact: "machine-snapshot-a.tar.gz", sizeBytes: 41 * 1024 ** 2, createdAt: daysAgo(2), checksumSha256: null, apps: 1 },
        { artifact: "machine-snapshot-b.tar.gz", sizeBytes: 42 * 1024 ** 2, createdAt: daysAgo(1), checksumSha256: null, apps: 1 },
      ] }] };
      const describedA = { ...described, artifact: "machine-snapshot-a.tar.gz", apps: [{ id: "immich", installed: true, newestBackup: null, dataAvailable: false, dataLocation: null }], vms: null };
      const describedB = { ...described, artifact: "machine-snapshot-b.tar.gz", apps: [{ id: "vaultwarden", installed: true, newestBackup: null, dataAvailable: false, dataLocation: null }], vms: null };
      let answerA: (response: Response) => void = () => undefined;
      const { bodies } = mockFetch({ extra: (url, init) => {
        if (url.endsWith("/operations/host.snapshot.sources/inspect")) return json({ result: two });
        if (url.endsWith("/operations/host.snapshot.describe/run")) {
          if (String(init?.body).includes("snapshot-b")) return json({ result: describedB });
          return new Promise<Response>((resolve) => { answerA = resolve; }) as unknown as Response;
        }
        return null;
      } });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      // Newest first: B, then A.
      const [snapshotB, snapshotA] = await screen.findAllByRole("button", { name: /^Restore from the snapshot of/ });
      fireEvent.click(snapshotA);
      fireEvent.click(within(await screen.findByRole("dialog", { name: /^Snapshot of/ })).getByRole("button", { name: "Cancel" }));
      fireEvent.click(snapshotB);
      const sheet = await screen.findByRole("dialog", { name: /^Snapshot of/ });
      expect(await within(sheet).findByText("vaultwarden")).toBeTruthy();
      answerA(json({ result: describedA }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(within(sheet).queryByText("immich")).toBeNull();
      fireEvent.click(within(sheet).getByRole("button", { name: "Restore 1 app" }));
      await waitFor(() => expect(JSON.parse(bodies["host.snapshot.restore"] ?? "{}")).toEqual({ parameters: { source: "local", artifact: "machine-snapshot-b.tar.gz", apps: ["vaultwarden"], restoreData: true } }));
    });

    it("shows what a restore staged for review, and discards it", async () => {
      const restores = [{ name: "20260825T140000Z", stagedAt: "/var/lib/boxpilot/snapshots/restored/20260825T140000Z", files: [{ path: "system/fstab", area: "system", sizeBytes: 640, content: "UUID=1a2b / ext4 defaults 0 1\n" }, { path: "controller/boxpilot.sqlite3", area: "controller", sizeBytes: 845_000, content: null }] }];
      const { bodies } = mockFetch({ extra: (url) => (url.endsWith("/operations/host.snapshot.restores/inspect") ? json({ result: { restores } }) : null) });
      render(<BackupsPage csrfToken="csrf-token" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      expect(screen.getByText("System configuration")).toBeTruthy();
      expect(screen.getByText("The old BoxPilot database")).toBeTruthy();
      expect(screen.getByText(/Not shown here/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /^Discard what the restore of/ }));
      await waitFor(() => expect(JSON.parse(bodies["host.snapshot.restores.discard"] ?? "{}")).toEqual({ parameters: { name: "20260825T140000Z" } }));
    });

    it("tells a viewer restoring is for an operator or the owner, without reading the snapshots", async () => {
      const { fetchMock } = mockFetch();
      render(<BackupsPage csrfToken="csrf-token" role="viewer" />);
      await screen.findByRole("tab", { name: /^Restore/ });
      openTab(/^Restore/);
      expect(screen.getByText("Restoring needs an operator or the owner")).toBeTruthy();
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("host.snapshot.sources"))).toBe(false);
    });
  });
});

describe("Backups → Policy (M20.1)", () => {
  it("lays the whole policy out in one table, and says an unread schedule list as not read", async () => {
    mockFetch({ apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 3, newestAt: daysAgo(0.5) }], extra: (url) => (url.endsWith("/operations/app.backup.protection/inspect") ? json({ result: { available: true, keepPerApp: 5, apps: [{ id: "vaultwarden", name: "Vaultwarden", protectable: true, backups: 3, newestAt: daysAgo(0.5) }] } }) : null) });
    render(<BackupsPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("tab", { name: /^Policy/ }));
    const table = await screen.findByRole("table", { name: /how many are kept/ });
    const rowOf = (name: string) => within(table).getByText(name).closest("tr")!;
    expect(rowOf("Each app's data").textContent).toContain("the newest 5 of each app");
    expect(rowOf("Each app's data").textContent).toContain("for 1 of 1 apps");
    expect(rowOf("BoxPilot's database").textContent).toContain("not scheduled");
    expect(rowOf("Copy to the backup drive").textContent).toContain("/mnt/boxpilot/backup/boxpilot-local-mirror");
    expect(rowOf("Copy to the cloud").textContent).toContain("not set up");
    cleanup();
    mockFetch({ extra: (url, init) => (url.endsWith("/api/v1/schedules") && init?.method !== "POST" ? json({ error: "no" }, 500) : null) });
    render(<BackupsPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("tab", { name: /^Policy/ }));
    const unread = await screen.findByRole("table", { name: /how many are kept/ });
    expect(within(unread).getByText("BoxPilot's database").closest("tr")!.textContent).toContain("not read");
    expect(within(unread).queryByText("not scheduled")).toBeNull();
  });
});

describe("Backups → Restore: applying a restore's settings with a way back (M64)", () => {
  const restores = [{ name: "20260825T140000Z", stagedAt: "/x", files: [
    { path: "system/netplan/50-cloud-init.yaml", area: "system", sizeBytes: 64, content: "network:\n  version: 2\n" },
    { path: "system/ufw/user.rules", area: "system", sizeBytes: 64, content: "*filter\nCOMMIT\n" },
    { path: "system/fstab", area: "system", sizeBytes: 64, content: "UUID=1 / ext4 defaults 0 1\n" },
  ] }];

  it("offers the network settings, the firewall rules or both to the owner, and stages the one chosen", async () => {
    const { bodies } = mockFetch({ extra: (url) => (url.endsWith("/operations/host.snapshot.restores/inspect") ? json({ result: { restores, pending: null } }) : null) });
    render(<SessionProvider value={{ elevatedUntil: null, accountId: "o1" }}><BackupsPage csrfToken="csrf-token" /></SessionProvider>);
    await screen.findByRole("tab", { name: /^Restore/ });
    openTab(/^Restore/);
    expect(await screen.findByRole("button", { name: /^Apply both from the restore of/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Apply the network settings from the restore of/ }));
    await waitFor(() => expect(JSON.parse(bodies["host.snapshot.restores.apply"] ?? "{}")).toEqual({ parameters: { name: "20260825T140000Z", network: true, firewall: false } }));
  });

  it("is not offered to an operator, whose tier stops short of it", async () => {
    mockFetch({ extra: (url) => (url.endsWith("/operations/host.snapshot.restores/inspect") ? json({ result: { restores, pending: null } }) : null) });
    render(<BackupsPage csrfToken="csrf-token" role="operator" />);
    await screen.findByRole("tab", { name: /^Restore/ });
    openTab(/^Restore/);
    await screen.findByText("System configuration");
    expect(screen.queryByRole("button", { name: /^Apply/ })).toBeNull();
  });

  it("counts down to the way back while applied settings wait, and keeps them on request", async () => {
    const pending = { name: "20260825T140000Z", network: true, firewall: false, revertAt: new Date(Date.now() + 120_000).toISOString() };
    const { bodies } = mockFetch({ extra: (url) => (url.endsWith("/operations/host.snapshot.restores/inspect") ? json({ result: { restores, pending } }) : null) });
    render(<BackupsPage csrfToken="csrf-token" />);
    await screen.findByRole("tab", { name: /^Restore/ });
    openTab(/^Restore/);
    expect(await screen.findByText("Keep the applied network settings?")).toBeTruthy();
    expect(screen.getByText(/come back in 1[12]\d seconds/)).toBeTruthy();
    // Nothing else is applied while one change waits.
    expect(screen.queryByRole("button", { name: /^Apply both/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Keep these settings/ }));
    await waitFor(() => expect(JSON.parse(bodies["host.snapshot.restores.keep"] ?? "{}")).toEqual({ parameters: {} }));
  });
});
