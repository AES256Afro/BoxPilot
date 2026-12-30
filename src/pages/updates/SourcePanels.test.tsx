import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The demo's world: the real service, root task and rules over a made-up account.
// @ts-expect-error -- untyped .mjs
import { demoSourceUpdates } from "../../../scripts/demo-audit.mjs";
// @ts-expect-error -- untyped .mjs
import { describeSources } from "../../../server/source-updates.mjs";
import { openViewEvent } from "../../activityEvents";
import type { OverviewGroup, OverviewReport, OverviewRow } from "./everything";
import UpdatesPage from "./UpdatesPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); window.history.replaceState(null, "", "/"); });

const now = new Date("2026-12-23T14:10:00.000Z");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function world(name: "default" | "fresh" | "trouble" = "default") {
  const service = await demoSourceUpdates({ world: name, now });
  const { groups, connect, running } = describeSources(await service.look(), now) as { groups: OverviewGroup[]; connect: Array<"github" | "cloudflare">; running: boolean };
  return { service, report: reportOf(groups, { connect, running }) };
}
function reportOf(groups: OverviewGroup[], more: Partial<OverviewReport> = {}): OverviewReport {
  const rows = groups.flatMap((group) => group.rows);
  const of = (state: OverviewRow["state"]) => rows.filter((row) => row.state === state).length;
  return { groups, counts: { behind: of("behind"), held: of("held"), unknown: of("unknown"), current: of("current"), total: rows.length, security: rows.filter((row) => row.state === "behind" && row.security).length }, catalog: { version: "1.271.0" }, read: { lists: null, boxpilot: null, node: null }, generatedAt: now.toISOString(), ...more };
}
function serve(report: () => OverviewReport, service?: { setup: (name: string) => unknown; script: () => string }) {
  const sent: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    sent.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.startsWith("/api/v1/updates/overview")) return json(report());
    if (url.startsWith("/api/v1/account-audit/updates/setup")) return json({ setup: service!.setup(new URL(url, "http://box").searchParams.get("repository")!) });
    if (url === "/api/v1/account-audit/updates/script") return json({ script: service!.script() });
    if (url === "/api/v1/account-audit/updates/sites") return json({ saved: true });
    return json({ error: "no" }, 500);
  }));
  return sent;
}
const rowOf = async (name: string) => (await screen.findAllByRole("link", { name }))[0].closest("tr")!;

