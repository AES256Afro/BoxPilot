import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openViewEvent } from "../../activityEvents";
import { overviewVerdict } from "./EverythingTab";
import type { OverviewReport, OverviewRow } from "./everything";
import UpdatesPage from "./UpdatesPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const row = (more: Partial<OverviewRow>): OverviewRow => ({ id: "x", kind: "app", name: "X", installed: "1.0", newest: "1.0", state: "current", reason: null, security: false, next: null, open: { view: "catalog", app: "x" }, ...more });
const rows = {
  packages: row({ id: "packages", kind: "packages", name: "Ubuntu packages", installed: null, newest: null, waiting: 4, securityCount: 1, elsewhere: 3, state: "behind", security: true, next: { by: "itself", when: "every night", only: "security" }, open: { view: "updates", tab: "packages" } }),
  node: row({ id: "node", kind: "node", role: "boxpilot", name: "Node.js 24", installed: "24.19.0", newest: "24.24.0", state: "behind", security: true, next: { by: "you", when: null, only: null }, open: { view: "updates", tab: "runtimes" } }),
  python: row({ id: "python3.12", kind: "python", name: "Python 3.12", state: "unknown", reason: "Ubuntu's package lists are more than a day old. Refresh them under Packages", open: { view: "updates", tab: "runtimes" } }),
  boxpilot: row({ id: "boxpilot", kind: "boxpilot", name: "BoxPilot", installed: "1.271.0", newest: "1.271.0", open: { view: "system", tab: "updates" } }),
  photos: row({ id: "app:photos", name: "Photos", installed: "2.4.0", newest: "2.5.0", state: "behind", next: { by: "itself", when: "daily at 04:00", only: null }, open: { view: "catalog", app: "photos" } }),
  dns: row({ id: "app:dns", name: "Dns", installed: "1", newest: "2", state: "held", reason: "You hold it at its version", open: { view: "catalog", app: "dns" } }),
  wiki: row({ id: "app:wiki", name: "Wiki", open: { view: "catalog", app: "wiki" } }),
};
function report(server = [rows.packages, rows.node, rows.python, rows.boxpilot], apps = [rows.photos, rows.dns, rows.wiki], more: Partial<OverviewReport> = {}): OverviewReport {
  const all = [...server, ...apps];
  const of = (state: OverviewRow["state"]) => all.filter((entry) => entry.state === state).length;
  return {
    groups: [{ id: "server", title: "This server", rows: server }, { id: "apps", title: "Apps", rows: apps, unwatched: [{ id: "mine", name: "Mine" }] }],
    counts: { behind: of("behind"), held: of("held"), unknown: of("unknown"), current: of("current"), total: all.length, security: all.filter((entry) => entry.state === "behind" && entry.security).length },
    catalog: { version: "1.271.0" }, read: { lists: "2026-12-23T13:30:00.000Z", boxpilot: "2026-12-23T14:00:00.000Z", node: "2026-12-23T14:00:00.000Z" }, generatedAt: "2026-12-23T14:10:00.000Z", ...more,
  };
}
function serve(answer: () => Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => { const url = input.toString(); calls.push(url); return url.startsWith("/api/v1/updates/overview") ? answer() : json({ error: "no" }, 500); }));
  return calls;
}
const rowOf = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!;
const verdict = () => document.querySelector(".ui-page-header__verdict");

