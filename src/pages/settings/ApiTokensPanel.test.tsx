import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ApiTokensPanel from "./ApiTokensPanel";

const secret = `bp_${"s".repeat(43)}`;
const grafana = { id: "t1", name: "grafana", createdAt: "2026-12-01T10:00:00Z", lastUsedAt: "2026-12-04T09:00:00Z" };

type Call = { url: string; init: RequestInit };
function server(routes: (call: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url, init };
    calls.push(call);
    const { status, body } = routes(call);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Settings → Credentials → API tokens (M64)", () => {
  it("makes a token with the owner's password and shows it once", async () => {
    const calls = server(({ url, init }) => {
      if (url === "/api/v1/settings/api-tokens" && init.method === "POST") {
        const sent = JSON.parse(String(init.body));
        if (sent.password !== "correct horse battery") return { status: 401, body: { error: "Making an API token needs your password", code: "reauthentication_required" } };
        return { status: 201, body: { secret, token: { id: "t2", name: sent.name, createdAt: "2026-12-04T10:00:00Z", lastUsedAt: null }, tokens: [grafana, { id: "t2", name: sent.name, createdAt: "2026-12-04T10:00:00Z", lastUsedAt: null }] } };
      }
      return { status: 200, body: { tokens: [grafana] } };
    });
    render(<ApiTokensPanel csrfToken="csrf" />);
    expect(await screen.findByText("grafana")).toBeTruthy();
    const make = screen.getByRole("button", { name: "Make a token" }) as HTMLButtonElement;
    expect(make.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "prometheus" } });
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(make);
    expect(await screen.findByText("Copy prometheus now")).toBeTruthy();
    expect(screen.getByText(secret)).toBeTruthy();
    expect(screen.getByText(/not used yet/)).toBeTruthy();
    const posted = calls.find((call) => call.init.method === "POST")!;
    expect(JSON.parse(String(posted.init.body))).toEqual({ name: "prometheus", password: "correct horse battery" });
    expect((posted.init.headers as Record<string, string>)["X-BoxPilot-CSRF"]).toBe("csrf");
    expect((screen.getByLabelText("Owner password") as HTMLInputElement).value).toBe("");
  });

  it("revokes a token and says what that does", async () => {
    let revoked = false;
    const calls = server(({ url, init }) => {
      if (url === "/api/v1/settings/api-tokens/t1" && init.method === "DELETE") { revoked = true; return { status: 200, body: { tokens: [] } }; }
      return { status: 200, body: { tokens: revoked ? [] : [grafana] } };
    });
    render(<ApiTokensPanel csrfToken="csrf" />);
    const list = await screen.findByRole("list", { name: "API tokens" });
    fireEvent.click(within(list).getByRole("button", { name: "Revoke grafana" }));
    expect(await screen.findByText("grafana is revoked. Anything still using it now gets 401.")).toBeTruthy();
    expect(screen.getByText("No tokens yet.")).toBeTruthy();
    expect(calls.some((call) => call.init.method === "DELETE")).toBe(true);
  });

  it("says what went wrong when a name is refused", async () => {
    server(({ init }) => (init.method === "POST"
      ? { status: 400, body: { error: "A token called grafana already exists" } }
      : { status: 200, body: { tokens: [grafana] } }));
    render(<ApiTokensPanel csrfToken="csrf" />);
    await screen.findByText("grafana");
    fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "grafana" } });
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Make a token" }));
    expect(await screen.findByText("A token called grafana already exists")).toBeTruthy();
    expect(screen.queryByText(/^Copy /)).toBeNull();
  });
});
