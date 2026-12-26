import { IngestionSource, sourceDisplayNames } from "@junkyard-index/inventory/source";
import type { SearchUrl } from "@junkyard-index/search/url";
import { Schema } from "effect";

type FacetMap = NonNullable<SearchUrl["facets"]>;

export type FacetKey = keyof FacetMap;

const SCOPE_FACET_KEYS = ["states", "yards", "sources"] as const satisfies readonly FacetKey[];

const POWER_FACET_KEYS = [
  "makes",
  "colors",
  "drivetrains",
  "transmissions",
  "engines",
  "trims",
] as const satisfies readonly FacetKey[];

const ARRIVAL_WINDOW_LABELS = {
  "24h": "Last 24 hours",
  "48h": "Last 48 hours",
  "7d": "Last 7 days",
} as const satisfies Record<NonNullable<SearchUrl["arrivalWindow"]>, string>;

export function formatArrivalWindowLabel(window: NonNullable<SearchUrl["arrivalWindow"]>): string {
  return ARRIVAL_WINDOW_LABELS[window];
}

export function formatYardTypesLabel(yardTypes: SearchUrl["yardTypes"]): string | null {
  const types = new Set(yardTypes ?? ["self_service"]);

  if (types.size === 0) return "All yards";

  if (types.size === 1) return types.has("full_service") ? "Full-service only" : null;

  return "Full-service included";
}

export function formatFacetLabel(key: FacetKey, values: readonly string[]): string {
  const single = values[0];

  if (key === "sources") {
    if (values.length === 1 && single !== undefined && Schema.is(IngestionSource)(single)) {
      return sourceDisplayNames[single];
    }

    if (values.length === 2) {
      return values
        .map((value) => (Schema.is(IngestionSource)(value) ? sourceDisplayNames[value] : value))
        .join(", ");
    }

    return values.length + " sources";
  }

  return values.length > 2 ? values.length + " " + key : values.join(", ");
}

function joinSummary(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";

  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;

  return `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
}

export interface LockedUrlFilters {
  readonly labels: readonly string[];
  readonly summary: string;
  readonly canUnlockWith7d: boolean;
  readonly clearLocked: (search: SearchUrl) => SearchUrl;
}

export function describeLockedUrlFilters(
  search: SearchUrl,
  paid: boolean,
): LockedUrlFilters | null {
  if (paid || !search.facets) return null;

  const lockedKeys: FacetKey[] = [];
  let hasLockedScope = false;
  let hasLockedPower = false;

  if (!search.arrivalWindow) {
    for (const key of SCOPE_FACET_KEYS) {
      const values = search.facets[key];

      if (values && values.length > 0) {
        lockedKeys.push(key);
        hasLockedScope = true;
      }
    }
  }

  for (const key of POWER_FACET_KEYS) {
    const values = search.facets[key];

    if (values && values.length > 0) {
      lockedKeys.push(key);
      hasLockedPower = true;
    }
  }

  if (lockedKeys.length === 0) return null;

  const labels = lockedKeys.map((key) => formatFacetLabel(key, search.facets?.[key] ?? []));

  return {
    labels,
    summary: joinSummary(labels),
    canUnlockWith7d: hasLockedScope && !hasLockedPower && !search.arrivalWindow,
    clearLocked(current: SearchUrl): SearchUrl {
      if (!current.facets) return current;
      const nextFacets: FacetMap = { ...current.facets };

      for (const key of lockedKeys) delete nextFacets[key];

      const hasRemaining = Object.values(nextFacets).some((values) => (values?.length ?? 0) > 0);
      const next: SearchUrl = { ...current };

      if (hasRemaining) next.facets = nextFacets;
      else delete next.facets;

      return next;
    },
  };
}
