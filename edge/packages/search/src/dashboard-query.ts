import { searchSort } from "./search-sort.ts";
import type { BuyerAccess } from "./buyer-access.ts";
import { guestText, InvalidDashboardSearch } from "./guest-text.ts";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { alertVinGroups } from "./alert-vin-pattern.ts";
import { SearchUrl } from "./search-url.ts";
import { SearchSpec } from "./search.ts";
import { typedYears } from "./typed-years.ts";

const coordinate = (min: number, max: number) =>
  Schema.Finite.check(Schema.isBetween({ minimum: min, maximum: max }));

const Point = Schema.Struct({ lat: coordinate(-90, 90), lng: coordinate(-180, 180) });

// The replay schema accepts 20 words. Guest input has the production keyword byte
// limit, which permits more short words and is checked after expression compilation.
const GuestSpec = Schema.Struct({
  ...SearchSpec.fields,
  terms: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9]+$/u))),
});

const hours = { "24h": 24, "48h": 48, "7d": 168 } as const;

const fail = (message: string) => new InvalidDashboardSearch({ message });
const authority = ["tier", "access", "hiddenSources", "offset", "hitsPerPage", "length"];

export function dashboardQuery(
  params: URLSearchParams,
  now: number,
  knownYards: readonly string[] = [],
  tier: BuyerAccess["tier"] = "free",
) {
  return Effect.gen(function* () {
    const paid = tier !== "free";
    const rawPage = params.get("page");
    const page = rawPage === null ? 0 : Number(rawPage);

    if (
      rawPage !== null &&
      (!paid ||
        params.getAll("page").length !== 1 ||
        !/^(0|[1-9][0-9]*)$/u.test(rawPage) ||
        !Number.isSafeInteger(page * 24))
    )
      return yield* fail("The requested page is invalid for this search.");

    if (
      params.toString().length > 8192 ||
      params.has("page[]") ||
      authority.some((key) => params.has(key) || params.has(key + "[]"))
    )
      return yield* fail("Search URL exceeds its limit or contains a server-owned setting.");

    const url = SearchUrl.parse(params, knownYards);
    const query = url.query?.trim() ?? "";

    if (!url.expression && new TextEncoder().encode(query).length > 512)
      return yield* fail("Keep the search under 512 bytes.");
    const vinGroups = url.expression ? null : alertVinGroups(query);
    const latest = new Date(now).getUTCFullYear() + 1;
    const text = url.expression ? { query, range: null } : typedYears(query, latest);

    if (!url.expression && !vinGroups && /[[\]*]/u.test(query))
      return yield* fail("Supply a 17-position VIN pattern with at least one fixed position.");
    const keywords = yield* guestText(vinGroups ? "" : text.query, Boolean(url.expression), paid);
    const years = [url.minYear, url.maxYear].filter((v) => v !== undefined).sort((a, b) => a - b);
    const min = url.minYear === undefined ? null : (years[0] ?? null);
    const max = url.maxYear === undefined ? null : (years.at(-1) ?? null);
    const types = url.yardTypes ?? ["self_service"];
    const scoped = paid || url.arrivalWindow ? url.facets : undefined;
    const second = Math.floor(now / 1000);

    const rawSort = url.sort ?? "newest";
    const sort = searchSort(rawSort);

    if (!sort) return yield* fail("Unknown search sort.");

    const spec = yield* Schema.decodeUnknownEffect(GuestSpec)({
      terms: keywords.words,
      sort: sort === "newest" && query === "" ? sort : undefined,
      makes: [],
      models: [],
      yardNames: scoped?.yards ?? [],
      service: types.length === 1 ? types[0] : null,
      earliestArrival: url.arrivalWindow ? second - hours[url.arrivalWindow] * 3600 : null,
      minimumYear: text.range ? Math.max(min ?? 1900, text.range[0]) : min,
      maximumYear: text.range ? Math.min(max ?? latest, text.range[1]) : max,
      page: 0,
      hitsPerPage: 24,
    }).pipe(
      Effect.mapError(() => fail("The query or filter count exceeds the supported search limits.")),
    );

    const lat = params.get("lat");
    const lng = params.get("lng");

    const point =
      lat !== null && lng !== null && lat.trim() && lng.trim()
        ? { lat: Number(lat), lng: Number(lng) }
        : null;

    if ((lat !== null || lng !== null) && !Schema.is(Point)(point))
      return yield* fail("Supply a valid latitude and longitude pair.");
    const states = scoped?.states?.map((value) => value.toLowerCase()) ?? [];
    const sources = scoped?.sources?.filter(Schema.is(IngestionSource)) ?? [];

    const makes = paid ? (scoped?.makes ?? []).map((v) => v.toLowerCase()) : [];
    const colors = paid ? (scoped?.colors ?? []).map((v) => v.toLowerCase()) : [];
    const drivetrains = paid ? (scoped?.drivetrains ?? []).map((v) => v.toLowerCase()) : [];
    const transmissions = paid ? (scoped?.transmissions ?? []).map((v) => v.toLowerCase()) : [];
    const engines = paid ? (scoped?.engines ?? []).map((v) => v.toLowerCase()) : [];

    const trims = paid
      ? (scoped?.trims ?? []).flatMap((v) => {
          const normalized = v.trim().toLowerCase();

          return normalized ? [normalized] : [];
        })
      : [];

    if (
      [states, sources, makes, colors, drivetrains, transmissions, engines, trims].some(
        (values) => values.length > 100,
      )
    )
      return yield* fail("Use at most 100 values in each search filter.");

    return {
      spec,
      sort,
      page,
      makes,
      colors,
      states,
      sources,
      drivetrains,
      transmissions,
      engines,
      trims,
      includeBothServices: types.length === 2,
      upperArrival: url.arrivalWindow ? second : null,
      keywords,
      vinGroups,
      origin: point,
      radius: url.radius ?? null,
      typedYearQuery: text.range !== null ? text.query : null,
      hasUrlYearFilter: url.minYear !== undefined || url.maxYear !== undefined,
    };
  });
}