describe("the repositories under Everything", () => {
  it("say what waits, link to it on GitHub, and say which merge by themselves", async () => {
    const { report, service } = await world();
    serve(() => report, service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    const shop = await rowOf("example-org/web-shop");
    expect(within(shop).getByRole("link", { name: "2 updates in example-org/web-shop" }).getAttribute("href")).toBe("https://github.com/example-org/web-shop/pulls/app%2Fdependabot");
    expect(within(shop).getByRole("link", { name: "2 security alerts in example-org/web-shop" }).getAttribute("href")).toBe("https://github.com/example-org/web-shop/security/dependabot");
    expect(shop.textContent).toContain("Security update");
    expect(shop.textContent).toContain("vite 7.3.1 to 8.0.0, checks fail");
    expect((await rowOf("example-org/status-page")).textContent).toContain("By itself, once its checks pass");
    expect((await rowOf("example-org/home-scripts")).textContent).toContain("Nothing looks for new versions here");
    expect(screen.getByText("example-org/old-site", { selector: "li *" }).closest("li")?.textContent).toContain("archived");
  });

  it("show what one still needs, with the file and GitHub's page for it", async () => {
    const { report, service } = await world();
    serve(() => report, service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Setup: example-org/home-scripts" }));
    const sheet = within(await screen.findByRole("dialog", { name: /example-org\/home-scripts/ }));
    const add = await sheet.findByRole("link", { name: "Add the file on GitHub, already filled in" });
    expect(add.getAttribute("href")).toMatch(/^https:\/\/github\.com\/example-org\/home-scripts\/new\/main\?filename=\.github%2Fdependabot\.yml&value=/);
    expect(sheet.getByText(/package-ecosystem: pip/)).toBeTruthy();
    // No check has to pass there, so the workflow that merges is not offered.
    expect(sheet.queryByRole("link", { name: "Add the workflow on GitHub, already filled in" })).toBeNull();
    expect(sheet.getByText(/GitHub would merge what nothing tested/)).toBeTruthy();
    fireEvent.click(sheet.getAllByRole("button", { name: "Close" }).at(-1)!);
    fireEvent.click(screen.getByRole("button", { name: "Setup: example-org/web-shop" }));
    expect(await screen.findByRole("link", { name: "Add the workflow on GitHub, already filled in" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Edit the file on GitHub" }).getAttribute("href")).toBe("https://github.com/example-org/web-shop/edit/main/.github/dependabot.yml");
  });

  it("offer one script for all that nobody looks at, while BoxPilot has no token to do it", async () => {
    const { report, service } = await world();
    serve(() => report, service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Use a script instead" }));
    const sheet = within(await screen.findByRole("dialog"));
    expect(await sheet.findByText(/add 'example-org\/home-scripts' 'main'/)).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Save the script" })).toBeTruthy();
  });

  it("name what the token may not read, with the page to change it on", async () => {
    const { report } = await world("trouble");
    serve(() => report);
    render(<UpdatesPage csrfToken="csrf-token" />);
    const notice = (await screen.findByText("The GitHub token may not read everything")).closest(".ui-notice")!;
    expect(notice.textContent).toContain("Contents · Read");
    expect(notice.textContent).toContain("Actions · Read");
    expect(within(notice as HTMLElement).getByRole("link", { name: "GitHub's token page" }).getAttribute("href")).toBe("https://github.com/settings/personal-access-tokens");
  });

  it("fold a long list after its first rows", async () => {
    const { report } = await world();
    const row = report.groups[0].rows[0];
    const many = Array.from({ length: 30 }, (_, index) => ({ ...row, id: `repository:${index}`, name: `example-org/r${index}`, state: "behind" as const }));
    serve(() => reportOf([{ ...report.groups[0], rows: many }]));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await screen.findByText("Show 22 more")).closest("details")!.open).toBe(false);
  });
});

describe("the websites under Everything", () => {
  it("say what each is built from and what waits there, and save the owner's choice", async () => {
    const { report, service } = await world();
    const sent = serve(() => report, service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await rowOf("shop.example")).textContent).toContain("2 updates wait in its repository");
    expect((await rowOf("recipes.example")).textContent).toContain("Cloudflare says so");
    fireEvent.click(screen.getByRole("button", { name: "Choose its repository: blog.example" }));
    // One repository names its Worker, so it is filled in, with the file that does.
    const choice = await screen.findByLabelText<HTMLSelectElement>("Repository");
    expect(choice.value).toBe("example-org/notes#");
    expect(screen.getByText("Its Worker is named in README.md there.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Folder/), { target: { value: "/apps/blog/" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent.find((entry) => entry.method === "PUT")).toEqual({ url: "/api/v1/account-audit/updates/sites", method: "PUT", body: { sites: [{ site: expect.stringContaining("blog-api"), repository: "example-org/notes", folder: "apps/blog" }] } }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("choose the repositories of several at once, and send only what was changed", async () => {
    const { report, service } = await world();
    const [repositories, websites] = report.groups;
    const blog = websites.rows.find((row) => row.name === "blog.example")!;
    const others = ["one", "two"].map((name) => ({ ...blog, id: `site:${name}`, site: `worker:x:${name}`, name: `${name}.example`, suggested: [] }));
    const sent = serve(() => reportOf([repositories, { ...websites, rows: [...websites.rows, ...others] }]), service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText(/does not know which repositories 3 websites are built from\. It found a likely one for 1/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose them" }));
    fireEvent.change(await screen.findByLabelText("two.example"), { target: { value: "none" } });
    fireEvent.click(screen.getByRole("button", { name: "Save 2" }));
    await waitFor(() => expect(sent.find((entry) => entry.method === "PUT")?.body).toEqual({ sites: [{ site: blog.site, repository: "example-org/notes", folder: null }, { site: "worker:x:two", repository: "none", folder: null }] }));
  });

  it("say what to do about one that does not answer, and leave it out on request", async () => {
    const { report, service } = await world();
    const sent = serve(() => report, service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await rowOf("fair.example")).textContent).toContain("Nothing answers at this address (error 522)");
    fireEvent.click(screen.getByRole("button", { name: "What to do: fair.example" }));
    const sheet = within(await screen.findByRole("dialog", { name: /fair\.example/ }));
    expect(sheet.getByText(/found nothing behind this address/)).toBeTruthy();
    expect(sheet.getByRole("link", { name: "Pages project summer-fair at Cloudflare" }).getAttribute("href")).toMatch(/^https:\/\/dash\.cloudflare\.com\/[0-9a-f]{32}\/pages\/view\/summer-fair$/);
    fireEvent.click(sheet.getByRole("button", { name: "Leave it out" }));
    await waitFor(() => expect(sent.find((entry) => entry.method === "PUT")?.body).toEqual({ sites: [{ site: expect.stringContaining("summer-fair"), repository: "none", folder: null }] }));
    expect(screen.getByRole("link", { name: "parked.example" }).getAttribute("href")).toMatch(/\/parked\.example$/);
  });

  it("show why the last try from here did not work, with the page for it", async () => {
    const { report, service } = await world();
    const problem = { reason: "Cloudflare may not read example-org/photo-wall yet", page: "https://github.com/apps/cloudflare-workers-and-pages/installations/new" };
    serve(() => ({ ...report, groups: report.groups.map((group) => ({ ...group, rows: group.rows.map((row) => (row.name === "photos.shop.example" ? { ...row, problem } : row)) })) }), service);
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await rowOf("photos.shop.example")).textContent).toContain("Cloudflare may not read example-org/photo-wall yet");
    expect(screen.getByRole("link", { name: "Open the page for it: photos.shop.example" }).getAttribute("href")).toBe(problem.page);
  });
});

describe("before and while they are read", () => {
  it("offers the Audit's Setup when no token is saved, and says the verdict is about this server", async () => {
    const { report } = await world("fresh");
    serve(() => report);
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, listen);
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open the Audit's Setup" }));
    expect(opened).toEqual([{ view: "audit", options: { tab: "setup" } }]);
    expect(document.querySelector(".ui-page-header__verdict")?.textContent).toContain("This server is up to date");
    window.removeEventListener(openViewEvent, listen);
  });

  it("says a read is running and asks again until it is done", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { report } = await world();
    let running = true;
    const sent = serve(() => ({ ...report, running }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText(/Reading your repositories and websites/)).toBeTruthy();
    const reads = () => sent.filter((entry) => entry.url.startsWith("/api/v1/updates/overview")).length;
    expect(reads()).toBe(1);
    running = false;
    await vi.advanceTimersByTimeAsync(8_100);
    await waitFor(() => expect(screen.queryByText(/Reading your repositories and websites/)).toBeNull());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads()).toBe(2);
  });
});
