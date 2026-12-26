import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactsProvider } from "../../home/facts";
import { stubFetch } from "../../home/testData";
import RayguiHome from "./Home";
import StatusBar from "./StatusBar";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderHome(role = "owner") {
  const onNavigate = vi.fn();
  render(<FactsProvider><RayguiHome csrfToken="csrf" role={role} onNavigate={onNavigate} /><StatusBar role={role} onNavigate={onNavigate} /></FactsProvider>);
  return onNavigate;
}

describe("Home in the raygui look", () => {
  it("says the verdict under the greeting, and splits what needs you from what can wait", async () => {
    vi.stubGlobal("fetch", stubFetch());
    renderHome();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/^Good (morning|afternoon|evening)\.$/);
    expect(await screen.findByText("homebox needs you: 1 problem and 1 thing to look at. One more thing can wait.")).toBeTruthy();
    const titles = (name: string) => [...screen.getByRole("region", { name }).querySelectorAll(".need__title")].map((title) => title.textContent);
    expect(titles("What needs you")).toEqual(["Problem: Vaultwarden is not running", "Needs a look: 4 updates available"]);
    expect(titles("Can wait")).toEqual(["Suggestion: An update for Jellyfin"]);
  });

  it("runs a fix through the approval dialog at its tier", async () => {
    vi.stubGlobal("fetch", stubFetch());
    renderHome();
    const install = await screen.findByRole("button", { name: "Install: 4 updates available" });
    expect(install.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(await screen.findByRole("button", { name: "Start: Vaultwarden is not running" }));
    expect(await screen.findByRole("dialog", { name: "Start Vaultwarden" })).toBeTruthy();
    expect(vi.mocked(fetch)).toHaveBeenCalledWith("/api/v1/operations/app.action/jobs", expect.objectContaining({ method: "POST", body: JSON.stringify({ parameters: { id: "vaultwarden", action: "start" } }) }));
  });

  it("shows each app's state in words, opens its sheet, and leads a meter to its page", async () => {
    vi.stubGlobal("fetch", stubFetch());
    const onNavigate = renderHome();
    const apps = await screen.findByRole("region", { name: "Apps" });
    expect((await within(apps).findByRole("button", { name: "Vaultwarden, Not running" })).getAttribute("data-status")).toBe("danger");
    fireEvent.click(within(apps).getByRole("button", { name: "Jellyfin, Healthy, update ready" }));
    expect(screen.getByRole("dialog", { name: "Jellyfin" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(await screen.findByRole("button", { name: /^Memory/ }));
    expect(onNavigate).toHaveBeenLastCalledWith("performance");
  });

  it("puts the server's state in the status bar", async () => {
    vi.stubGlobal("fetch", stubFetch());
    renderHome();
    const bar = screen.getByRole("group", { name: "Server status" });
    await within(bar).findByText(/^Up /);
    expect(within(bar).getByText(/^Load \d+\.\d\d on \d+ cores?$/)).toBeTruthy();
    await vi.waitFor(() => expect(bar.querySelector('[data-status="danger"]')?.textContent).toBeTruthy());
  });

});
