import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FamilyStatusPanel from "./FamilyStatusPanel";

const key = "k".repeat(43);
const installed = [{ id: "jellyfin", name: "Jellyfin" }, { id: "pihole", name: "Pi-hole" }];
const preview = { title: "Home server", checkedAt: "2026-12-04T10:00:00Z", read: true, apps: [{ name: "Jellyfin", state: "up", uptime: { day: 100, week: 100 } }] };
const off = { link: null, title: "Home server", apps: null, installed, preview };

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

describe("Settings → People → Family status page (M63)", () => {
  it("shows the link once it is made, with the owner's password, and never asks the server for it again", async () => {
    const calls = server(({ url, init }) => {
      if (url === "/api/v1/settings/family-status/link" && init.method === "POST") {
        const sent = JSON.parse(String(init.body));
        return sent.password === "correct horse battery" ? { status: 201, body: { key, ...off, link: { createdAt: "2026-12-04T10:00:00Z" } } } : { status: 401, body: { error: "Making the family link needs your password", code: "reauthentication_required" } };
      }
      return { status: 200, body: off };
    });
    render(<FamilyStatusPanel csrfToken="csrf" />);
    const make = await screen.findByRole("button", { name: "Make the link" });
    expect((make as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(make);
    const notice = await screen.findByText("Copy the link now");
    expect(notice).toBeTruthy();
    expect(screen.getByText(`${window.location.origin}/status#${key}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new link" })).toBeTruthy();
    const post = calls.find((call) => call.init.method === "POST")!;
    expect((post.init.headers as Record<string, string>)["X-BoxPilot-CSRF"]).toBe("csrf");
  });

  it("saves every app or a chosen few under a title", async () => {
    const calls = server(({ init }) => ({ status: 200, body: init.method === "PUT" ? { ...off, title: "Ours", apps: ["pihole"] } : off }));
    render(<FamilyStatusPanel csrfToken="csrf" />);
    await screen.findByRole("button", { name: "Make the link" });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Ours" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Which apps the page shows" })).getByRole("radio", { name: "Apps I choose" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Pi-hole" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.init.method === "PUT")).toBe(true));
    expect(JSON.parse(String(calls.find((call) => call.init.method === "PUT")!.init.body))).toEqual({ title: "Ours", apps: ["pihole"] });
  });

  it("turns the link off without a password, and shows what the page says now", async () => {
    const on = { ...off, link: { createdAt: "2026-12-04T10:00:00Z" } };
    const calls = server(({ init }) => ({ status: 200, body: init.method === "DELETE" ? off : on }));
    render(<FamilyStatusPanel csrfToken="csrf" />);
    expect(await screen.findByText("Jellyfin")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await screen.findByText(/The link is off/)).toBeTruthy();
    expect(calls.find((call) => call.init.method === "DELETE")!.init.body).toBeUndefined();
    expect(screen.getByRole("button", { name: "Make the link" })).toBeTruthy();
  });

  it("says what went wrong", async () => {
    server(({ init }) => (init.method === "PUT" ? { status: 400, body: { error: "One of the chosen apps is not an app id." } } : { status: 200, body: off }));
    render(<FamilyStatusPanel csrfToken="csrf" />);
    await screen.findByRole("button", { name: "Make the link" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("One of the chosen apps is not an app id.")).toBeTruthy();
  });
});
