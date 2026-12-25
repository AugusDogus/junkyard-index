import "./yard-map.css";
import { mapButton } from "./map-classes.ts";
import { ArrowUpRight, ChevronDown, Search, X } from "lucide-react";
import {
  lazy,
  Suspense,
  useDeferredValue,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { YardLocationFooter } from "./YardLocationFooter.tsx";
import YardMapCanvas from "./YardMapCanvas.tsx";
import { YardLinks } from "./YardLinks.tsx";
import {
  yardMapLayoutClasses,
  type MapYard,
  type YardMapLayout,
  type YardMapPanel,
  type YardMapSelection,
} from "./yard-map-data.ts";
import { YardMapChoice } from "./YardMapChoice.tsx";
import { YardDirectory } from "./YardDirectory.tsx";
import { useApproximateLocation } from "./use-approximate-location.ts";
import { useYardMapUrlWrite } from "./use-yard-map-url-write.ts";
import { matchesYardFilter, sortYardsByDistance, type YardLocation } from "./yard-directory.ts";
import { classes as cn } from "./map-classes.ts";
import { YardMapUrl } from "./yard-map-url.ts";
import { YardPath } from "@junkyard-index/inventory/yard-path";

const YardLocationControls = lazy(() => import("./YardLocationControls.tsx"));

type YardMapProps = {
  yards: readonly MapYard[];
  vehicleCount: number;
  layout: YardMapLayout;
};

export function YardMap({ yards, vehicleCount, layout }: YardMapProps) {
  const [filter, setFilter] = useState("");
  const filterRef = useRef<HTMLInputElement>(null);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [panel, setPanel] = useState<YardMapPanel | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const selection = panel?.kind === "yard" ? panel.selection : null;
  const selected = selection?.yard ?? null;

  const setSelection = useCallback(
    (selection: YardMapSelection | null) => setPanel(selection && { kind: "yard", selection }),
    [],
  );

  const chooseYard = useCallback((yards: MapYard[]) => setPanel({ kind: "choice", yards }), []);

  const selectFromDirectory = useCallback(
    (yard: MapYard) => setSelection({ yard, focus: "zoom" }),
    [setSelection],
  );

  // The home page's map hydrates as the visitor reaches it, so they can be
  // typing here already. Take that text before a render resets the input.
  useLayoutEffect(() => {
    const input = filterRef.current;

    if (input && input === document.activeElement) setFilter(input.value);
  }, []);

  // On phones the card or list opens under the map, often below the fold.
  // Bring it into view so a tap visibly does something. Not when Back
  // restores it: the browser restores the scroll position then.
  useEffect(() => {
    const element = panelRef.current;

    if (!element || (panel?.kind === "yard" && panel.selection.focus === "keep")) {
      return;
    }

    // Measure in the next frame, with the layout the browser does anyway,
    // instead of forcing the map's layout right after the tap.
    const frame = window.requestAnimationFrame(() => {
      const box = element.getBoundingClientRect();

      if (box.top >= 0 && box.bottom <= window.innerHeight) return;
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      element.scrollIntoView({
        block: "nearest",
        behavior: reduceMotion ? "auto" : "smooth",
      });
    });

    return () => window.cancelAnimationFrame(frame);
  }, [panel]);

  // Back and shared links reopen the yard. With a saved view the map is
  // already there; a link with only the yard zooms to it.
  useLayoutEffect(() => {
    const key = YardMapUrl.yard(window.location.search);
    const yard = key && yards.find((yard) => YardPath.key(yard) === key);

    if (!yard) return;
    setSelection({
      yard,
      focus: YardMapUrl.view(window.location.search) ? "keep" : "zoom",
    });
  }, [yards, setSelection]);

  const selectedKey = selected && YardPath.key(selected);
  useYardMapUrlWrite(
    useCallback((search) => YardMapUrl.withYard(search, selectedKey), [selectedKey]),
  );
  const approximateLocation = useApproximateLocation();
  // The location controls report the visitor's chosen location, which falls
  // back to the approximate one; until they load, the approximate one sorts.
  const [chosenLocation, setLocation] = useState<YardLocation | null>(null);
  const [locating, setLocating] = useState(false);
  const location = chosenLocation ?? approximateLocation;

  // The IP location arrives after hydration and only reorders the directory,
  // so the visitor keeps their scroll and focus. A location they chose (saved
  // or shared) differs from it and starts the directory from the top.
  const chosenKey =
    chosenLocation &&
    (chosenLocation.lat !== approximateLocation?.lat ||
      chosenLocation.lng !== approximateLocation.lng)
      ? `${chosenLocation.lat}:${chosenLocation.lng}`
      : "approximate";

  // The location controls load on desktop, or once a phone visitor opens the
  // directory or asks for their location. Each request bumps the token.
  const [locationReady, setLocationReady] = useState(false);
  const [locationRequest, setLocationRequest] = useState(0);

  const requestLocation = useCallback(() => {
    setLocationReady(true);
    setLocationRequest((count) => count + 1);
  }, []);

  // A closed phone directory does not need account lookup, tRPC, or toasts.
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1024px)");

    const loadDesktopLocation = () => {
      if (media.matches) setLocationReady(true);
    };

    loadDesktopLocation();
    media.addEventListener("change", loadDesktopLocation);

    return () => media.removeEventListener("change", loadDesktopLocation);
  }, []);

  const deferredFilter = useDeferredValue(filter.trim().toLowerCase());
  const sorted = useMemo(() => sortYardsByDistance(yards, location), [yards, location]);

  const filtered = useMemo(
    () => sorted.filter((yard) => matchesYardFilter(yard, deferredFilter)),
    [sorted, deferredFilter],
  );

  return (
    <section
      id="yards"
      aria-labelledby="yard-map-title"
      className="bg-card text-card-foreground overflow-hidden rounded-xl ring-1 ring-foreground/10"
    >
      <a
        href="#recent-vehicles"
        className="focus:outline-ring sr-only focus:not-sr-only focus:block focus:p-4 focus:outline-2"
      >
        Skip map
      </a>
      <div className="border-border flex min-h-14 flex-wrap items-center justify-between gap-3 border-b px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id="yard-map-title" className="text-foreground text-base font-semibold">
            Yard map
          </h2>
          <span className="text-muted-foreground text-xs tabular-nums sm:text-sm">
            {yards.length.toLocaleString("en-US")} yards · {vehicleCount.toLocaleString("en-US")}{" "}
            vehicles
          </span>
        </div>
        <a
          href="/request-yard"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap underline-offset-4 hover:underline sm:text-sm"
        >
          <span>Request a yard</span>
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </a>
      </div>
      <div
        className={cn(
          "grid grid-cols-[minmax(0,1fr)] overflow-hidden lg:grid-cols-[minmax(0,1fr)_360px]",
          yardMapLayoutClasses[layout].layout,
        )}
      >
        {/* Phones show the yard card under the map, not over the pin. */}
        <div className="relative isolate flex min-w-0 flex-col">
          <div className={cn("relative min-w-0", yardMapLayoutClasses[layout].canvas)}>
            <YardMapCanvas
              yards={filtered}
              filterKey={deferredFilter}
              selection={selection}
              onSelect={setSelection}
              onChoose={chooseYard}
              location={chosenKey === "approximate" ? null : chosenLocation}
              locating={locating}
              onLocate={requestLocation}
            />
          </div>
          {panel && (
            <div
              ref={panelRef}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setPanel(null);
                }
              }}
              className="bg-popover text-popover-foreground border-border relative z-10 border-t p-4 pr-11 sm:absolute sm:top-3 sm:left-3 sm:w-80 sm:rounded-xl sm:border-0 sm:shadow-lg sm:ring-1 sm:ring-foreground/10"
            >
              {panel.kind === "yard" ? (
                <YardDetails yard={panel.selection.yard} />
              ) : (
                <YardMapChoice
                  yards={panel.yards}
                  onPick={(yard) => setSelection({ yard, focus: "center" })}
                />
              )}
              <button
                aria-label={
                  panel.kind === "yard" ? "Close yard details" : "Close the list of yards here"
                }
                onClick={() => setPanel(null)}
                className={mapButton("ghost", "absolute top-2.5 right-2.5 size-7 rounded-full")}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          )}
          {/* Says what a tap opened, wherever the panel sits on screen. */}
          <p aria-live="polite" className="sr-only">
            {panel?.kind === "yard" &&
              `${panel.selection.yard.name}, ${panel.selection.yard.city}, ${panel.selection.yard.state}: details shown.`}
            {panel?.kind === "choice" &&
              `${panel.yards.length} yards here. Pick one from the list.`}
          </p>
        </div>
        <div className="bg-card border-border flex min-h-0 min-w-0 flex-col border-t lg:border-t-0 lg:border-l">
          <div className="flex min-h-12 items-center justify-between gap-2 px-4 pt-3 pb-2">
            <h3 className="text-sm font-medium">Yard directory</h3>
            <button
              type="button"
              className={mapButton("outline", "h-8 px-3 has-[>svg]:px-2.5 gap-1.5 lg:hidden")}
              aria-expanded={directoryOpen}
              aria-controls="yard-directory"
              onClick={() => {
                setDirectoryOpen(!directoryOpen);
                setLocationReady(true);
              }}
            >
              {directoryOpen ? "Hide" : "Browse"}
              <ChevronDown className={cn(directoryOpen && "rotate-180")} aria-hidden="true" />
            </button>
          </div>
          <div
            id="yard-directory"
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col lg:flex",
              directoryOpen ? "flex" : "hidden",
            )}
          >
            <div className="border-border border-b px-4 pb-3">
              <label htmlFor="yard-filter" className="sr-only">
                Find a yard by name, city, or state abbreviation
              </label>
              <div className="relative">
                <Search
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  ref={filterRef}
                  id="yard-filter"
                  type="search"
                  autoCorrect="off"
                  spellCheck={false}
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && filter) {
                      event.preventDefault();
                      setFilter("");
                    }
                  }}
                  placeholder="City, state, or yard (TX, LKQ…)"
                  className="border-input bg-background placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-10 w-full min-w-0 rounded-lg border py-1 pr-9 pl-9 text-base shadow-xs transition-[color,box-shadow] outline-none focus-visible:ring-3 pointer-fine:md:text-sm [&::-webkit-search-cancel-button]:hidden"
                />
                {filter && (
                  <button
                    type="button"
                    aria-label="Clear the yard filter"
                    onClick={() => setFilter("")}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:outline-ring absolute top-1/2 right-1.5 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-md outline-none focus-visible:outline-2"
                  >
                    <X className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>
              <p aria-live="polite" className="text-muted-foreground mt-2 text-xs tabular-nums">
                {deferredFilter
                  ? `${filtered.length.toLocaleString("en-US")} of ${yards.length.toLocaleString("en-US")} yards`
                  : `${yards.length.toLocaleString("en-US")} yards${location ? ", nearest first" : ""}`}
              </p>
            </div>
            <YardDirectory
              key={`${deferredFilter}:${chosenKey}`}
              yards={filtered}
              selected={selected}
              onSelect={selectFromDirectory}
              location={location}
            />
            <Suspense
              fallback={
                <YardLocationFooter
                  location={location}
                  requestLocation={requestLocation}
                  locating={false}
                  locationError={null}
                />
              }
            >
              {locationReady ? (
                <YardLocationControls
                  approximateLocation={approximateLocation}
                  onLocation={setLocation}
                  onLocating={setLocating}
                  requestToken={locationRequest}
                />
              ) : (
                <YardLocationFooter
                  location={location}
                  requestLocation={requestLocation}
                  locating={false}
                  locationError={null}
                />
              )}
            </Suspense>
          </div>
        </div>
      </div>
    </section>
  );
}

/** The open yard's card: name, address, size and its links. */
function YardDetails({ yard }: { yard: MapYard }) {
  return (
    <>
      <p className="text-foreground text-sm leading-snug font-semibold text-pretty">{yard.name}</p>
      <p className="text-muted-foreground mt-1 text-xs text-pretty">
        {yard.address ? `${yard.address}, ` : ""}
        {yard.city}, {yard.state}
      </p>
      <p className="mt-3 flex items-baseline gap-1.5">
        <span className="text-2xl leading-none font-semibold tracking-tight tabular-nums">
          {yard.vehicleCount.toLocaleString("en-US")}
        </span>
        <span className="text-muted-foreground text-xs">
          {yard.vehicleCount === 1 ? "vehicle on the lot" : "vehicles on the lot"}
        </span>
      </p>
      <div className="border-border mt-3 border-t pt-3">
        <YardLinks yard={yard} variant="full" />
      </div>
    </>
  );
}
