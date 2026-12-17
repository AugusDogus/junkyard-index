import { LocateFixed } from "lucide-react";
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
    <div className="border-border text-muted-foreground border-t px-4 py-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span>{location ? "Nearest first" : "Every indexed yard"}</span>
        <div className="flex items-center gap-1">
          <a
            href="/junkyards"
            className="hover:text-foreground inline-flex h-8 items-center px-2 underline-offset-4 hover:underline"
          >
            By state
          </a>
          <button
            type="button"
            className={mapButton("ghost", "h-8 gap-1.5 px-2 text-xs")}
            disabled={locating}
            onClick={requestLocation}
          >
            <LocateFixed className="size-3.5" aria-hidden="true" />
            {locating ? "Locating…" : "Use my location"}
          </button>
        </div>
      </div>
      {locationError && (
        <p role="status" className="text-foreground mt-1 mb-1 text-pretty">
          {locationError}
        </p>
      )}
    </div>
  );
}
