import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestRefresh } from "../../shell/refresh";
import TrafficPage, { comparedWords, countryName, countText } from "./TrafficPage";
// The real service builds what the page reads, from a made-up Cloudflare answer.
// @ts-expect-error -- untyped .mjs
import { createSiteTrafficService } from "../../../server/site-traffic.mjs";

/*
 * Site traffic over what the server really sends: the service's status() after one read of two
 * websites and a domain with none, one of them twice as busy as usual yesterday.
 */

const clock = Date.parse("2026-12-20T12:00:00.000Z");
const now = () => clock;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function days(count: number, visitorsOn: (index: number) => number) {
  return Array.from({ length: count }, (_, index) => {
    const people = visitorsOn(index);
    return [new Date(clock - (count - index) * 86_400_000).toISOString().slice(0, 10), people * 10, people * 4, people * 50_000, people * 20_000, people * 3, people, 2];
  });
}

async function statusAfterRead(answer: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>();
  const store = { getSetting: (key: string, fallback: unknown = null) => (values.has(key) ? structuredClone(values.get(key)) : fallback), setSetting: (key: string, value: unknown) => { values.set(key, structuredClone(value)); } };
  const zone = (id: string, name: string, rows: unknown[], extra: Record<string, unknown> = {}) => ({
    id, name, hosting: { kind: "server", label: "This server, through its tunnel" }, days: rows, hours: [["2026-12-20T11:00:00Z", 40, 90_000, 30_000, 12, 9]],
    countries: [{ country: "US", requests: 300, bytes: 9_000_000 }, { country: "DE", requests: 100, bytes: 1_000_000 }], statuses: [{ status: "200", requests: 380 }], browsers: [{ browser: "Chrome", pageViews: 90 }], paths: [{ path: "/.env", requests: 26, bytes: 25_000 }], ...extra,
  });
  const service = createSiteTrafficService({
    store,
    now: () => new Date(clock),
    helper: { request: async () => ({ startedAt: new Date(clock).toISOString(), finishedAt: new Date(clock).toISOString(), error: null, zones: [
      zone("a", "shop.example", days(30, (index) => (index === 29 ? 120 : 50))),
      zone("b", "blog.example", days(30, () => 8), { hosting: { kind: "cloudflare", label: "On Cloudflare (a Worker or a rule)" } }),
      zone("c", "mail-only.example", [], { hosting: { kind: "none", label: "No website at this name" }, hours: [] }),
    ], ...answer }) },
  });
  await service.run("owner");
  return service.status();
}

