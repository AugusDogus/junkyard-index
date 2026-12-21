import { IngestionSource, sourceDisplayNames } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import { X } from "lucide-react";
import type { SearchUrl } from "@junkyard-index/search/url";
import type { Preference } from "./location.tsx";

type Chip = { label: string; remove(): void };

export function ActiveFilters({
  paid,
  search,
  place,
  change,
  clear,
}: {
  paid: boolean;
  search: SearchUrl;
  place: Preference | null;
  change(next: SearchUrl): void;
  clear(): void;
}) {
  const chips: Chip[] = [];
  const window = search.arrivalWindow;

  if (window)
    chips.push({
      label: { "7d": "Last 7 days", "24h": "Last 24 hours", "48h": "Last 48 hours" }[window],
      remove() {
        const next = { ...search };
        delete next.arrivalWindow;
        change(next);
      },
    });

  if (search.radius) {
    const label = "Within " + search.radius + " mi";

    const origin = search.area
      ? " of saved location"
      : place?.mode === "zip"
        ? " of " + place.zipCode
        : "";

    chips.push({
      label: label + origin,
      remove() {
        const next = { ...search };
        delete next.radius;
        delete next.area;
        change(next);
      },
    });
  }

  const types = search.yardTypes ?? ["self_service"];

  if (types.length !== 1 || types[0] !== "self_service") {
    const label =
      ["All yards", "Full-service only", "Full-service included"][types.length] ?? "All yards";

    chips.push({
      label,
      remove() {
        const next = { ...search };
        delete next.yardTypes;
        change(next);
      },
    });
  }

  if (search.minYear || search.maxYear) {
    const first = search.minYear ?? 1900;
    const last = search.maxYear ?? new Date().getUTCFullYear() + 1;
    chips.push({
      label: first === last ? String(first) : first + " to " + last,
      remove() {
        const next = { ...search };
        delete next.minYear;
        delete next.maxYear;
        change(next);
      },
    });
  }

  if ((paid || window) && search.facets) {
    for (const key of paid
      ? ([
          "makes",
          "drivetrains",
          "transmissions",
          "engines",
          "trims",
          "colors",
          "states",
          "yards",
          "sources",
        ] as const)
      : (["states", "yards", "sources"] as const)) {
      const values = search.facets[key];

      if (!values?.length) continue;
      const single = values[0];

      const label =
        paid && key === "sources"
          ? values.length === 1 && Schema.is(IngestionSource)(single)
            ? sourceDisplayNames[single]
            : values.length + " sources"
          : values.length > 2
            ? values.length + " " + key
            : values.join(", ");

      chips.push({
        label,
        remove() {
          const facets = { ...search.facets };
          delete facets[key];
          change({ ...search, facets });
        },
      });
    }
  }

  if (!chips.length) return null;

  return (
    <div role="group" aria-label="Active filters" className="guest-chips">
      {chips.map((chip) => (
        <button
          type="button"
          key={chip.label}
          aria-label={"Remove " + chip.label}
          onClick={chip.remove}
        >
          {chip.label}
          <X aria-hidden="true" />
        </button>
      ))}
      {chips.length > 1 && (
        <button type="button" className="guest-chip-clear" onClick={clear}>
          Clear all
        </button>
      )}
    </div>
  );
}
