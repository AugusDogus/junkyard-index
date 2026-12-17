import { useEffect, useLayoutEffect, type RefObject } from "react";

/**
 * Where filter controls render. The desktop panel opens anchored popovers; the mobile sheet and
 * the Advanced search dialog scroll, so they expand controls inline where nothing can clip.
 */
export type FilterLayout = "panel" | "sheet" | "dialog";

const gutter = 16;

/**
 * Keeps an open anchored popover inside the viewport's right edge and dismisses it on Escape or
 * a pointer press outside `root`. Escape returns focus to `trigger`.
 */
export function useAnchoredPopover({
  enabled,
  root,
  popover,
  trigger,
  close,
}: {
  enabled: boolean;
  root: RefObject<HTMLElement | null>;
  popover: RefObject<HTMLElement | null>;
  trigger: RefObject<HTMLElement | null>;
  close(): void;
}) {
  useLayoutEffect(() => {
    const element = popover.current;

    if (!enabled || !element) return;
    element.style.translate = "";
    const rect = element.getBoundingClientRect();
    const overflow = rect.right - (document.documentElement.clientWidth - gutter);

    if (overflow > 0) element.style.translate = `-${Math.min(overflow, rect.left - gutter)}px 0`;
  }, [enabled, popover]);

  useEffect(() => {
    if (!enabled) return;

    function pressed(event: PointerEvent) {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      close();
    }

    function keyed(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
      trigger.current?.focus();
    }

    document.addEventListener("pointerdown", pressed, true);
    document.addEventListener("keydown", keyed);

    return () => {
      document.removeEventListener("pointerdown", pressed, true);
      document.removeEventListener("keydown", keyed);
    };
  }, [enabled, root, trigger, close]);
}
