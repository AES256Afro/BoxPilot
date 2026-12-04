import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reloadLookChoice } from "../../looks/useLook";
import AppearancePanel from "./AppearancePanel";

const root = document.documentElement;
const keys = ["boxpilot-text-size", "boxpilot-contrast", "boxpilot-status-palette", "boxpilot-look"];

beforeEach(() => { for (const key of keys) window.localStorage.removeItem(key); reloadLookChoice(); });
afterEach(() => { cleanup(); for (const key of keys) window.localStorage.removeItem(key); reloadLookChoice(); });

describe("Settings → Appearance: text size, contrast and status colours (M63)", () => {
  it("starts at the look's own, and sets nothing on the page", () => {
    render(<AppearancePanel />);
    expect(within(screen.getByRole("radiogroup", { name: "Text size" })).getByRole("radio", { name: "Normal" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("switch", { name: "Stronger contrast" }).getAttribute("aria-checked")).toBe("false");
    expect(within(screen.getByRole("radiogroup", { name: "Status colours" })).getByRole("radio", { name: "Standard" }).getAttribute("aria-checked")).toBe("true");
    expect([root.dataset.textSize, root.dataset.contrast, root.dataset.statusPalette]).toEqual([undefined, undefined, undefined]);
  });

  it("applies each choice to the page at once and keeps it in this browser, and turns it back off", () => {
    render(<AppearancePanel />);
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Text size" })).getByRole("radio", { name: "Larger" }));
    fireEvent.click(screen.getByRole("switch", { name: "Stronger contrast" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Status colours" })).getByRole("radio", { name: "Colour-blind safe" }));
    expect([root.dataset.textSize, root.dataset.contrast, root.dataset.statusPalette]).toEqual(["larger", "more", "cb"]);
    expect(keys.slice(0, 3).map((key) => window.localStorage.getItem(key))).toEqual(["larger", "more", "cb"]);

    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Text size" })).getByRole("radio", { name: "Normal" }));
    fireEvent.click(screen.getByRole("switch", { name: "Stronger contrast" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Status colours" })).getByRole("radio", { name: "Standard" }));
    expect([root.dataset.textSize, root.dataset.contrast, root.dataset.statusPalette]).toEqual([undefined, undefined, undefined]);
    expect(keys.slice(0, 3).map((key) => window.localStorage.getItem(key))).toEqual([null, null, null]);
  });

  it("reads a stored choice back, and ignores one Settings does not offer", () => {
    window.localStorage.setItem("boxpilot-text-size", "large");
    window.localStorage.setItem("boxpilot-status-palette", "neon");
    reloadLookChoice();
    render(<AppearancePanel />);
    expect(within(screen.getByRole("radiogroup", { name: "Text size" })).getByRole("radio", { name: "Large" }).getAttribute("aria-checked")).toBe("true");
    expect(within(screen.getByRole("radiogroup", { name: "Status colours" })).getByRole("radio", { name: "Standard" }).getAttribute("aria-checked")).toBe("true");
    expect([root.dataset.textSize, root.dataset.statusPalette]).toEqual(["large", undefined]);
  });

  it("says that E-Ink keeps its greys", () => {
    window.localStorage.setItem("boxpilot-look", "eink");
    reloadLookChoice();
    render(<AppearancePanel />);
    expect(screen.getByText(/E-Ink keeps its greys/)).toBeTruthy();
  });
});
