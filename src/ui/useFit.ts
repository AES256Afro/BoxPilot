import { useLayoutEffect, type RefObject } from "react";

/**
 * Keeps a row inside its box by stepping `data-fit` on `target` through `levels` (each hiding more,
 * in the stylesheet) until `row` no longer runs out sideways, and measures again whenever the box
 * changes size. The media queries guess a row's width from the window's; a look's own spacing, a
 * larger text size (which zooms the page, and media queries do not see zoom) or a translated label
 * can make the guess wrong, and then the last item, often the one that opens the rest, is cut off.
 * `watch` re-measures when the row's content changes without its box changing size (a new count).
 */
export function useFit(target: RefObject<HTMLElement | null>, row: RefObject<HTMLElement | null>, levels: readonly string[], watch: unknown = null) {
  useLayoutEffect(() => {
    const box = target.current;
    const line = row.current;
    if (!box || !line || levels.length === 0) return undefined;
    const measure = () => {
      delete box.dataset.fit;
      for (const level of levels) {
        if (line.scrollWidth <= line.clientWidth + 1) return;
        box.dataset.fit = level;
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    let live = true;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    // A web font arriving after the first measure changes every label's width.
    void document.fonts?.ready.then(() => { if (live) measure(); });
    return () => { live = false; observer.disconnect(); delete box.dataset.fit; };
  }, [target, row, levels, watch]);
}
