import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The demo's world: the real service, root task and rules over a made-up account.
// @ts-expect-error -- untyped .mjs
import { demoSourceUpdates } from "../../../scripts/demo-audit.mjs";
// @ts-expect-error -- untyped .mjs
import { demoUpdateRun } from "../../../scripts/demo-update-window.mjs";
// @ts-expect-error -- untyped .mjs
import { describeSources } from "../../../server/source-updates.mjs";
import type { OverviewGroup, OverviewReport, OverviewRow, RunStatus } from "./everything";
import UpdatesPage from "./UpdatesPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); window.localStorage.clear(); window.history.replaceState(null, "", "/"); });

const now = new Date("2026-12-30T14:10:00.000Z");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const row = (more: Partial<OverviewRow>): OverviewRow => ({ id: "x", kind: "app", name: "X", installed: "1.0", newest: "1.1", state: "behind", reason: null, security: false, next: { by: "you", when: null, only: null }, open: { view: "catalog", app: "x" }, ...more });
const server = [
  row({ id: "packages", kind: "packages", name: "Ubuntu packages", installed: null, newest: null, waiting: 2, securityCount: 1, names: ["curl", "htop"], move: { operationId: "apt.upgrade", parameters: { packages: ["curl", "htop"] } }, open: { view: "updates", tab: "packages" } }),
  row({ id: "boxpilot", kind: "boxpilot", name: "BoxPilot", installed: "1.271.0", newest: "1.272.0", move: { operationId: "system.update", parameters: { tag: "v1.272.0" } }, open: { view: "system", tab: "updates" } }),
  row({ id: "app:photos", name: "Photos", step: "patch", move: { operationId: "app.update", parameters: { id: "photos", checkpoint: true, image: "photos:1.1" } } }),
  row({ id: "app:wiki", name: "Wiki", installed: "3.2", newest: "4.0", step: "major", move: { operationId: "app.update", parameters: { id: "wiki", checkpoint: true, image: "wiki:4.0" } } }),
  row({ id: "app:own", name: "Own", move: null }),
];
const nothing: RunStatus = { server: null, repositories: null };

async function reportOf({ writer = true, deployer = writer, rows = server }: { writer?: boolean; deployer?: boolean; rows?: OverviewRow[] } = {}): Promise<OverviewReport> {
  const { groups, connect } = describeSources(await (await demoSourceUpdates({ now, writer, deployer })).look(), now) as { groups: OverviewGroup[]; connect: Array<"github" | "cloudflare"> };
  const all = [{ id: "server", title: "This server", rows }, ...groups];
  const flat = all.flatMap((group) => group.rows);
  const of = (state: OverviewRow["state"]) => flat.filter((entry) => entry.state === state).length;
  return { groups: all, counts: { behind: of("behind"), held: of("held"), unknown: of("unknown"), current: of("current"), total: flat.length, security: 0 }, catalog: { version: "1.271.0" }, read: { lists: null, boxpilot: null, node: null }, generatedAt: now.toISOString(), connect, writer, deployer };
}
function serve(report: OverviewReport, { run = nothing, answer = () => json({ ...nothing, started: true, problems: [] }, 202) }: { run?: RunStatus | (() => RunStatus); answer?: () => Response } = {}) {
  const sent: Array<{ url: string; method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    sent.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.startsWith("/api/v1/updates/overview")) return json(report);
    if (url.startsWith("/api/v1/updates/run")) return init?.method === "POST" ? answer() : json(typeof run === "function" ? run() : run);
    return json({ error: "no" }, 500);
  }));
  return sent;
}
const posted = (sent: ReturnType<typeof serve>) => sent.filter((entry) => entry.method === "POST" && entry.url === "/api/v1/updates/run").map((entry) => entry.body);
const press = async (name: string | RegExp) => { const button = await screen.findByRole("button", { name }); await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false)); fireEvent.click(button); };
const sheetNamed = async (name: string | RegExp) => within(await screen.findByRole("dialog", { name }));

