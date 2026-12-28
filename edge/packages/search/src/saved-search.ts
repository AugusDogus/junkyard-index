import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import { alertVinGroups } from "./alert-vin-pattern.ts";
import { conjunctions } from "./expression-clauses.ts";
import { legacyTerms } from "./legacy-query-terms.ts";
import { parseExpression } from "./search-expression.ts";
import { searchSort } from "./search-sort.ts";
import type { SearchUrl } from "./search-url.ts";
import { YardType } from "./search-yard-type.ts";

export { buildSearchTokenGroups, compileQueryWords } from "./query-aliases.ts";

const latestYear = () => new Date().getUTCFullYear() + 1;
const optional = Schema.optionalKey;
const names = optional(Schema.Array(Schema.String));

const year = optional(
  Schema.Int.check(Schema.makeFilter((value) => value >= 1886 && value <= latestYear())),
);

const area = Schema.Struct({
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  radiusMiles: Schema.Literals([25, 50, 100, 250, 500]),
});

function compiled(input: string) {
  const parsed = parseExpression(input);

  if (!parsed.success) return null;
  const clauses = conjunctions(parsed.value);

  if (
    !clauses ||
    clauses.some(
      (clause) => clause.some((c) => c.field === "year") && clause.some((c) => c.field !== "year"),
    )
  )
    return null;
  const words: string[] = [];
  const filters = [];

  for (const clause of clauses) {
    const [first] = clause;

    if (clause.length === 1 && first?.field === "text") {
      words.push(
        (first.comparison === "not" ? "-" : "") +
          (/^[\p{L}\p{N}_]+$/u.test(first.value) ? first.value : JSON.stringify(first.value)),
      );
    } else
      filters.push(
        clause.map((c) => ({
          ...c,
          value: c.field === "text" ? c.value.toLocaleLowerCase("en-US") : c.value,
        })),
      );
  }

  const query = words.join(" ");

  if (new TextEncoder().encode(query).length > 512) return null;

  return { query, filters };
}

export const SavedSearchFilters = Schema.Struct({
  makes: names,
  colors: names,
  states: names,
  salvageYards: names,
  sources: optional(Schema.Array(IngestionSource)),
  drivetrains: names,
  transmissions: names,
  engines: names,
  trims: names,
  yardTypes: optional(Schema.Array(YardType)),
  expression: optional(Schema.String.check(Schema.makeFilter((text) => compiled(text) !== null))),
  vinPattern: optional(
    Schema.String.check(
      Schema.makeFilter((text) => text.length <= 85 && alertVinGroups(text) !== null),
    ),
  ),
  minYear: year,
  maxYear: year,
  arrivalWindow: optional(Schema.Literals(["24h", "48h", "7d"])),
  near: optional(area),
  sortBy: optional(Schema.String),
}).check(
  Schema.makeFilter(
    (filters) => filters.expression === undefined || filters.vinPattern === undefined,
  ),
);

export type SavedSearchFilters = typeof SavedSearchFilters.Type;

const id = Schema.NonEmptyString;
const name = Schema.NonEmptyString.check(Schema.isMaxLength(100));

const draft = {
  name,
  query: Schema.String.check(
    Schema.makeFilter(
      (query) => new TextEncoder().encode(query).length <= 512 && legacyTerms(query).success,
    ),
  ),
  filters: SavedSearchFilters,
  emailAlertsEnabled: optional(Schema.Boolean),
  discordAlertsEnabled: optional(Schema.Boolean),
};

const validText = (item: { query: string; filters: SavedSearchFilters }) =>
  item.filters.expression === undefined || item.query.trim() === "";

export const SavedSearchCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("create"), ...draft }).check(Schema.makeFilter(validText)),
  Schema.Struct({ action: Schema.Literal("update"), id, ...draft }).check(
    Schema.makeFilter(validText),
  ),
  Schema.Struct({
    action: Schema.Literal("alerts"),
    id,
    channel: Schema.Literals(["email", "discord"]),
    enabled: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("copy"), id, name }),
  Schema.Struct({ action: Schema.Literal("delete"), id }),
]);

export type SavedSearchCommand = typeof SavedSearchCommand.Type;

const requestId = Schema.String.check(Schema.isUUID(4));

/**
 * Saves a search that nobody looked at again before it was sent, so it cannot turn on alerts. The
 * request id becomes the search's id: sending it twice saves it once.
 */
export const SaveSearchOnce = Schema.Struct({
  action: Schema.Literal("save_once"),
  requestId,
  name,
  query: draft.query,
  filters: draft.filters,
}).check(Schema.makeFilter(validText));