function mockFetch(status: unknown) {
  const sent: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    sent.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/v1/site-traffic") return json(status);
    if (url === "/api/v1/site-traffic/run") return json({ started: true }, 202);
    if (url === "/api/v1/site-traffic/settings") return json({ ...(status as { settings: object }).settings, ...(sent.at(-1)?.body as object) });
    return json({ error: "not in this test" }, 404);
  }));
  return sent;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Site traffic page", () => {
  it("lists the websites busiest first, says which was busier than usual, and hides domains with no website", async () => {
    mockFetch(await statusAfterRead());
    render(<TrafficPage csrfToken="csrf" now={now} />);
    expect((await screen.findByText("1 busier than usual")).closest(".ui-chip")?.getAttribute("data-status")).toBe("warning");
    const table = screen.getByRole("table", { name: "Every website's traffic, busiest first" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).queryByText(/\.example$/)?.textContent)).toEqual(["shop.example", "blog.example"]);
    expect(within(rows[0]).getByText("120 yesterday, usually 50 (2.4×)")).toBeTruthy();
    expect(within(rows[1]).getByText("On Cloudflare (a Worker or a rule)")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/show 1 domain with no website/));
    expect(within(table).getByText("mail-only.example")).toBeTruthy();
  });

  it("opens a site's countries, pages and answers", async () => {
    mockFetch(await statusAfterRead());
    render(<TrafficPage csrfToken="csrf" now={now} />);
    fireEvent.click(await screen.findByRole("button", { name: "Details for shop.example" }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText("United States")).toBeTruthy();
    expect(within(sheet).getByText("75% · 8.6 MiB")).toBeTruthy();
    expect(within(sheet).getByText("/.env", { selector: ".traffic-list code" })).toBeTruthy();
  });

  it("says how to give the token the permission it lacks, with the token page linked", async () => {
    mockFetch(await statusAfterRead({ zones: [], error: "Cloudflare did not accept this token while reading shop.example's traffic. This step needs Zone · Analytics · Read.", needsPermission: "Zone · Analytics · Read" }));
    render(<TrafficPage csrfToken="csrf" now={now} />);
    expect(await screen.findByText("The Cloudflare token cannot read traffic yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Cloudflare's API tokens page" }).getAttribute("href")).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(screen.getAllByText("Zone · Analytics · Read").length).toBeGreaterThan(0);
  });

  it("starts a read and saves the schedule", async () => {
    const sent = mockFetch(await statusAfterRead());
    render(<TrafficPage csrfToken="csrf" now={now} />);
    fireEvent.click(await screen.findByRole("button", { name: "Read now" }));
    await waitFor(() => expect(sent.some((call) => call.url === "/api/v1/site-traffic/run" && call.method === "POST")).toBe(true));
    fireEvent.click(screen.getByRole("switch", { name: /Read traffic on a schedule/ }));
    await waitFor(() => expect(sent.find((call) => call.url === "/api/v1/site-traffic/settings")?.body).toEqual({ enabled: false }));
  });

  it("shows how much of the last day was the owner's own, and saves their addresses", async () => {
    const status = await statusAfterRead();
    const withOwn = { ...status, totals: { ...status.totals, own: { requests: 30, bytes: 6000 } }, sites: status.sites.map((site: { name: string }) => ({ ...site, own: site.name === "shop.example" ? { requests: 30, bytes: 6000 } : { requests: 0, bytes: 0 } })) };
    const sent = mockFetch(withOwn);
    render(<TrafficPage csrfToken="csrf" now={now} />);
    const table = await screen.findByRole("table", { name: "Every website's traffic, busiest first" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(within(rows[0]).getByText("30 of them yours")).toBeTruthy();
    expect(within(rows[1]).queryByText(/yours/)).toBeNull();
    expect(screen.getByText(/last 24 hours · .* · 30 of them yours/)).toBeTruthy();
    const field = screen.getByLabelText(/Your own addresses/);
    const save = screen.getByRole("button", { name: "Save addresses" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "203.0.113.7,  2001:db8::1" } });
    fireEvent.click(save);
    await waitFor(() => expect(sent.find((call) => call.url === "/api/v1/site-traffic/settings")?.body).toEqual({ ownAddresses: ["203.0.113.7", "2001:db8::1"] }));
    expect(await screen.findByText("Your addresses are counted apart from the next read.")).toBeTruthy();
  });

  it("keeps an address being typed while the page reads its data again, and takes a list saved elsewhere", async () => {
    const status = await statusAfterRead();
    const sent = mockFetch(status);
    render(<TrafficPage csrfToken="csrf" now={now} />);
    const typed = () => (screen.getByLabelText(/Your own addresses/) as HTMLInputElement).value;
    fireEvent.change(await screen.findByLabelText(/Your own addresses/), { target: { value: "203.0." } });
    const reads = () => sent.filter((call) => call.url === "/api/v1/site-traffic").length;
    await act(async () => { requestRefresh(); });
    await waitFor(() => expect(reads()).toBe(2));
    await act(async () => {});
    expect(typed()).toBe("203.0.");

    status.settings.ownAddresses = ["198.51.100.4"];
    await act(async () => { requestRefresh(); });
    await waitFor(() => expect(typed()).toBe("198.51.100.4"));
  });

  it("is the owner's alone", () => {
    render(<TrafficPage csrfToken="csrf" role="operator" now={now} />);
    expect(screen.getByText("Only the owner sees site traffic")).toBeTruthy();
  });
});

describe("the page's words", () => {
  it("name countries and compare a day with the usual one", () => {
    expect(countryName("DE")).toBe("Germany");
    expect(countryName("T1")).toBe("Tor");
    expect(countText(12345.4)).toBe("12,345");
    expect(comparedWords({ baseline: null, yesterday: null, ratio: null })).toBe("not enough days yet");
    expect(comparedWords({ baseline: { days: 28, requests: 1, bytes: 1, pageViews: 1, visitors: 10 }, yesterday: { date: "2026-12-19", requests: 1, cachedRequests: 0, bytes: 1, cachedBytes: 0, pageViews: 1, visitors: 5, threats: 0 }, ratio: 0.5 })).toBe("5 yesterday, usually 10 (50%)");
  });
});
