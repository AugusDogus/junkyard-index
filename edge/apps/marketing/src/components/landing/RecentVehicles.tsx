import { ArrowUpRight, Pause, Play } from "lucide-react";
import AutoScroll from "embla-carousel-auto-scroll";
import useEmblaCarousel from "embla-carousel-react";
import { useInView } from "./use-in-view.ts";
import { useEffect, useRef, useState } from "react";
import { ArrivalPhoto } from "./ArrivalPhoto.tsx";

import { VehicleName } from "@junkyard-index/inventory/vehicle-name";

/**
 * The visitor's reduced-motion setting, or null until the browser answers.
 * motion's useReducedMotion reads matchMedia during the first client render,
 * so a visitor who prefers reduced motion hydrated a pause button the server
 * never rendered and the page threw a hydration error.
 */
function usePrefersReducedMotion(): boolean | null {
  const [reduced, setReduced] = useState<boolean | null>(null);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(media.matches);
    const listener = (event: MediaQueryListEvent) => setReduced(event.matches);
    media.addEventListener("change", listener);

    return () => media.removeEventListener("change", listener);
  }, []);

  return reduced;
}

export function RecentVehicles({
  vehicles,
}: {
  vehicles: readonly {
    year: number;
    make: string;
    model: string;
    city: string;
    state: string;
    imageUrl: string | null;
    indexedAt: string;
    lastChecked: string | null;
    yardHref: string | null;
  }[];
}) {
  const ref = useRef<HTMLElement>(null);
  const inView = useInView(ref);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const reducedMotion = usePrefersReducedMotion();

  const [autoScroll] = useState(() =>
    AutoScroll({
      speed: 0.85,
      startDelay: 0,
      playOnInit: false,
      stopOnInteraction: true,
    }),
  );

  const [viewportRef, carousel] = useEmblaCarousel(
    {
      loop: true,
      align: "start",
      dragFree: true,
      duration: reducedMotion ? 0 : 25,
    },
    [autoScroll],
  );

  useEffect(() => {
    if (!carousel) return;

    const syncPlayback = () => {
      if (inView && !paused && !hovered && reducedMotion === false) {
        autoScroll.play();
      } else {
        autoScroll.stop();
      }
    };

    const pauseForInteraction = () => setPaused(true);
    syncPlayback();
    carousel.on("reInit", syncPlayback).on("pointerDown", pauseForInteraction);

    return () => {
      carousel.off("reInit", syncPlayback).off("pointerDown", pauseForInteraction);
      autoScroll.stop();
    };
  }, [carousel, autoScroll, inView, paused, hovered, reducedMotion]);

  return (
    <section
      id="recent-vehicles"
      tabIndex={-1}
      ref={ref}
      aria-labelledby="recent-vehicles-title"
      aria-roledescription="carousel"
      className="bg-board text-board-ink border-rule-strong border-y py-12 sm:py-16"
    >
      <div className="shell">
        <div className="mb-7 flex items-end justify-between gap-6">
          <div>
            <h2 id="recent-vehicles-title" className="text-section leading-[1.06] font-semibold">
              Recently indexed vehicles
            </h2>
            <p className="text-board-muted mt-1.5 text-sm">
              Fresh arrivals pulled from yard inventory feeds.
            </p>
          </div>
          {!reducedMotion && vehicles.length > 1 && (
            <button
              type="button"
              onClick={() => setPaused(!paused)}
              aria-label={paused ? "Play recent vehicles" : "Pause recent vehicles"}
              aria-pressed={paused}
              className="board-step border-board-rule bg-board-2 text-board-ink hover:border-board-ink focus-visible:outline-figure inline-flex size-11 shrink-0 cursor-pointer items-center justify-center border outline-none active:translate-y-px focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-solid [&_svg]:size-4"
            >
              {paused ? <Play /> : <Pause />}
            </button>
          )}
        </div>
        {vehicles.length === 0 ? (
          <p className="text-board-muted text-lead">
            No recent vehicles to show.{" "}
            <a
              href="/search"
              className="text-board-ink focus-visible:outline-figure underline underline-offset-[0.3em] focus-visible:outline-2 focus-visible:outline-solid"
            >
              Search the inventory
            </a>
            .
          </p>
        ) : (
          <div
            ref={viewportRef}
            className="recent-vehicles border-board-rule overflow-hidden border-l"
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") setHovered(true);
            }}
            onPointerLeave={() => setHovered(false)}
            onFocusCapture={() => setPaused(true)}
          >
            <div className="flex touch-pan-y touch-pinch-zoom">
              {vehicles.map((vehicle, index) => {
                const title = `${vehicle.year} ${VehicleName.display(vehicle.make)} ${VehicleName.display(vehicle.model)}`;

                return (
                  <a
                    key={index}
                    // The yard's page lists the car, newest first. A search
                    // result page is noindexed, so crawlers skip it.
                    href={vehicle.yardHref ?? `/search?q=${encodeURIComponent(title)}`}
                    rel={vehicle.yardHref ? undefined : "nofollow"}
                    draggable={false}
                    className="board-step border-board-rule hover:bg-board-2 focus-visible:outline-figure group flex min-w-0 flex-[0_0_16rem] flex-col border-y border-r outline-none focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-solid sm:flex-[0_0_19rem]"
                  >
                    <ArrivalPhoto key={vehicle.imageUrl} src={vehicle.imageUrl} />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-4">
                      <p className="flex items-start justify-between gap-3">
                        <span className="line-clamp-2 text-base leading-snug font-semibold">
                          {title}
                        </span>
                        <ArrowUpRight
                          className="text-board-muted group-hover:text-board-ink mt-0.5 size-4 shrink-0"
                          aria-hidden="true"
                        />
                      </p>
                      <p className="text-board-muted truncate text-sm">
                        {vehicle.city}, {vehicle.state}
                      </p>
                      {vehicle.lastChecked && (
                        <p className="border-board-warning text-board-warning font-mono self-start border px-1.5 py-0.5 text-[11px] font-medium">
                          {vehicle.lastChecked}
                        </p>
                      )}
                      <p className="text-board-muted mt-auto flex items-baseline justify-between gap-2 pt-3 text-xs">
                        <span>Indexed</span>
                        <time
                          dateTime={vehicle.indexedAt}
                          className="text-figure font-mono text-lg leading-none font-medium tabular-nums"
                        >
                          {new Date(vehicle.indexedAt).toLocaleDateString("en-US", {
                            month: "short",
                            day: "numeric",
                            timeZone: "UTC",
                          })}
                        </time>
                      </p>
                    </div>
                  </a>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
