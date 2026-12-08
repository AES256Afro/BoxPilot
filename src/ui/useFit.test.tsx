import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dock, type DockItem } from "./Dock";

/*
 * The dock measures its own row (useFit): a test has no layout, so each case says how wide the row
 * is at each step, and the box's size changing is a ResizeObserver call made by hand.
 */

const items: DockItem[] = [
  { id: "storage", label: "Storage", icon: null, priority: 1 },
  { id: "network", label: "Network", icon: null, priority: 2 },
  { id: "logs", label: "Logs", icon: null, priority: 3 },
  { id: "more", label: "All areas", icon: null, priority: "overflow" },
];

let resized: (() => void) | null = null;

/** The row is `widths[step]` wide in a box `room` wide, where step follows data-fit: none, "2", "1". */
function layout(room: () => number, widths: Record<string, number>) {
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resized = callback; } observe() {} disconnect() { resized = null; } });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.tagName === "UL" ? room() : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.tagName !== "UL") return 0;
    return Math.max(room(), widths[(this.closest("nav") as HTMLElement).dataset.fit ?? "all"]);
  });
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resized = null; });

describe("a dock that must fit its row (M63)", () => {
  it("hides the wide-screen items first, and the next group only if that is not enough", () => {
    let room = 900;
    layout(() => room, { all: 800, 2: 600, 1: 400 });
    render(<Dock items={items} onSelect={() => {}} fit />);
    const nav = screen.getByRole("navigation", { name: "Admin areas" });
    expect(nav.dataset.fit).toBeUndefined();

    room = 700;
    resized?.();
    expect(nav.dataset.fit).toBe("2");

    room = 500;
    resized?.();
    expect(nav.dataset.fit).toBe("1");

    // Wider again: everything comes back.
    room = 1000;
    resized?.();
    expect(nav.dataset.fit).toBeUndefined();
  });

  it("stops at the last step even when the row still does not fit", () => {
    layout(() => 300, { all: 800, 2: 600, 1: 400 });
    render(<Dock items={items} onSelect={() => {}} fit />);
    expect(screen.getByRole("navigation", { name: "Admin areas" }).dataset.fit).toBe("1");
  });

  it("measures nothing for a dock that may run on, such as the rail", () => {
    layout(() => 300, { all: 800, 2: 600, 1: 400 });
    render(<Dock items={items} onSelect={() => {}} />);
    expect(screen.getByRole("navigation", { name: "Admin areas" }).dataset.fit).toBeUndefined();
    expect(resized).toBeNull();
  });
});