describe("Updates, Everything", () => {
  it("opens first, says how much is behind, and what happens to each next", async () => {
    serve(() => json(report()));
    render(<UpdatesPage csrfToken="csrf-token" />);
    const packages = await rowOf("Ubuntu packages");
    expect(screen.getByRole("tab", { name: /Everything.*3 behind/ }).getAttribute("aria-selected")).toBe("true");
    expect(verdict()?.textContent).toContain("3 behind, 2 security updates");
    expect(document.querySelector(".ui-page-header__meta")?.textContent).toBe("3 behind · 1 held back · 1 not checked · 2 up to date");
    expect(screen.getByText("3 of 7")).toBeTruthy();
    expect(packages.textContent).toContain("4 waiting");
    expect(packages.textContent).toContain("3 more packages in the rows beside this one");
    expect(packages.textContent).toContain("The security ones by themselves, every night");
    expect((await rowOf("Photos")).textContent).toContain("By itself, daily at 04:00");
    expect(within(await rowOf("Dns")).getByText("You hold it at its version")).toBeTruthy();
    expect(within(await rowOf("Python 3.12")).getByText("Could not be checked").closest(".ui-chip")?.getAttribute("data-status")).toBe("unknown");
    // An app nobody compared is named, not counted.
    expect(screen.getByText(/Not compared, because BoxPilot knows only the version you saved/).textContent).toContain("Mine");
  });

  it("says when the newer app versions were read, and what an app waiting for BoxPilot needs", async () => {
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, listen);
    const waiting = row({ id: "app:notes", name: "Notes", installed: "1.0", newest: "2.0", state: "held", reason: "2.0 needs settings that come with an update of BoxPilot", needs: "boxpilot", open: { view: "catalog", app: "notes" } });
    const unsigned = row({ id: "app-versions", kind: "unread", name: "Newer app versions", installed: null, newest: null, state: "held", reason: "The published list is not signed", problemUrl: "https://example.test/signing", open: { view: "catalog" } });
    const base = report([rows.boxpilot], [waiting, unsigned]);
    serve(() => json({ ...base, read: { ...base.read, apps: "2026-12-23T13:40:00.000Z" } }));
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Update BoxPilot for Notes" }));
    window.removeEventListener(openViewEvent, listen);
    expect(opened).toEqual([{ view: "system", options: { tab: "updates" } }]);
    expect(screen.getByRole("link", { name: "How to sign the list" }).getAttribute("href")).toBe("https://example.test/signing");
    expect(screen.getByText(/the newer ones published since, read/).textContent).toContain("read 30 minutes ago");
  });

  it("folds what is up to date, and shows one state when its count is chosen", async () => {
    serve(() => json(report()));
    render(<UpdatesPage csrfToken="csrf-token" />);
    await rowOf("Photos");
    const folded = screen.getAllByText("Show 1 up to date")[1].closest("details")!;
    expect(folded.open).toBe(false);
    expect(within(folded).getByRole("button", { name: "Wiki", hidden: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Held back/ }));
    expect(screen.queryByRole("button", { name: "Photos" })).toBeNull();
    expect(screen.queryByRole("region", { name: "This server" })).toBeNull();
    expect(await rowOf("Dns")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Up to date/ }));
    expect(await rowOf("Wiki")).toBeTruthy();
    expect(await rowOf("BoxPilot")).toBeTruthy();
  });

  it("leads each row to the page that updates it", async () => {
    serve(() => json(report()));
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, listen);
    render(<UpdatesPage csrfToken="csrf-token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Photos" }));
    fireEvent.click(screen.getByRole("button", { name: "Change it in Apps: Dns" }));
    expect(opened).toEqual([{ view: "catalog", options: { app: "photos" } }, { view: "catalog", options: { app: "dns" } }]);
    // One of this page's own tabs opens in place, and is in the address.
    fireEvent.click(screen.getByRole("button", { name: "Update it in Runtimes: Node.js 24" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: /Runtimes/ }).getAttribute("aria-selected")).toBe("true"));
    expect(window.location.search).toBe("?tab=runtimes");
    window.removeEventListener(openViewEvent, listen);
  });

  it("is green only when every row was read", () => {
    expect(overviewVerdict(null, false)).toEqual({ status: "unknown", label: "Not read" });
    expect(overviewVerdict(report([rows.boxpilot], [rows.wiki]), false)).toEqual({ status: "good", label: "This server is up to date" });
    // The repositories and websites are part of "everything" only when they were read.
    expect(overviewVerdict(report([rows.boxpilot], [rows.wiki], { connect: ["github"] }), false).label).toBe("This server is up to date");
    expect(overviewVerdict(report([rows.boxpilot], [rows.wiki], { connect: [] }), false).label).toBe("Everything is up to date");
    expect(overviewVerdict(report([rows.boxpilot, rows.python], [rows.wiki]), false)).toEqual({ status: "unknown", label: "1 could not be checked" });
    expect(overviewVerdict(report([rows.boxpilot], [rows.dns]), false)).toEqual({ status: "neutral", label: "Nothing waiting, 1 held back" });
  });

  it("says when it could not be read, and reads it again anew", async () => {
    let fail = true;
    const calls = serve(() => (fail ? json({ error: "BoxPilot's admin service is not answering" }, 503) : json(report())));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("What is up to date could not be read")).toBeTruthy();
    expect(verdict()?.getAttribute("data-status")).toBe("unknown");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Check everything" }));
    await rowOf("Photos");
    expect(calls).toContain("/api/v1/updates/overview?refresh=1");
  });
});
