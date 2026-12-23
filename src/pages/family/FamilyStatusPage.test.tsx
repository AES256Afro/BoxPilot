import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FamilyStatusPage, { familyVerdict, type FamilyPage } from "./FamilyStatusPage";

const key = "k".repeat(43);
const page: FamilyPage = {
  title: "The Smiths' server", checkedAt: new Date().toISOString(), read: true,
  apps: [
    { name: "Jellyfin", state: "up", uptime: { day: 100, week: 99.5 } },
    { name: "Pi-hole", state: "down", uptime: { day: 80, week: 97 } },
    { name: "Photos", state: "off", uptime: { day: null, week: null } },
  ],
};

function at(hash: string) { window.history.replaceState(null, "", `/status${hash}`); }
function answer(status: number, body: unknown = {}) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

describe("the family status page (M63)", () => {
  it("sends the key in a header, never in the address, and without the session", async () => {
    at(`#${key}`);
    const fetchMock = answer(200, page);
    render(<FamilyStatusPage />);
    await screen.findByText("Jellyfin");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/family-status");
    expect(url).not.toContain(key);
    expect((init.headers as Record<string, string>)["X-BoxPilot-Status-Key"]).toBe(key);
    expect(init.credentials).toBe("omit");
  });

  it("says the worst first, and each app in words as well as its mark", async () => {
    at(`#${key}`);
    answer(200, page);
    render(<FamilyStatusPage />);
    expect(await screen.findByRole("heading", { level: 1, name: "The Smiths' server" })).toBeTruthy();
    expect(screen.getByText("1 app is not working")).toBeTruthy();
    expect(screen.getByText("Not working")).toBeTruthy();
    expect(screen.getByText("Working 99.5% of the last week")).toBeTruthy();
    expect(screen.getByText("Turned off")).toBeTruthy();
    expect(screen.getByText("Off on purpose")).toBeTruthy();
    // Set in an effect, which can run after the heading is drawn.
    await waitFor(() => expect(document.title).toBe("The Smiths' server"));
  });

  it("asks for the whole link when the key is missing or is not one, and asks nothing of the server", async () => {
    for (const hash of ["", "#", "#short", "#<script>alert(1)</script>"]) {
      at(hash);
      const fetchMock = answer(200, page);
      render(<FamilyStatusPage />);
      expect(await screen.findByText("This page needs its whole link")).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("says a link that no longer works, too many looks, and a server that does not answer", async () => {
    at(`#${key}`);
    answer(404, { error: "Not found" });
    render(<FamilyStatusPage />);
    expect(await screen.findByText("This link no longer works")).toBeTruthy();
    cleanup();

    answer(429, { error: "Too many" });
    render(<FamilyStatusPage />);
    expect(await screen.findByText("Too many looks from here")).toBeTruthy();
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    render(<FamilyStatusPage />);
    expect(await screen.findByText("The server is not answering")).toBeTruthy();
  });

  it("drops anything in the answer it does not know how to say", async () => {
    at(`#${key}`);
    answer(200, { ...page, apps: [...page.apps, { name: "Odd", state: "exploded" }, { state: "up" }, null] });
    render(<FamilyStatusPage />);
    await screen.findByText("Jellyfin");
    await waitFor(() => expect(screen.queryByText("Odd")).toBeNull());
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });
});

describe("the page's one line", () => {
  it("puts not working before trouble, and says when nothing could be read", () => {
    const app = (state: "up" | "trouble" | "down" | "off") => ({ name: state, state, uptime: { day: null, week: null } });
    expect(familyVerdict({ ...page, apps: [app("up"), app("off")] })).toEqual({ status: "good", label: "Everything is working" });
    expect(familyVerdict({ ...page, apps: [app("trouble"), app("trouble")] })).toEqual({ status: "warning", label: "2 apps are having trouble" });
    expect(familyVerdict({ ...page, apps: [app("trouble"), app("down")] })).toEqual({ status: "danger", label: "1 app is not working" });
    expect(familyVerdict({ ...page, apps: [] })).toEqual({ status: "neutral", label: "No apps to show" });
    expect(familyVerdict({ ...page, read: false, apps: [] })).toEqual({ status: "unknown", label: "Could not check the apps just now" });
  });
});
