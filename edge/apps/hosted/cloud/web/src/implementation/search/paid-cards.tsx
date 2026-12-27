import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import { StandInArt } from "@junkyard-index/marketing/stand-in";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { guestPageAtom, type BuyerPage } from "./guest-page.ts";
import { VehicleCard } from "./vehicle-card.tsx";

type Origin = { lat: number; lng: number } | null;

function NextPage({
  query,
  viewer,
  append,
}: {
  query: string;
  viewer: "lite" | "full";
  append(page: BuyerPage): void;
}) {
  const atom = guestPageAtom(query);
  const value = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const page = AsyncResult.isSuccess(value) ? value.value : undefined;

  useEffect(() => {
    if (page?.viewer === viewer) append(page);
  }, [page, append, viewer]);

  if (AsyncResult.isFailure(value) || (page && page.viewer !== viewer))
    return (
      <p role="alert" className="guest-summary">
        The next page could not be loaded.{" "}
        <button type="button" onClick={retry}>
          Try again
        </button>
      </p>
    );

  return (
    <p role="status" className="guest-summary">
      Loading more vehicles…
    </p>
  );
}

export interface PaidCardsState {
  readonly first: BuyerPage;
  readonly hits: readonly SearchCard[];
  readonly total: number;
  readonly next: number;
  /** Drawings of every page loaded so far. */
  readonly art: Readonly<Record<string, string>>;
}

const firstPageState = (first: BuyerPage): PaidCardsState => ({
  first,
  hits: first.hits,
  total: first.nbHits,
  next: 1,
  art: first.art ?? {},
});

export function syncPaidCardsState(current: PaidCardsState, first: BuyerPage): PaidCardsState {
  if (current.first === first) return current;

  return firstPageState(first);
}

export function PaidCards({
  first,
  viewer,
  query,
  origin,
  updating = false,
}: {
  first: BuyerPage;
  viewer: "lite" | "full";
  query: string;
  origin: Origin;
  updating?: boolean;
}) {
  const [loaded, setLoaded] = useState<PaidCardsState>(() => firstPageState(first));

  const [loading, setLoading] = useState(false);

  const synced = syncPaidCardsState(loaded, first);

  if (synced !== loaded) {
    setLoaded(synced);

    if (loading) setLoading(false);
  }

  const tail = useRef<HTMLDivElement>(null);
  const [grid, setGrid] = useState({ columns: 1, margin: 0, width: 0 });
  useLayoutEffect(() => {
    const element = tail.current;

    if (!element) return;

    const measure = () => {
      const columns = window.matchMedia("(max-width: 767px)").matches
        ? 1
        : window.matchMedia("(max-width: 1023px)").matches
          ? 2
          : 3;

      const margin = element.getBoundingClientRect().top + window.scrollY;
      const width = element.clientWidth;
      setGrid((g) =>
        g.columns === columns && g.margin === margin && g.width === width
          ? g
          : { columns, margin, width },
      );
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const main = element.closest("main");

    if (main) observer.observe(main);
    window.addEventListener("resize", measure);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const staticCount = 9;
  const rowCount = Math.ceil(Math.max(0, loaded.hits.length - staticCount) / grid.columns);

  const virtual = useWindowVirtualizer({
    count: rowCount,
    estimateSize: () => Math.round((grid.width || 1100) / grid.columns / 2) + 236,
    scrollMargin: grid.margin,
    overscan: 3,
  });

  useLayoutEffect(() => {
    virtual.measure();
  }, [grid.columns, grid.width, virtual]);
  const rows = virtual.getVirtualItems();
  const last = rows.at(-1)?.index ?? -1;
  const more = !updating && loaded.next * 24 < loaded.total;
  useEffect(() => {
    if (more && rowCount && last >= rowCount - 2) setLoading(true);
  }, [more, rowCount, last]);

  const append = useCallback((page: BuyerPage) => {
    setLoaded((previous) => {
      const ids = new Set(previous.hits.map((hit) => hit.objectID));

      return {
        first: previous.first,
        hits: [...previous.hits, ...page.hits.filter((hit) => !ids.has(hit.objectID))],
        total: page.nbHits,
        next: previous.next + 1,
        art: { ...previous.art, ...page.art },
      };
    });
    setLoading(false);
  }, []);

  const params = new URLSearchParams(query);
  params.set("page", String(loaded.next));

  return (
    <>
      <StandInArt art={loaded.art} />
      <div className="guest-cards">
        {loaded.hits.slice(0, staticCount).map((card, i) => (
          <VehicleCard key={card.objectID} card={card} priority={i < 3} origin={origin} />
        ))}
      </div>
      {rowCount > 0 && (
        <div
          ref={tail}
          style={{ position: "relative", height: virtual.getTotalSize(), marginTop: "1rem" }}
        >
          {rows.map((row) => {
            const start = staticCount + row.index * grid.columns;

            return (
              <div
                key={row.key}
                data-index={row.index}
                ref={virtual.measureElement}
                className="guest-cards"
                style={{
                  position: "absolute",
                  width: "100%",
                  paddingBottom: "1rem",
                  transform: `translateY(${row.start - grid.margin}px)`,
                }}
              >
                {loaded.hits.slice(start, start + grid.columns).map((card: SearchCard) => (
                  <VehicleCard key={card.objectID} card={card} priority={false} origin={origin} />
                ))}
              </div>
            );
          })}
        </div>
      )}
      {more &&
        (loading ? (
          <NextPage key={loaded.next} query={"?" + params} viewer={viewer} append={append} />
        ) : (
          <button type="button" className="guest-load-more" onClick={() => setLoading(true)}>
            Load more vehicles
          </button>
        ))}
      <p className="guest-summary">
        {loaded.hits.length.toLocaleString("en-US")} of {loaded.total.toLocaleString("en-US")}{" "}
        vehicles
      </p>
    </>
  );
}
