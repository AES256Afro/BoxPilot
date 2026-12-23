import { vi } from "vitest";

/*
 * What a page does between being drawn and its effects running. React hands the turn back to the
 * browser once it has worked for 5 ms, so on a page that takes longer to draw an effect
 * (useEffect) runs after the drawing can be seen, and a key pressed in between meets a listener that
 * is not there yet, or the one of the drawing before. A quick test machine does both in one turn
 * and never shows it; a busy one does now and then.
 */

/** Every piece of React's work takes a turn of its own, as on a slow page. Undone by vi.restoreAllMocks(). */
export function drawSlowly() {
  let clock = performance.now();
  // The scheduler reads this clock before each piece of work, to know whether its 5 ms are up: they
  // are not before the first one, and are before the second.
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 4));
}

/** Calls `then` once, as soon as `selector` is on the page: before the effects of the drawing that put it there. */
export function onceDrawn(selector: string, then: () => void) {
  const observer = new MutationObserver(() => {
    if (!document.querySelector(selector)) return;
    observer.disconnect();
    then();
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true });
}
