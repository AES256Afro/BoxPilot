import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AuditPage, { reposFrom, tokenProblem } from "./AuditPage";
// The demo's worlds, built by the real service: untyped .mjs, imported on purpose.
// @ts-expect-error -- untyped .mjs
import { demoAuditStatus } from "../../../scripts/demo-audit.mjs";

/*
 * The Audit page (M117) over the demo's worlds: the real service and every real check, run over the
 * made-up account in packages/audit/src/sample.mjs, so what the page shows is what the server sends.
 */

const clock = Date.parse("2026-12-20T12:00:00.000Z");
const now = () => clock;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function mockFetch(status: unknown) {
  const sent: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    sent.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/v1/account-audit") return json(status);
    if (url === "/api/v1/account-audit/run") return json({ started: true }, 202);
    if (url === "/api/v1/account-audit/settings") return json({ ...(status as { settings: object }).settings, ...(sent.at(-1)?.body as object) });
    return json({ error: "not in this test" }, 404);
  }));
  return sent;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Audit page", () => {
  it("leads with what to fix, worst first, each with its fix, and marks what is new", async () => {
    mockFetch(await demoAuditStatus({ now: new Date(clock) }));
    render(<AuditPage csrfToken="csrf" now={now} />);
    expect((await screen.findByText(/^\d+ to fix$/)).closest(".ui-chip")?.getAttribute("data-status")).toBe("danger");
    const table = screen.getByRole("table", { name: "Open findings, worst first" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(within(rows[0]).getByText("Critical")).toBeTruthy();
    expect(within(table).getAllByText("new").length).toBeGreaterThan(0);
    expect(screen.getByText("Fixed since the last run")).toBeTruthy();
    expect([...document.querySelectorAll(".audit-list li")].map((item) => item.textContent)).toContain("Cloudflare Minimum TLS version is 1.2 or higher parked.example");
    fireEvent.click(within(rows[0]).getByRole("button", { name: /^How to fix/ }));
    expect(await screen.findByText("The fix")).toBeTruthy();
    expect(screen.getByText(/the audit's tokens only read/)).toBeTruthy();
  });

  it("lists the Cloudflare domains, Workers, tunnels and tokens, and the GitHub repositories", async () => {
    mockFetch(await demoAuditStatus({ now: new Date(clock) }));
    render(<AuditPage csrfToken="csrf" now={now} />);
    fireEvent.click(await screen.findByRole("radio", { name: "Cloudflare" }));
    expect(within(screen.getByRole("table", { name: "Domains on Cloudflare" })).getByText("shop.example")).toBeTruthy();
    expect(within(screen.getByRole("table", { name: "Workers" })).getByText("shop-front")).toBeTruthy();
    expect(within(screen.getByRole("table", { name: "Cloudflare tunnels" })).getByText("home-server")).toBeTruthy();
    const tokens = screen.getByRole("table", { name: "API tokens on the account" });
    expect(within(tokens).getByText("BoxPilot audit (read only)")).toBeTruthy();
    expect(within(tokens).getByText("the audit's own")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "GitHub" }));
    const repos = screen.getByRole("table", { name: "Repositories and their open alerts" });
    expect(within(repos).getByText("example-org/web-shop")).toBeTruthy();
    expect(within(repos).queryByText("example-org/old-site")).toBeNull();
  });

  it("asks for a token with the page to make it on and every permission, never offering a write", async () => {
    mockFetch(await demoAuditStatus({ world: "fresh", now: new Date(clock) }));
    render(<AuditPage csrfToken="csrf" now={now} />);
    expect(await screen.findByText("Not set up")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "Add a read-only token" })[0]);
    expect(screen.getByRole("link", { name: "Cloudflare's API tokens page" }).getAttribute("href")).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(screen.getByRole("link", { name: "GitHub's new token page" }).getAttribute("href")).toBe("https://github.com/settings/personal-access-tokens/new");
    const listed = [...document.querySelectorAll(".audit-permissions li")].map((item) => item.textContent ?? "");
    expect(listed.length).toBeGreaterThan(10);
    expect(listed.filter((permission) => /Edit|Write/.test(permission))).toEqual([]);
  });

  it("starts a run and saves the cadence and the repositories through the owner's routes", async () => {
    const sent = mockFetch(await demoAuditStatus({ now: new Date(clock) }));
    render(<AuditPage csrfToken="csrf" now={now} />);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await waitFor(() => expect(sent.some((entry) => entry.url === "/api/v1/account-audit/run" && entry.method === "POST")).toBe(true));
    fireEvent.click(screen.getByRole("radio", { name: "Setup" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Run every" }), { target: { value: "12" } });
    await waitFor(() => expect(sent.find((entry) => entry.url === "/api/v1/account-audit/settings")?.body).toEqual({ everyHours: 12 }));
    fireEvent.change(screen.getByRole("textbox", { name: /Repositories/ }), { target: { value: "https://github.com/example-org/web-shop.git, bad name" } });
    expect(screen.getByText(/Not a repository name: bad, name/)).toBeTruthy();
  });

  it("shows the owner's page to the owner only", () => {
    const sent = mockFetch({});
    render(<AuditPage csrfToken="csrf" role="operator" now={now} />);
    expect(screen.getByText("Only the owner sees the audit")).toBeTruthy();
    expect(sent).toEqual([]);
  });

  it("reads repository names and token shapes as the server does", () => {
    expect(reposFrom("example-org/a\nhttps://github.com/example-org/b.git, example-org/a")).toEqual({ names: ["example-org/a", "example-org/b"], bad: [] });
    expect(reposFrom("../etc a/../b").bad).toEqual(["../etc", "a/../b"]);
    expect(tokenProblem("short")).toMatch(/too short/);
    expect(tokenProblem("has a space in it somewhere")).toMatch(/no spaces/);
    expect(tokenProblem("a".repeat(40))).toBeUndefined();
  });
});
