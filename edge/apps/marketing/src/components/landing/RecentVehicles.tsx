import { ArrowUpRight, Pause, Play } from "lucide-react";
import AutoScroll from "embla-carousel-auto-scroll";
import useEmblaCarousel from "embla-carousel-react";
import { useInView } from "./use-in-view.ts";
import { useEffect, useRef, useState } from "react";
import { ArrivalPhoto } from "./ArrivalPhoto.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardContent } from "../ui/card.tsx";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";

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
      className="py-6 sm:py-10"
    >
      <div className="shell flex flex-col gap-5">
        <div className="flex items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h2
              id="recent-vehicles-title"
              className="text-xl font-semibold tracking-tight sm:text-2xl"
            >
              Fresh arrivals
            </h2>
            <p className="text-muted-foreground text-sm">
              Recently indexed donor vehicles from across our yard network.
            </p>
          </div>
          {!reducedMotion && vehicles.length > 1 && (
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              onClick={() => setPaused(!paused)}
              aria-label={paused ? "Play recent vehicles" : "Pause recent vehicles"}
              aria-pressed={paused}
            >
              {paused ? <Play /> : <Pause />}
            </Button>
          )}
        </div>
        {vehicles.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No recent vehicles to show.{" "}
            <a href="/search" className="text-foreground font-medium underline underline-offset-4">
              Search the inventory
            </a>
            .
          </p>
        ) : (
          <div
            ref={viewportRef}
            className="recent-vehicles overflow-hidden py-1"
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") setHovered(true);
            }}
            onPointerLeave={() => setHovered(false)}
            onFocusCapture={() => setPaused(true)}
          >
            <div className="-ml-4 flex touch-pan-y touch-pinch-zoom">
              {vehicles.map((vehicle, index) => {
                const title = `${vehicle.year} ${VehicleName.display(vehicle.make)} ${VehicleName.display(vehicle.model)}`;

                return (
                  <a
                    key={index}
                    href={vehicle.yardHref ?? `/search?q=${encodeURIComponent(title)}`}
                    rel={vehicle.yardHref ? undefined : "nofollow"}
                    draggable={false}
                    className="group block min-w-0 flex-[0_0_16.5rem] pl-4 outline-none sm:flex-[0_0_19rem]"
                  >
                    <Card className="h-full gap-0 py-0 transition-colors hover:ring-foreground/25">
                      <ArrivalPhoto
                        key={vehicle.imageUrl}
                        src={vehicle.imageUrl}
                        eager={index < 6}
                      />
                      <CardContent className="flex flex-1 flex-col gap-1.5 p-4">
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-foreground line-clamp-2 text-sm leading-snug font-medium sm:text-base">
                            {title}
                          </span>
                          <ArrowUpRight
                            className="text-muted-foreground group-hover:text-foreground mt-0.5 size-4 shrink-0"
                            aria-hidden="true"
                          />
                        </div>
                        <p className="text-muted-foreground truncate text-xs sm:text-sm">
                          {vehicle.city}, {vehicle.state}
                        </p>
                        {vehicle.lastChecked && (
                          <Badge
                            variant="outline"
                            className="text-muted-foreground mt-1 font-normal"
                          >
                            {vehicle.lastChecked}
                          </Badge>
                        )}
                        <div className="text-muted-foreground mt-auto flex items-center justify-between gap-2 pt-3 text-xs">
                          <span>Indexed</span>
                          <Badge variant="secondary" className="tabular-nums">
                            <time dateTime={vehicle.indexedAt}>
                              {new Date(vehicle.indexedAt).toLocaleDateString("en-US", {
                                month: "short",
                                day: "numeric",
                                timeZone: "UTC",
                              })}
                            </time>
                          </Badge>
                        </div>
                      </CardContent>
                    </Card>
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
