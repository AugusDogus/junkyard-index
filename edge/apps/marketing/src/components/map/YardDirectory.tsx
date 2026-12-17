import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { YardLinks } from "./YardLinks.tsx";
import type { MapYard } from "./yard-map-data.ts";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { classes as cn } from "./map-classes.ts";
import { formatYardDistance, type YardLocation } from "./yard-directory.ts";

export const YardDirectory = memo(function YardDirectory({
  yards,
  selected,
  onSelect,
  location,
}: {
  yards: readonly MapYard[];
  selected: MapYard | null;
  onSelect: (yard: MapYard) => void;
  /** Where distances are measured from; none hides them. */
  location: YardLocation | null;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const focusPending = useRef(false);
  const activeButton = useRef<HTMLButtonElement>(null);

  const activeIndex = Math.max(
    0,
    yards.findIndex((yard) => YardPath.key(yard) === focusedKey),
  );

  const virtualizer = useVirtualizer({
    count: yards.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => {
      const yard = yards[index];

      return yard ? YardPath.key(yard) : index;
    },
    estimateSize: () => 96,
    initialRect: { width: 360, height: 256 },
    overscan: 3,
    // Keep the active row mounted, including its contact links and focus.
    rangeExtractor: (range) =>
      [...new Set([...defaultRangeExtractor(range), activeIndex])].sort((a, b) => a - b),
  });

  useLayoutEffect(() => {
    if (focusPending.current && activeButton.current) {
      activeButton.current.focus({ preventScroll: true });
      focusPending.current = false;
    }
  });

  return (
    <div
      ref={scrollRef}
      role="list"
      aria-label="Yard directory results"
      aria-description="Use Up and Down to move between yards, Home and End for the first and last yard, Enter to show a yard on the map, and Tab for the active yard's links."
      className="max-h-64 min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain lg:max-h-none"
      onKeyDown={(event) => {
        const destinations = new Map<string, number>([
          ["ArrowDown", Math.min(yards.length - 1, activeIndex + 1)],
          ["ArrowUp", Math.max(0, activeIndex - 1)],
          ["Home", 0],
          ["End", yards.length - 1],
        ]);

        const next = destinations.get(event.key);

        if (next === undefined) return;
        const yard = yards[next];

        if (!yard) return;
        event.preventDefault();
        focusPending.current = true;
        setFocusedKey(YardPath.key(yard));
        virtualizer.scrollToIndex(next, { align: "auto" });
      }}
    >
      {yards.length === 0 ? (
        <p className="text-muted-foreground p-5 text-sm text-pretty">
          No yards match. Try a city, a state abbreviation like TX, or a chain like LKQ.
        </p>
      ) : (
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const yard = yards[item.index];

            if (!yard) return null;
            const active = item.index === activeIndex;
            const isSelected = selected === yard;
            const distance = formatYardDistance(location, yard);

            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                role="listitem"
                aria-posinset={item.index + 1}
                aria-setsize={yards.length}
                style={{ transform: `translateY(${item.start}px)` }}
                onFocusCapture={() => setFocusedKey(YardPath.key(yard))}
                className={cn(
                  "border-border hover:bg-muted/60 focus-within:bg-muted/60 absolute top-0 left-0 w-full min-w-0 border-b transition-colors",
                  // The chosen row: a tinted surface and a bar at its edge, so it
                  // reads without colour.
                  isSelected &&
                    "bg-muted hover:bg-muted focus-within:bg-muted shadow-[inset_3px_0_0_var(--color-foreground)]",
                )}
              >
                <button
                  ref={active ? activeButton : undefined}
                  type="button"
                  tabIndex={active ? 0 : -1}
                  onClick={() => onSelect(yard)}
                  aria-pressed={isSelected}
                  className="focus-visible:after:outline-ring block w-full px-4 pt-3 pb-2 text-left outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-solid"
                >
                  <span className="flex items-baseline justify-between gap-3">
                    <span
                      className="text-foreground min-w-0 truncate text-sm font-medium"
                      title={yard.name}
                    >
                      {yard.name}
                    </span>
                    <span className="text-foreground shrink-0 text-xs font-medium whitespace-nowrap tabular-nums">
                      {yard.vehicleCount.toLocaleString("en-US")}
                      <span className="text-muted-foreground font-normal">
                        {yard.vehicleCount === 1 ? " vehicle" : " vehicles"}
                      </span>
                    </span>
                  </span>
                  <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-xs">
                    <span className="truncate">
                      {yard.city}, {yard.state}
                    </span>
                    {distance && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-foreground/80 shrink-0 tabular-nums">
                          {distance}
                          <span className="sr-only"> away</span>
                        </span>
                      </>
                    )}
                  </span>
                </button>
                <div className="px-4 pb-2.5">
                  <YardLinks yard={yard} tabIndex={active ? 0 : -1} variant="compact" />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
