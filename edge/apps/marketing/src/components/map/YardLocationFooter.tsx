import { mapButton } from "./map-classes.ts";
import type { useYardLocation } from "./use-yard-location.ts";

export type YardLocationState = ReturnType<typeof useYardLocation>;

export function YardLocationFooter({
  location,
  requestLocation,
  locating,
  locationError,
}: YardLocationState) {
  return (
    <div className="border-rule-strong text-ink-2 border-t px-4 py-1.5 text-sm">
      <div className="flex items-center justify-between gap-2">
        <a
          href="/junkyards"

          className="hover:text-signal underline underline-offset-4"
        >
          {location ? "Nearest first" : "All yards"}
        </a>
        <button
          type="button"
          className={mapButton("ghost", "gap-1.5 h-9 px-2")}
          disabled={locating}
          onClick={requestLocation}
        >
          {locating ? "Locating…" : "Use my location"}
        </button>
      </div>
      {locationError && (
        <p role="status" className="mt-2 mb-1 text-pretty">
          {locationError}
        </p>
      )}
    </div>
  );
}