describe("Update everything", () => {
  it("lists all that waits, leaves the larger steps unticked, and sends what is ticked", async () => {
    const sent = serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Update everything");
    const sheet = await sheetNamed(/Update everything/);
    const box = (name: RegExp) => sheet.getByRole<HTMLInputElement>("checkbox", { name });
    expect([box(/^Ubuntu packages/).checked, box(/^Photos/).checked, box(/^express/).checked]).toEqual([true, true, true]);
    // A major version and a repository nothing looks in are offered, not chosen.
    expect([box(/^Wiki/).checked, box(/^vite/).checked]).toEqual([false, false]);
    expect(sheet.queryByRole("checkbox", { name: /^Own/ })).toBeNull();
    expect(sheet.queryByRole("checkbox", { name: /^BoxPilot/ })).toBeNull();
    expect(sheet.getByText(/shop\.example is built from it/)).toBeTruthy();
    fireEvent.click(box(/^vite/));
    fireEvent.click(box(/^Photos/));
    fireEvent.click(sheet.getByRole("button", { name: /^Update \d+$/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posted(sent)).toEqual([{
      rows: ["packages"], setup: [], sites: [expect.stringContaining("status-page")],
      updates: expect.arrayContaining([{ repository: "example-org/web-shop", number: 41, unchecked: false }, { repository: "example-org/web-shop", number: 42, unchecked: false }]),
    }]);
  });

  it("names the helper container that moves when an app's own version stays", async () => {
    const cloud = row({ id: "app:cloud", name: "Cloud", installed: "31.0.1", newest: "31.0.1", step: "patch", parts: [{ name: "cache", from: "9.1.1", to: "9.1.5" }], reason: "An update of its cache waits", move: { operationId: "app.update", parameters: { id: "cloud", checkpoint: true, image: "cloud:31.0.1" } } });
    serve(await reportOf({ rows: [cloud] }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Update everything");
    const sheet = await sheetNamed(/Update everything/);
    expect(sheet.getByRole("checkbox", { name: /^Cloud cache 9\.1\.1 to 9\.1\.5/ })).toBeTruthy();
    expect(sheet.getByText(/then updates its cache/)).toBeTruthy();
    expect(sheet.queryByText(/31\.0\.1/)).toBeNull();
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await press("Update Cloud");
    expect(await screen.findByRole("dialog", { name: "Update Cloud's cache" })).toBeTruthy();
  });

  it("stays open and says why when nothing was started", async () => {
    serve(await reportOf(), { answer: () => json({ error: "Approvals ask for a second person", code: "run_refused" }, 409) });
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Update everything");
    fireEvent.click((await sheetNamed(/Update everything/)).getByRole("button", { name: /^Update \d+$/ }));
    expect(await screen.findByText("Approvals ask for a second person.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Approvals" })).toBeTruthy();
  });

  it("starts BoxPilot's own update in its password dialog, for the release it showed", async () => {
    const sent = serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Update everything");
    fireEvent.click((await sheetNamed(/Update everything/)).getByRole("button", { name: "Update BoxPilot" }));
    expect(await screen.findByRole("dialog", { name: /Update BoxPilot to 1\.272\.0/ })).toBeTruthy();
    await waitFor(() => expect(sent.find((entry) => entry.url === "/api/v1/operations/system.update/jobs")?.body).toMatchObject({ parameters: { tag: "v1.272.0" } }));
    expect(posted(sent)).toEqual([]);
  });

  it("is the owner's alone; an operator updates a row", async () => {
    const sent = serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" role="operator" />);
    expect(await screen.findByRole("button", { name: "Update Photos" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update everything" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update BoxPilot" })).toBeNull();
    expect(sent.some((entry) => entry.url.startsWith("/api/v1/updates/run"))).toBe(false);
  });

  it("gives a viewer no button that updates", async () => {
    // The server leaves the repositories and websites out of anybody's answer but the owner's.
    const all = await reportOf();
    serve({ ...all, groups: all.groups.slice(0, 1), connect: undefined, writer: undefined });
    render(<UpdatesPage csrfToken="csrf-token" role="viewer" />);
    await screen.findByRole("button", { name: "Photos" });
    expect(document.querySelectorAll("button[data-risk]").length).toBe(0);
  });
});

describe("the repositories and websites", () => {
  it("open the sheet for one repository, from its row and from the website built from it", async () => {
    serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    for (const name of ["Update example-org/web-shop", "Update shop.example"]) {
      await press(name);
      const sheet = await sheetNamed(/Update example-org\/web-shop/);
      expect(sheet.getByRole("checkbox", { name: /^express/ })).toBeTruthy();
      expect(sheet.queryByRole("checkbox", { name: /^Photos/ })).toBeNull();
      fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    }
  });

  it("have Dependabot look in one press more", async () => {
    const sent = serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Have Dependabot look: example-org/home-scripts");
    fireEvent.click((await sheetNamed(/home-scripts/)).getByRole("button", { name: "Update 1" }));
    await waitFor(() => expect(posted(sent)).toEqual([{ rows: [], updates: [], setup: ["example-org/home-scripts"], sites: [] }]));
  });

  it("deploy the newest commit of a website that is behind it, and ask for Cloudflare's token first", async () => {
    const sent = serve(await reportOf());
    const page = render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Deploy status.example");
    const sheet = await sheetNamed(/Deploy status\.example/);
    expect(sheet.getByText("Cloudflare builds and deploys it.")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Deploy 1" }));
    await waitFor(() => expect(posted(sent)).toEqual([{ rows: [], updates: [], setup: [], sites: [expect.stringContaining("status-page")] }]));
    page.unmount();
    serve(await reportOf({ deployer: false }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Deploy status.example");
    fireEvent.click((await sheetNamed(/Deploy status\.example/)).getByRole("button", { name: "Add a token" }));
    const token = await sheetNamed(/Let BoxPilot deploy your websites/);
    const link = new URL(token.getByRole("link", { name: "Cloudflare's new token page" }).getAttribute("href")!);
    expect(link.origin + link.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(JSON.parse(link.searchParams.get("permissionGroupKeys")!)).toContainEqual({ key: "page", type: "edit" });
    expect(token.getByText("Account · Workers Builds Configuration · Edit")).toBeTruthy();
    fireEvent.change(token.getByLabelText("Token"), { target: { value: `github_pat_${"a".repeat(40)}` } });
    expect(token.getByText(/This is a GitHub token/)).toBeTruthy();
    fireEvent.change(token.getByLabelText("Token"), { target: { value: "c".repeat(40) } });
    fireEvent.click(token.getByRole("button", { name: /Check and save/ }));
    expect(await screen.findByRole("dialog", { name: /Save the Cloudflare token/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain("c".repeat(40));
  });

  it("connect a website to its repository only after it was chosen, with the script that would no longer run", async () => {
    const sent = serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Connect photos.shop.example to its repository");
    const sheet = await sheetNamed(/Build photos\.shop\.example from its repository/);
    const connect = sheet.getByRole("button", { name: /^Connect/ });
    expect(connect.hasAttribute("disabled")).toBe(true);
    expect(sheet.getByText("scripts/deploy.sh")).toBeTruthy();
    fireEvent.click(sheet.getByRole("checkbox", { name: /^photos\.shop\.example/ }));
    fireEvent.click(connect);
    expect(await screen.findByRole("dialog", { name: /Have Cloudflare build photos\.shop\.example/ })).toBeTruthy();
    await waitFor(() => expect(sent.find((entry) => entry.url === "/api/v1/operations/website.builds.connect/jobs")?.body).toMatchObject({ parameters: { sites: [{ site: expect.stringContaining("photo-wall"), repository: "example-org/photo-wall", folder: "" }] } }));
  });

  it("turn on security updates with a token used once, or on GitHub without one", async () => {
    const sent = serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Turn on security updates: example-org/photo-wall");
    const sheet = await sheetNamed(/Turn on security updates/);
    expect(sheet.getByRole("link", { name: "GitHub's security settings" }).getAttribute("href")).toBe("https://github.com/settings/security_analysis");
    const link = new URL(sheet.getByRole("link", { name: "GitHub's new token page" }).getAttribute("href")!);
    expect(Object.fromEntries(link.searchParams)).toMatchObject({ administration: "write", expires_in: "1" });
    expect(link.searchParams.get("name")!.length).toBeLessThanOrEqual(40);
    fireEvent.change(sheet.getByLabelText("Token for this one time"), { target: { value: `github_pat_${"b".repeat(40)}` } });
    fireEvent.click(sheet.getByRole("button", { name: "Turn on in 1 repository" }));
    expect(await screen.findByRole("dialog", { name: /Turn on security updates in example-org\/photo-wall/ })).toBeTruthy();
    await waitFor(() => expect(sent.find((entry) => entry.url === "/api/v1/operations/repository.security.enable/jobs")?.body).toMatchObject({ parameters: { repositories: ["example-org/photo-wall"] } }));
    expect(document.body.textContent).not.toContain("b".repeat(40));
  });

  it("list the alerts by package, since one update fixes all of its own", async () => {
    serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    const wall = (await screen.findByRole("button", { name: "Turn on security updates: example-org/photo-wall" })).closest("tr")!;
    expect(wall.textContent).toContain("6 security alerts in 2 packages");
    expect(within(wall).getByRole("link", { name: "Alerts about tar in example-org/photo-wall" }).closest("li")!.textContent).toBe("tar 5 alerts, the worst high, fixed in 7.5.3, package-lock.json");
    expect(within(wall).getByRole("link", { name: "Alerts about tar in example-org/photo-wall" }).getAttribute("href")).toBe("https://github.com/example-org/photo-wall/security/dependabot?q=is%3Aopen%20package%3Atar");
    expect(wall.textContent).toContain("undici 1 alert, medium, fixed in 6.23.0, used for development only");
  });

  it("say what each security alert needs, with the page for it", async () => {
    serve(await reportOf());
    render(<UpdatesPage csrfToken="csrf-token" />);
    const shop = (await screen.findByRole("button", { name: "Update example-org/web-shop" })).closest("tr")!;
    expect(shop.textContent).toContain("1 fixed by the updates below");
    fireEvent.click(within(shop).getByRole("button", { name: "Turn on security updates in example-org/web-shop" }));
    expect(await screen.findByRole("dialog", { name: /Turn on security updates/ })).toBeTruthy();
    expect(shop.textContent).toContain("fixed in 0.7.0");
  });

  it("ask for the token first, with a link that fills GitHub's form in", async () => {
    serve(await reportOf({ writer: false }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    await press("Update example-org/web-shop");
    const sheet = await sheetNamed(/Update example-org\/web-shop/);
    expect(sheet.queryByRole("checkbox")).toBeNull();
    fireEvent.click(sheet.getByRole("button", { name: "Add a token" }));
    const token = await sheetNamed(/Let BoxPilot update your repositories/);
    const link = new URL(token.getByRole("link", { name: "GitHub's new token page" }).getAttribute("href")!);
    expect(Object.fromEntries(link.searchParams)).toMatchObject({ contents: "write", pull_requests: "write", actions: "write", workflows: "write", expires_in: "366" });
    expect(link.searchParams.get("name")!.length).toBeLessThanOrEqual(40);
    const save = token.getByRole("button", { name: /Check and save/ });
    fireEvent.change(token.getByLabelText("Token"), { target: { value: `ghp_${"a".repeat(36)}` } });
    expect(token.getByText(/This is a classic token/)).toBeTruthy();
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.change(token.getByLabelText("Token"), { target: { value: ` github_pat_${"a".repeat(40)} ` } });
    fireEvent.click(save);
    expect(await screen.findByRole("dialog", { name: /Save the GitHub token/ })).toBeTruthy();
    // The dialog shows what it does, never the token.
    expect(document.body.textContent).not.toContain("a".repeat(40));
  });
});

describe("the run", () => {
  it("shows what is installed now, stops on request, and reads the list again when one is over", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now });
    let run = demoUpdateRun({ world: "trouble", now }) as RunStatus;
    const sent = serve(await reportOf(), { run: () => run, answer: () => json({ ...run, server: { ...run.server!, stopping: true } }) });
    render(<UpdatesPage csrfToken="csrf-token" />);
    const list = await screen.findByRole("list", { name: "Updating now" });
    expect(within(list).getByText("Installing now").closest("li")!.textContent).toContain("Jellyfin");
    expect(within(list).getByText("Waiting").closest("li")!.textContent).toContain("Paperless");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(sent.some((entry) => entry.url === "/api/v1/updates/run/stop")).toBe(true));
    const reads = sent.filter((entry) => entry.url.startsWith("/api/v1/updates/overview")).length;
    run = { ...run, server: { ...run.server!, running: null, closedAt: now.toISOString(), done: [...run.server!.done, { ...run.server!.running!, result: "failed", reason: "Jellyfin did not become healthy", at: now.toISOString() }] } };
    await vi.advanceTimersByTimeAsync(4_100);
    expect((await screen.findByText("Jellyfin did not become healthy")).closest("li")!.textContent).toContain("Did not hold");
    await waitFor(() => expect(sent.filter((entry) => entry.url.startsWith("/api/v1/updates/overview")).length).toBeGreaterThan(reads));
    const asked = sent.filter((entry) => entry.url === "/api/v1/updates/run").length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent.filter((entry) => entry.url === "/api/v1/updates/run").length).toBe(asked);
  });

  it("keeps the last result, with the failed check and a way to skip the version, until it is hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now });
    const sent = serve(await reportOf(), { run: demoUpdateRun({ now }) as RunStatus, answer: () => json({ ...demoUpdateRun({ now }), started: true, problems: [] }, 202) });
    render(<UpdatesPage csrfToken="csrf-token" />);
    const list = await screen.findByRole("list", { name: "Last update" });
    const [failed, notItsFault] = within(list).getAllByText("Checks fail").map((chip) => chip.closest("li")!);
    expect(within(failed).getByRole("link", { name: "See the failed check: example-org/web-shop" }).getAttribute("href")).toContain("/actions/runs/");
    expect(within(failed).getByText(/config\.build\.rollupOptions is no longer read/)).toBeTruthy();
    expect(within(failed).getByRole("button", { name: /^Copy for a coding agent/ })).toBeTruthy();
    expect(within(failed).queryByRole("button", { name: /anyway/ })).toBeNull();
    // It fails without the update too, so it may be merged past the check.
    fireEvent.click(within(notItsFault).getByRole("button", { name: "Merge marked 17.0.1 to 17.0.2 in example-org/recipes anyway" }));
    await waitFor(() => expect(posted(sent)).toEqual([{ rows: [], updates: [{ repository: "example-org/recipes", number: 18, anyway: true }], setup: [], sites: [] }]));
    expect(within(list).getByText("Deployed").closest("li")!.textContent).toContain("recipes.example");
    fireEvent.click(within(failed).getByRole("button", { name: /^Skip vite/ }));
    expect(await screen.findByRole("dialog", { name: /Skip vite 8\.0\.0/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("list", { name: "Last update" })).toBeNull();
  });
});
