"use client";

import { useEffect, useRef } from "react";

/**
 * Brings the results back to the top of the screen when the search changes
 * while the buyer is scrolled past their start. A filter, sort or chip change
 * otherwise leaves the page where it was: over a shorter list, that is the
 * footer, with the empty state or first results out of sight.
 *
 * `search` names the search shown (its canonical URL), so it changes with
 * every query, filter, sort and chip, but not as more pages load or a dialog
 * opens. While `paused` (the
 * phone filter drawer is open) the change waits: iOS Safari holds the page
 * in place behind the drawer and scrolls it back when the drawer closes, so
 * scrolling now would be undone. The element's own `scroll-margin-top` keeps
 * it clear of the sticky header and search bar.
 */
export function useScrollToResults(search: string, paused: boolean) {
  const results = useRef<HTMLDivElement>(null);
  const shown = useRef(search);
  useEffect(() => {
    if (paused || shown.current === search) return;
    // Two frames, so a closing drawer restores the page first.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        shown.current = search;
        const element = results.current;
        if (!element) return;
        const margin = Number.parseFloat(
          getComputedStyle(element).scrollMarginTop,
        );
        if (element.getBoundingClientRect().top < (margin || 0))
          element.scrollIntoView({ block: "start" });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [search, paused]);
  return results;
}
