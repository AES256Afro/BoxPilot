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

/**
 * A dock stood on its side: the list is `room` tall and its last item ends at `heights[step]`, where
 * step follows data-fit: none, "compact", "tight", "2", "1". `label` is how far a hover label hangs below
 * the last item, which scrollHeight counts and the items do not.
 */
function column(room: () => number, heights: Record<string, number>, label = 0) {
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resized = callback; } observe() {} disconnect() { resized = null; } });
  const box = (bottom: number) => ({ top: 0, left: 0, right: 0, bottom, width: 0, height: bottom, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const ends = (list: Element) => heights[(list.closest("nav") as HTMLElement).dataset.fit ?? "all"];
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) { return (this.tagName === "LI" ? [box(1)] : []) as unknown as DOMRectList; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "UL" ? box(room()) : this.tagName === "LI" ? box(ends(this.parentElement as Element)) : box(0);
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.tagName === "UL" ? room() : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.tagName === "UL" ? Math.max(room(), ends(this)) + label : 0; });
}

describe("a dock on its side that must fit its height", () => {
  it("draws the items closer in two steps, then hides the wide-screen ones, then the next group", () => {
    let room = 960;
    column(() => room, { all: 940, compact: 720, tight: 640, 2: 480, 1: 300 });
    render(<Dock items={items} onSelect={() => {}} fit="column" />);
    const nav = screen.getByRole("navigation", { name: "Admin areas" });
    expect(nav.dataset.fit).toBeUndefined();

    // The window the Settings button used to fall out of: everything still shows, closer together.
    room = 850;
    resized?.();
    expect(nav.dataset.fit).toBe("compact");

    // A 768-line laptop: still every area.
    room = 650;
    resized?.();
    expect(nav.dataset.fit).toBe("tight");

    room = 600;
    resized?.();
    expect(nav.dataset.fit).toBe("2");

    room = 400;
    resized?.();
    expect(nav.dataset.fit).toBe("1");

    room = 1000;
    resized?.();
    expect(nav.dataset.fit).toBeUndefined();
  });

  it("goes by where the last item ends, not by a hover label that hangs below it", () => {
    // Phosphor and Quest: a label two pixels taller than its item made a rail that fit look too long.
    column(() => 800, { all: 790, compact: 700, tight: 640, 2: 480, 1: 300 }, 2);
    render(<Dock items={items} onSelect={() => {}} fit="column" />);
    expect(screen.getByRole("navigation", { name: "Admin areas" }).dataset.fit).toBeUndefined();
  });

  it("does not measure its width: a column is as wide as its box", () => {
    layout(() => 300, { all: 800, 2: 600, 1: 400, compact: 800, tight: 800 });
    render(<Dock items={items} onSelect={() => {}} fit="column" />);
    expect(screen.getByRole("navigation", { name: "Admin areas" }).dataset.fit).toBeUndefined();
  });
});
