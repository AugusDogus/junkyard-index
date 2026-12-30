import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { AlertCard, alertPreview, previewLimit } from "./alert-preview.ts";
import { alertVinGroups } from "./alert-vin-pattern.ts";
import { HiddenYard } from "./buyer-access.ts";
import { dashboardQuery } from "./dashboard-query.ts";
import { keywordClauses } from "./dashboard-search.ts";
import { SavedSearchFilters } from "./saved-search.ts";
import { vehicleSelection } from "./search.ts";
import { SearchUrl } from "./search-url.ts";
import { readPageFreshness, staleConfirmedAt } from "./yard-confirmation.ts";

export const AlertRequest = Schema.Struct({
  query: Schema.String,
  filters: SavedSearchFilters,
  hiddenSources: Schema.Array(IngestionSource),
  hiddenYards: Schema.optionalKey(Schema.Array(HiddenYard)),
  lastCheckedAtMs: Schema.NullOr(Schema.Int),
  checkedThroughMs: Schema.Int,
}).check(
  // Postgres refuses NUL characters, and one failed match would roll back every search in the
  // batch. The JSON text shows both a stored NUL and an expression's \u0000 escape.
  Schema.makeFilter(({ query, filters }) => !JSON.stringify([query, filters]).includes("\\u0000")),
);

const Counts = Schema.Tuple([Schema.Struct({ n: Schema.Int })]);
const Cards = Schema.Array(Schema.Struct({ card: AlertCard }));

function normalized(values: readonly string[] | undefined) {
  return (values ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean);
}

/** Reads the keywords, expression and years the way /search does. Fails where /search would. */
export function alertCriteria(request: typeof AlertRequest.Type) {
  const { expression, minYear, maxYear } = request.filters;

  const url = SearchUrl.format("", {
    query: expression ?? request.query,
    expression: expression !== undefined,
    ...(minYear !== undefined && { minYear }),
    ...(maxYear !== undefined && { maxYear }),
  });

  return dashboardQuery(new URLSearchParams(url), request.checkedThroughMs, [], "full");
}

/** The caller owns a repeatable-read snapshot spanning the count and preview. */
export function matchAlertInSnapshot(
  request: typeof AlertRequest.Type,
  yardConfirmedAt?: ReadonlyMap<string, number | null>,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const f = request.filters;
    const upper = Math.floor(request.checkedThroughMs / 1000);

    const lower =
      request.lastCheckedAtMs === null ? null : Math.floor(request.lastCheckedAtMs / 1000);

    const windowHours = { "24h": 24, "48h": 48, "7d": 168 };

    const since =
      f.arrivalWindow === undefined ? null : upper - windowHours[f.arrivalWindow] * 3600;

    const { spec, keywords, vinGroups } = yield* alertCriteria(request);

    const base = yield* vehicleSelection(
      {
        terms: spec.terms,
        ...(f.near && {
          radius: {
            lat: f.near.lat,
            lng: f.near.lng,
            meters: Math.round(f.near.radiusMiles * 1609.344),
          },
        }),
        makes: [],
        models: [],
        yardNames: normalized(f.salvageYards),
        service: null,
        earliestArrival: since,
        minimumYear: spec.minimumYear,
        maximumYear: spec.maximumYear,
        page: 0,
        hitsPerPage: previewLimit,
      },
      request.hiddenSources,
      request.hiddenYards ?? [],
      { termBreaks: keywords.wordBreaks },
    );

    const clauses = [
      sql`first_seen <= ${upper}`,
      sql`(card->>'isMissing')::boolean IS FALSE AND (card->>'missingRunCount')::int = 0 AND card->>'missingSinceAt' IS NULL`,
      ...keywordClauses(sql, keywords),
    ];

    if (lower !== null) clauses.push(sql`first_seen > ${lower} AND alert_eligible`);

    if (since !== null) clauses.push(sql`arrival_ts <= ${upper}`);
    const makes = normalized(f.makes);

    if (makes.length)
      clauses.push(
        sql`make_aliases && ARRAY[${sql.join(",", false)(makes.map((make) => sql`${make}`))}]::text[]`,
      );
    const colors = normalized(f.colors);

    if (colors.length) clauses.push(sql`lower(color) IN ${sql.in(colors)}`);
    const states = normalized(f.states);

    if (states.length) clauses.push(sql`lower(card->>'state') IN ${sql.in(states)}`);

    if (f.sources?.length) clauses.push(sql`source IN ${sql.in(f.sources)}`);

    const drivetrains = normalized(f.drivetrains);

    if (drivetrains.length) clauses.push(sql`lower(drivetrain) IN ${sql.in(drivetrains)}`);

    const transmissions = normalized(f.transmissions);

    if (transmissions.length)
      clauses.push(sql`lower(transmission_kind) IN ${sql.in(transmissions)}`);

    const engines = normalized(f.engines);

    if (engines.length)
      clauses.push(
        sql`EXISTS (SELECT FROM unnest(engine_specs) s WHERE lower(s) IN ${sql.in(engines)})`,
      );

    const trims = normalized(f.trims);

    if (trims.length) clauses.push(sql`trim_lower IN ${sql.in(trims)}`);

    if (f.yardTypes?.length)
      clauses.push(sql`(service = 'both' OR service IN ${sql.in(f.yardTypes)})`);

    const patternGroups = f.vinPattern ? alertVinGroups(f.vinPattern) : [];

    if (!patternGroups)
      return { matchedCount: 0, completion: { status: "complete" } as const, vehicles: [] };

    for (const group of [...patternGroups, ...(vinGroups ?? [])])
      clauses.push(
        sql`vin_tokens && ARRAY[${sql.join(",", false)(group.map((token) => sql`${token}`))}]::text[]`,
      );

    const where = sql`${base.where} ${base.filtered ? sql`AND` : sql`WHERE`} ${sql.and(clauses)}`;

    const [count] = yield* Schema.decodeUnknownEffect(Counts)(
      yield* sql`SELECT count(*)::int AS n FROM search.vehicle ${where}`,
    );

    const cards = yield* Schema.decodeUnknownEffect(Cards)(
      yield* sql`SELECT card FROM search.vehicle ${where} ORDER BY ${base.order} LIMIT ${previewLimit}`,
    );

    const distinctPairs = new Map<string, { readonly source: string; readonly code: string }>();

    for (const { card } of cards) {
      const key = `${card.source}:${card.locationCode}`;

      if (!distinctPairs.has(key))
        distinctPairs.set(key, { source: card.source, code: card.locationCode });
    }

    const { yards: confirmations, vehicles: vehicleLastSeen } = yield* readPageFreshness(
      [...distinctPairs.values()],
      cards.map(({ card }) => card.objectID),
      request.checkedThroughMs,
      yardConfirmedAt,
    );

    return {
      matchedCount: count.n,
      completion: { status: "complete" } as const,
      vehicles: cards.map(({ card }) =>
        alertPreview(
          card,
          staleConfirmedAt(
            confirmations,
            card.source,
            card.locationCode,
            request.checkedThroughMs,
            vehicleLastSeen.get(card.objectID),
          ),
        ),
      ),
    };
  });
}

export function matchAlert(request: typeof AlertRequest.Type) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        return yield* matchAlertInSnapshot(request);
      }),
    );
  });
}