export type SaveSearchOnce = typeof SaveSearchOnce.Type;

const knownTier = Schema.Literals(["free", "lite", "full"]);

export const SaveOnceResult = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("saved"), id, name, tier: knownTier }),
  Schema.Struct({ outcome: Schema.Literal("already_saved"), id, name, tier: knownTier }),
  /** A free account's one search is another one. It was left alone. */
  Schema.Struct({ outcome: Schema.Literal("limit") }),
]);

export type SaveOnceResult = typeof SaveOnceResult.Type;

export const SavedSearchRow = Schema.Struct({
  id,
  name: Schema.String,
  query: Schema.String,
  filters: SavedSearchFilters,
  emailAlertsEnabled: Schema.Boolean,
  discordAlertsEnabled: Schema.Boolean,
});

export type SavedSearchRow = typeof SavedSearchRow.Type;

export const NearbySavedSearchBounty = Schema.Struct({
  id: Schema.NonEmptyString,
  partName: Schema.NonEmptyString,
  yearMin: Schema.Int,
  yearMax: Schema.Int,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  pullerPayoutCents: Schema.Int,
  shippingCents: Schema.Int,
  distanceMiles: Schema.NullOr(Schema.Int),
});

export type NearbySavedSearchBounty = typeof NearbySavedSearchBounty.Type;

export const SavedSearchState = Schema.Union([
  Schema.Struct({ owner: Schema.Literal("vercel") }),
  Schema.Struct({
    owner: Schema.Literal("candidate"),
    tier: Schema.Literals(["unconfirmed", "free", "lite", "full"]),
    discordReady: Schema.Boolean,
    searches: Schema.Array(SavedSearchRow),
  }),
]);

export type SavedSearchState = typeof SavedSearchState.Type;

/** Older saved rows with no yard type include every yard. A fresh URL defaults to self-service. */
export function savedSearchUrl(query: string, filters: SavedSearchFilters): SearchUrl {
  const url: SearchUrl = { yardTypes: filters.yardTypes ?? [] };
  const text = filters.expression ?? filters.vinPattern ?? query;

  if (text)
    url.query =
      filters.expression === undefined && alertVinGroups(text) ? text.trim().toUpperCase() : text;

  if (filters.expression !== undefined) url.expression = true;

  if (filters.minYear && filters.minYear !== 1900) url.minYear = filters.minYear;

  if (filters.maxYear && filters.maxYear !== latestYear()) url.maxYear = filters.maxYear;

  if (filters.arrivalWindow) url.arrivalWindow = filters.arrivalWindow;

  if (filters.near) {
    url.area = { lat: filters.near.lat, lng: filters.near.lng };
    url.radius = filters.near.radiusMiles;
  }

  const facets: NonNullable<SearchUrl["facets"]> = {};

  for (const key of [
    "makes",
    "colors",
    "states",
    "sources",
    "drivetrains",
    "transmissions",
    "engines",
    "trims",
  ] as const)
    if (filters[key]?.length) facets[key] = filters[key];

  if (filters.salvageYards?.length) facets.yards = filters.salvageYards;

  if (Object.keys(facets).length) url.facets = facets;
  const sort = searchSort(filters.sortBy ?? "newest");

  if (sort && sort !== "newest") url.sort = sort;

  return url;
}

export function savedSearchCriteria(url: SearchUrl) {
  const { facets, area, radius, expression } = url;
  const text = url.query?.trim() ?? "";

  // The production save dialog treats a VIN-shaped draft as a VIN. The command
  // schema then rejects incomplete patterns instead of saving them as keywords.
  const vin =
    !expression &&
    (["[", "]", "*"].some((symbol) => text.includes(symbol)) ||
      (text.length === 17 && !/\s/u.test(text)));

  const years = url.minYear !== undefined || url.maxYear !== undefined;
  const yardTypes = url.yardTypes ?? ["self_service"];

  const filters: SavedSearchFilters = {
    ...(expression ? { expression: text } : vin ? { vinPattern: text.toUpperCase() } : {}),
    ...(facets?.makes?.length && { makes: facets.makes }),
    ...(facets?.colors?.length && { colors: facets.colors }),
    ...(facets?.states?.length && { states: facets.states }),
    ...(facets?.yards?.length && { salvageYards: facets.yards }),
    ...(facets?.sources?.length && { sources: facets.sources.filter(Schema.is(IngestionSource)) }),
    ...(facets?.drivetrains?.length && { drivetrains: facets.drivetrains }),
    ...(facets?.transmissions?.length && { transmissions: facets.transmissions }),
    ...(facets?.engines?.length && { engines: facets.engines }),
    ...(facets?.trims?.length && { trims: facets.trims }),
    ...(yardTypes.length && { yardTypes }),
    ...(years && { minYear: url.minYear ?? 1900, maxYear: url.maxYear ?? latestYear() }),
    ...(area && radius && { near: { ...area, radiusMiles: radius } }),
    ...(url.arrivalWindow && { arrivalWindow: url.arrivalWindow }),
    sortBy: searchSort(url.sort ?? "newest") ?? "newest",
  };

  return { query: expression || vin ? "" : text, filters };
}

