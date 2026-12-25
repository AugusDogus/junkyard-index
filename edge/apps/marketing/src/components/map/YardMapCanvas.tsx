import { classes as cn } from "./map-classes.ts";
import { nextYardPin } from "./yard-map-focus.ts";
import { YardMapMarker } from "./yard-map-marker.ts";
import { YardMapUrl } from "./yard-map-url.ts";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { LocateFixed, LoaderCircle, Minus, Plus, Scan } from "lucide-react";
import { Map as TileMap } from "pigeon-maps";
import { YardMapTile, YardMapTilesReady } from "./YardMapTile.tsx";
import { yardTileProvider } from "./yard-map-tiles.ts";
import { useYardMapUrlWrite } from "./use-yard-map-url-write.ts";
import { useYardMapView } from "./use-yard-map-view.ts";
import { useYardMapWheel } from "./use-yard-map-wheel.ts";
import { YardMapMarkerCanvas } from "./YardMapMarkerCanvas.tsx";
import { YardMapPin } from "./YardMapPin.tsx";
import { YardMapPinLayer, yardMapPinAnchor, yardMapPinOffset } from "./YardMapPinLayer.tsx";
import { YardMapStaticDots } from "./YardMapStaticDots.tsx";
import {
  type CSSProperties,
  type MouseEvent,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { MapYard, YardMapSelection } from "./yard-map-data.ts";
import type { YardLocation } from "./yard-directory.ts";
import {
  getYardMapFitCss,
  getYardMapView,
  hasMapCoordinates,
  isLower48,
  projectYardLocation,
  type YardMapFrame,
  type YardMapView,
} from "./yard-map-projection.ts";

/**
 * Interactive pins mounted per task once the map has its real size. Mounting
 * all 450 in one task blocked the main thread past a long task on a phone;
 * the canvas draws every yard meanwhile.
 */
const PIN_BATCH = 64;

/** The unfiltered overview the visitor picked: the lower 48, or every yard. */
type YardMapScope = Exclude<YardMapFrame, "matches">;

/** The yards a locate frames around the visitor, nearest first. */
const LOCATE_NEIGHBORS = 5;

/** One button in a floating control group. */
const mapControl =
  "text-foreground hover:bg-muted focus-visible:outline-ring inline-flex size-9 items-center justify-center transition-colors outline-none first:rounded-t-[inherit] last:rounded-b-[inherit] focus-visible:outline-2 focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4";

const YardMapCanvas = memo(function YardMapCanvas({
  yards,
  filterKey,
  selection,
  onSelect,
  onChoose,
  location,
  locating,
  onLocate,
}: {
  /** The yards the directory filter matches, nearest first when located. */
  yards: readonly MapYard[];
  /** The directory filter, empty when it shows every yard. A change refits the map. */
  filterKey: string;
  selection: YardMapSelection | null;
  onSelect: (selection: YardMapSelection | null) => void;
  /** A tap landed on several stacked dots; offer these yards to pick from. */
  onChoose: (yards: MapYard[]) => void;
  /** Where the visitor is, once known, and whether a locate is in progress. */
  location: YardLocation | null;
  locating: boolean;
  /** Ask for the visitor's precise location. */
  onLocate: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pins = useMemo(() => yards.filter(hasMapCoordinates), [yards]);
  const selected = selection?.yard ?? null;
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  // The canvas draws the markers once it has run; until then, and without
  // script, plain static dots stand in.
  const [markersDrawn, setMarkersDrawn] = useState(false);
  const onMarkersDrawn = useCallback(() => setMarkersDrawn(true), []);

  const hoverYard = useCallback((key: string, hovered: boolean) => {
    setHoveredKey((current) => (hovered ? key : current === key ? null : current));
  }, []);

  const markerRefs = useRef(new Map<string, HTMLButtonElement>());
  // A mouse click in the map lets the plain wheel zoom until the pointer
  // leaves; until then the wheel scrolls the page past the map.
  const [wheelZoom, setWheelZoom] = useState(false);
  const mapRef = useRef<TileMap>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  // An estimate until the layout effect measures the canvas. The page is
  // served from the CDN, so it can't depend on the visitor's device; the fit
  // scale below frames the same bounds on a phone until then.
  const [size, setSize] = useState({
    width: 900,
    height: 400,
    measured: false,
  });

  const [tileError, setTileError] = useState(false);
  const [tilesReady, setTilesReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let frame: number | undefined;
    // Paint the hero in its final font before starting the decorative tile requests.
    void document.fonts.ready.then(() => {
      if (cancelled) return;
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          if (!cancelled) setTilesReady(true);
        });
      });
    });

    return () => {
      cancelled = true;

      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, []);

  const [scope, setScope] = useState<YardMapScope>("lower48");
  const frame: YardMapFrame = filterKey ? "matches" : scope;
  // Alaska and Hawaii sit outside the default frame; offer them only when indexed.
  const hasOutlying = useMemo(() => pins.some((yard) => !isLower48(yard)), [pins]);

  const overview = useMemo(
    () => getYardMapView(yards, size.width, size.height, frame),
    [yards, size.width, size.height, frame],
  );

  const { view, requestView, syncView, loading, loadError } = useYardMapView(
    overview,
    size.width,
    size.height,
  );

  const [showLoading, setShowLoading] = useState(false);

  useEffect(() => {
    if (!loading) {
      setShowLoading(false);

      return;
    }

    const timeout = window.setTimeout(() => setShowLoading(true), 200);

    return () => window.clearTimeout(timeout);
  }, [loading]);

  const current = view ?? overview;
  useYardMapWheel(frameRef, mapRef, { enabled: wheelZoom, view: current, onView: syncView });

  // Pins move only when the zoom or the anchor's grid cell changes.
  const {
    center: [anchorLat, anchorLng],
    zoom: anchorZoom,
  } = yardMapPinAnchor(current);

  const liveAnchor = useMemo(
    (): YardMapView => ({ center: [anchorLat, anchorLng], zoom: anchorZoom }),
    [anchorLat, anchorLng, anchorZoom],
  );

  // A zoom's first frame draws the map and the marker canvas; the pins
  // follow in a background render, and their layer keeps them aligned with
  // the map until then.
  const anchor = useDeferredValue(liveAnchor);
  const points = useMemo(() => pins.map(projectYardLocation), [pins]);

  const activeKey = pins.some((yard) => YardPath.key(yard) === focusedKey)
    ? focusedKey
    : pins[0]
      ? YardPath.key(pins[0])
      : null;

  /**
   * A pointer tap selects the yard under it. On stacked dots it lists the
   * few yards the tap covers, or zooms in on a crowd too long to list.
   * Keyboard activation picks the focused yard.
   */
  // The latest values `activate` reads, so it can stay one function: a new
  // one would redraw every memoized pin on each zoom and on first measure.
  const tapContext = useRef({ pins, points, zoom: current.zoom, size });
  useLayoutEffect(() => {
    tapContext.current = { pins, points, zoom: current.zoom, size };
  });

  const activate = useCallback(
    (yard: MapYard, event: MouseEvent<HTMLButtonElement>) => {
      const { pins, points, zoom, size } = tapContext.current;
      // Other pins are placed from the tapped one by projection: reading
      // each pin's box would lay out hundreds of them on every tap.
      const box = event.currentTarget.getBoundingClientRect();
      const origin = projectYardLocation(yard);
      const scale = 2 ** (zoom - 2);

      const tapped =
        event.detail === 0
          ? [yard]
          : YardMapMarker.hits(
              pins.flatMap((pin, index) => {
                const point = points[index];

                return point
                  ? [
                      {
                        key: pin,
                        x: box.left + box.width / 2 + (point.x - origin.x) * scale,
                        y: box.top + box.height / 2 + (point.y - origin.y) * scale,
                      },
                    ]
                  : [];
              }),
              { x: event.clientX, y: event.clientY },
            );

      const [first, ...others] = tapped.length > 0 ? tapped : [yard];

      if (!first) return;
      const action = YardMapMarker.tap(1 + others.length, zoom);

      if (action === "select") onSelect({ yard: first, focus: "center" });
      else if (action === "choose") onChoose([first, ...others]);
      else {
        requestView(YardMapMarker.frame([first, ...others], zoom, size.width, size.height));
      }
    },
    // onSelect, onChoose and requestView are stable callbacks.
    [onSelect, onChoose, requestView],
  );

  const registerPin = useCallback((key: string, button: HTMLButtonElement | null) => {
    if (button) markerRefs.current.set(key, button);
    else markerRefs.current.delete(key);
  }, []);

  const placed = useMemo(
    () =>
      pins.map((yard) => ({
        yard,
        key: YardPath.key(yard),
        ...yardMapPinOffset(yard, anchor),
      })),
    [pins, anchor],
  );

  // Built once per settled view, so Pigeon's per-frame redraws of the
  // layer reuse these elements; a tap redraws only the pins it changes.
  const pinElements = useMemo(
    () =>
      placed.map(({ yard, key, x, y }) => (
        <YardMapPin
          key={key}
          yard={yard}
          x={x}
          y={y}
          tabIndex={key === activeKey ? 0 : -1}
          register={registerPin}
          onFocusYard={setFocusedKey}
          onHoverYard={hoverYard}
          selected={selected === yard}
          onSelect={activate}
        />
      )),
    [placed, selected, activeKey, activate, registerPin, hoverYard],
  );

  const [mountedPins, setMountedPins] = useState(0);
  useEffect(() => {
    if (!size.measured || mountedPins >= pins.length) return;

    const timeout = window.setTimeout(() =>
      startTransition(() => setMountedPins((count) => count + PIN_BATCH)),
    );

    return () => window.clearTimeout(timeout);
  }, [size.measured, mountedPins, pins.length]);

  const mountedPinElements = useMemo(
    () => pinElements.slice(0, mountedPins),
    [pinElements, mountedPins],
  );

  // Back and shared links return to the same view. Before paint, so a
  // client-side Back never shows the overview first.
  useLayoutEffect(() => {
    const restored = YardMapUrl.view(window.location.search);

    if (restored) syncView(restored);
  }, [syncView]);

  useYardMapUrlWrite(useCallback((search) => YardMapUrl.withView(search, view), [view]));

  // Match getYardMapView's narrow or wide overview before the actual size is
  // known. A container query picks the frame, so a wrong size guess does
  // not change the framing on hydration.
  const fit = useMemo(
    () =>
      view
        ? null
        : {
            wide: getYardMapFitCss(yards, overview, false, frame),
            narrow: getYardMapFitCss(yards, overview, true, frame),
          },
    [yards, overview, view, frame],
  );

  const mapStyle = {
    width: size.width,
    height: size.height,
    translate: "calc(-50% + var(--yard-map-x)) calc(-50% + var(--yard-map-y))",
    scale: "var(--yard-map-scale)",
    "--yard-map-wide-scale": fit?.wide.scale ?? "1",
    "--yard-map-wide-x": fit?.wide.x ?? "0px",
    "--yard-map-wide-y": fit?.wide.y ?? "0px",
    "--yard-map-narrow-scale": fit?.narrow.scale ?? "1",
    "--yard-map-narrow-x": fit?.narrow.x ?? "0px",
    "--yard-map-narrow-y": fit?.narrow.y ?? "0px",
  } satisfies CSSProperties & Record<`--yard-map-${string}`, string>;

  useLayoutEffect(() => {
    const container = containerRef.current;

    if (!container) return;
    setSize({
      width: container.clientWidth,
      height: container.clientHeight,
      measured: true,
    });

    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0 && entry.contentRect.height > 0) {
        setSize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
          measured: true,
        });
      }
    });

    observer.observe(container);

    return () => observer.disconnect();
  }, []);

  // Closing the yard card keeps the view; only the overview control resets it.
  useEffect(() => {
    if (!selection || !hasMapCoordinates(selection.yard)) return;
    const { yard, focus } = selection;

    if (focus === "zoom") {
      requestView({ center: [yard.lat, yard.lng], zoom: 9 });
    } else if (focus === "center") {
      requestView((pending) => ({
        zoom: (pending ?? overview).zoom,
        center: [yard.lat, yard.lng],
      }));
    }
    // Not on `overview`: it changes with the map's size, which must not
    // re-center the map.
  }, [selection, requestView]);

  const showOverview = () => {
    onSelect(null);
    requestView(null);
  };

  // A new filter or overview frames its yards, even after the visitor panned.
  // Not on the first render, which keeps a view restored from the URL.
  const fitTarget = `${frame}:${filterKey}`;
  const fitted = useRef(fitTarget);
  useEffect(() => {
    if (fitted.current === fitTarget) return;
    fitted.current = fitTarget;
    setHoveredKey(null);
    requestView(null);
  }, [fitTarget, requestView]);

  // A locate frames the visitor and their nearest yards once the location
  // arrives. The first location after the press counts, even if it matches
  // the approximate one already shown.
  const locatePending = useRef(false);
  const locateLat = location?.lat ?? null;
  const locateLng = location?.lng ?? null;
  useEffect(() => {
    if (!locatePending.current || locating || locateLat === null || locateLng === null) return;
    locatePending.current = false;
    const here = { lat: locateLat, lng: locateLng };
    // `pins` is nearest first once a location is known.
    const nearby = pins.slice(0, LOCATE_NEIGHBORS);

    requestView(YardMapMarker.frame([here, ...nearby], 3, size.width, size.height));
    // Only a new location or the end of a locate frames; not a resize.
  }, [locating, locateLat, locateLng, pins, requestView]);

  const locate = () => {
    locatePending.current = true;
    onLocate();
  };

  // The hovered pin's place in the map, for its tooltip, by projection from
  // the live view: the pins' own boxes move a render later.
  const hovered = hoveredKey ? pins.find((yard) => YardPath.key(yard) === hoveredKey) : undefined;

  const tip =
    hovered && hovered !== selected
      ? (() => {
          const point = projectYardLocation(hovered);
          const center = projectYardLocation({ lat: current.center[0], lng: current.center[1] });
          const scale = 2 ** (current.zoom - 2);

          return {
            yard: hovered,
            x: size.width / 2 + (point.x - center.x) * scale,
            y: size.height / 2 + (point.y - center.y) * scale,
          };
        })()
      : null;

  const locationPoint =
    location && hasMapCoordinates(location) ? yardMapPinOffset(location, anchor) : null;

  const zoomBy = (amount: number) => {
    requestView((pending) => {
      const target = pending ?? overview;

      return {
        ...target,
        zoom: Math.max(1, Math.min(18, target.zoom + amount)),
      };
    });
  };

  return (
    <div
      ref={containerRef}
      className="yard-map focus-visible:outline-focus relative h-full overflow-hidden outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
      style={{ containerType: "size" }}
      role="region"
      tabIndex={pins.length === 0 ? 0 : -1}
      aria-label="Map of indexed junkyard locations"
      aria-description="Use arrow keys to move between yard pins, Enter to select, Shift and arrow keys to pan, plus and minus to zoom, and Home to return to the overview."
      onErrorCapture={() => setTileError(true)}
      onPointerDown={(event) => {
        if (event.pointerType === "mouse") setWheelZoom(true);
      }}
      onPointerLeave={() => {
        setWheelZoom(false);
        setHoveredKey(null);
      }}
      onKeyDown={(event) => {
        const pinIndex = pins.findIndex(
          (yard) => markerRefs.current.get(YardPath.key(yard)) === event.target,
        );

        if (event.target !== event.currentTarget && pinIndex < 0) return;
        const next = !event.shiftKey ? nextYardPin(pinIndex, pins.length, event.key) : null;
        const yard = next === null ? undefined : pins[next];

        if (yard) {
          event.preventDefault();
          const key = YardPath.key(yard);
          setFocusedKey(key);
          requestView({ ...current, center: [yard.lat, yard.lng] });
          markerRefs.current.get(key)?.focus({ preventScroll: true });

          return;
        }

        const offsets = new Map<string, [number, number]>([
          ["ArrowLeft", [-80, 0]],
          ["ArrowRight", [80, 0]],
          ["ArrowUp", [0, -80]],
          ["ArrowDown", [0, 80]],
        ]);

        const offset = offsets.get(event.key);

        if (offset) {
          event.preventDefault();

          const center = mapRef.current?.pixelToLatLng([
            size.width / 2 + offset[0],
            size.height / 2 + offset[1],
          ]);

          if (center) requestView({ ...current, center });
        } else if (event.key === "+" || event.key === "=" || event.key === "-") {
          event.preventDefault();
          zoomBy(event.key === "-" ? -1 : 1);
        } else if (event.key === "Home") {
          event.preventDefault();
          showOverview();
        }
      }}
    >
      <div
        ref={frameRef}
        // 640px is the narrow width in yard-map-projection.
        className="yard-map-frame absolute top-1/2 left-1/2 [--yard-map-scale:var(--yard-map-wide-scale)] [--yard-map-x:var(--yard-map-wide-x)] [--yard-map-y:var(--yard-map-wide-y)] @max-[640px]:[--yard-map-scale:var(--yard-map-narrow-scale)] @max-[640px]:[--yard-map-x:var(--yard-map-narrow-x)] @max-[640px]:[--yard-map-y:var(--yard-map-narrow-y)]"
        style={mapStyle}
        aria-busy={loading}
      >
        <YardMapTilesReady.Provider value={tilesReady}>
          <TileMap
            // Pigeon keeps the previous zoom's tiles while new ones load. Start
            // over at the measured size, so the estimate's tiles never load.
            key={size.measured ? "measured" : "estimate"}
            ref={mapRef}
            width={size.width}
            height={size.height}
            center={current.center}
            zoom={current.zoom}
            provider={yardTileProvider}
            tileComponent={YardMapTile}
            boxClassname="yard-map-tiles"
            animate={false}
            zoomSnap={false}
            metaWheelZoom={!wheelZoom}
            metaWheelZoomWarning="Click the map or hold Ctrl or ⌘ to zoom"
            twoFingerDrag
            onBoundsChanged={({ center, zoom, initial }) => {
              if (
                !initial &&
                (Math.abs(zoom - current.zoom) > 0.000001 ||
                  Math.abs(center[0] - current.center[0]) > 0.000001 ||
                  Math.abs(center[1] - current.center[1]) > 0.000001)
              ) {
                syncView({ center, zoom });
              }
            }}
            attribution={false}
          >
            <YardMapMarkerCanvas
              pins={pins}
              selectedKey={selected ? YardPath.key(selected) : null}
              hoveredKey={hoveredKey}
              measured={size.measured}
              onDrawn={onMarkersDrawn}
            />
            <YardMapPinLayer anchor={anchor.center} view={anchor}>
              {markersDrawn ? null : <YardMapStaticDots pins={pins} view={anchor} />}
              {locationPoint && (
                <span
                  aria-hidden="true"
                  className="yard-map-you"
                  style={{ left: locationPoint.x, top: locationPoint.y }}
                />
              )}
              {/* Interactive pins mount in batches at the map's real
              size, so the server's HTML, hydration and the first style
              pass stay light. */}
              {mountedPinElements}
            </YardMapPinLayer>
          </TileMap>
        </YardMapTilesReady.Provider>
      </div>
      {tip && (
        <div aria-hidden="true" className="yard-map-tip" style={{ left: tip.x, top: tip.y }}>
          <p className="max-w-56 truncate font-medium">{tip.yard.name}</p>
          <p className="text-muted-foreground tabular-nums">
            {tip.yard.city}, {tip.yard.state} · {tip.yard.vehicleCount.toLocaleString("en-US")}{" "}
            {tip.yard.vehicleCount === 1 ? "vehicle" : "vehicles"}
          </p>
        </div>
      )}
      {!filterKey && hasOutlying && (
        <div
          role="group"
          aria-label="Map area"
          className="yard-map-control absolute top-3 right-3 flex p-0.5 text-xs font-medium"
        >
          {(
            [
              ["lower48", "Lower 48"],
              ["all", "All yards"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={scope === value}
              title={value === "all" ? "Include Alaska and Hawaii" : "Contiguous US and Canada"}
              onClick={() => {
                setScope(value);
                onSelect(null);
              }}
              className={cn(
                "focus-visible:outline-ring h-7 rounded-md px-2.5 transition-colors outline-none focus-visible:outline-2",
                scope === value
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="absolute right-3 bottom-8 flex flex-col items-end gap-2">
        <div className="yard-map-control flex flex-col">
          <button
            type="button"
            className={mapControl}
            aria-label="Show my location"
            title="Show my location"
            disabled={locating}
            onClick={locate}
          >
            {locating ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <LocateFixed aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className={cn(mapControl, "border-border border-t")}
            aria-label="Reset the map view"
            title="Reset view"
            onClick={showOverview}
          >
            <Scan aria-hidden="true" />
          </button>
        </div>
        <div className="yard-map-control flex flex-col">
          <button
            type="button"
            className={mapControl}
            aria-label="Zoom in"
            title="Zoom in"
            disabled={current.zoom >= 18}
            onClick={() => zoomBy(1)}
          >
            <Plus aria-hidden="true" />
          </button>
          <button
            type="button"
            className={cn(mapControl, "border-border border-t")}
            aria-label="Zoom out"
            title="Zoom out"
            disabled={current.zoom <= 1}
            onClick={() => zoomBy(-1)}
          >
            <Minus aria-hidden="true" />
          </button>
        </div>
      </div>
      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
        className="bg-background/80 text-muted-foreground hover:text-foreground focus-visible:outline-ring absolute right-0 bottom-0 rounded-tl-md px-1.5 py-0.5 text-[11px] backdrop-blur-sm focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        © OpenStreetMap contributors
      </a>
      {(loading ? showLoading : tileError || loadError) && (
        <p role="status" className="yard-map-control absolute bottom-3 left-3 max-w-60 p-3 text-xs">
          {loading
            ? "Loading map…"
            : loadError
              ? "This map area could not load. Your previous view is preserved. Try zooming again or choose another yard."
              : "Map tiles could not load. You can still browse every yard in the location list."}
        </p>
      )}
    </div>
  );
});

export default YardMapCanvas;