export const RADIUS_LOCATION_REQUIRED_MESSAGE =
  "Choose a location first to save a radius search, or remove the radius filter.";

export function withSearchOrigin(search: SearchUrl, origin: SearchUrl["area"] | null): SearchUrl {
  return search.radius && !search.area && origin
    ? { ...search, area: { lat: origin.lat, lng: origin.lng } }
    : search;
}

export function radiusNeedsLocation(url: Pick<SearchUrl, "radius" | "area">): boolean {
  return Boolean(url.radius && !url.area);
}

export type SavedSearchCriteriaResult =
  | {
      readonly ok: true;
      readonly query: string;
      readonly filters: SavedSearchFilters;
    }
  | {
      readonly ok: false;
      readonly reason: "missing_location";
      readonly message: string;
    };

export function resolveSavedSearchCriteria(url: SearchUrl): SavedSearchCriteriaResult {
  if (radiusNeedsLocation(url)) {
    return {
      ok: false,
      reason: "missing_location",
      message: RADIUS_LOCATION_REQUIRED_MESSAGE,
    };
  }

  return { ok: true, ...savedSearchCriteria(url) };
}

export const ALERT_TARGET_REQUIRED_MESSAGE = "Add a car first, so we know what to alert you about.";

export function hasSavedSearchAlertTarget(
  query: string,
  filters: SavedSearchFilters,
  latest = latestYear(),
): boolean {
  if (query.trim().length > 0) return true;

  if (filters.expression && filters.expression.trim().length > 0) return true;

  if (filters.vinPattern && filters.vinPattern.trim().length > 0) return true;

  const hasValue = (values: readonly string[] | undefined) =>
    Boolean(values?.some((value) => value.trim().length > 0));

  if (
    hasValue(filters.makes) ||
    hasValue(filters.colors) ||
    hasValue(filters.states) ||
    hasValue(filters.salvageYards) ||
    hasValue(filters.sources) ||
    hasValue(filters.drivetrains) ||
    hasValue(filters.transmissions) ||
    hasValue(filters.engines) ||
    hasValue(filters.trims)
  ) {
    return true;
  }

  if (filters.near !== undefined) return true;

  const fullRange = filters.minYear === 1900 && filters.maxYear === latest;

  if (!fullRange && (filters.minYear !== undefined || filters.maxYear !== undefined)) return true;

  return false;
}

export function savedSearchCriteriaKey(
  query: string,
  filters: SavedSearchFilters,
  latest = latestYear(),
) {
  const canonical = (values: readonly string[] | undefined) =>
    [...new Set((values ?? []).map((s) => s.trim()).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b),
    );

  const fullRange = filters.minYear === 1900 && filters.maxYear === latest;

  const inverted =
    filters.minYear !== undefined &&
    filters.maxYear !== undefined &&
    filters.minYear > filters.maxYear;

  return JSON.stringify({
    query: query.trim(),
    arrivalWindow: filters.arrivalWindow,
    near: filters.near && [filters.near.lat, filters.near.lng, filters.near.radiusMiles],
    expression: filters.expression === undefined ? undefined : compiled(filters.expression),
    vinPattern: filters.vinPattern?.trim().toUpperCase(),
    makes: canonical(filters.makes),
    colors: canonical(filters.colors),
    states: canonical(filters.states),
    salvageYards: canonical(filters.salvageYards),
    sources: canonical(filters.sources),
    drivetrains: canonical(filters.drivetrains),
    transmissions: canonical(filters.transmissions),
    engines: canonical(filters.engines),
    trims: canonical(filters.trims),
    yardTypes: canonical(filters.yardTypes),
    minYear: fullRange ? undefined : inverted ? filters.maxYear : filters.minYear,
    maxYear: fullRange ? undefined : inverted ? filters.minYear : filters.maxYear,
  });
}
