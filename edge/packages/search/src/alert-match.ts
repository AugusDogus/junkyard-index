import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { AlertCard, alertPreview, previewLimit } from "./alert-preview.ts";
import { alertVinGroups } from "./alert-vin-pattern.ts";
import { vehicleSelection } from "./search.ts";

const names = Schema.optionalKey(Schema.Array(Schema.String));

const savedFilters = Schema.Struct({
  makes: names,
  colors: names,
  states: names,
  salvageYards: names,
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  drivetrains: names,
  transmissions: names,
  engines: names,
  trims: names,
  yardTypes: Schema.optionalKey(Schema.Array(Schema.Literals(["self_service", "full_service"]))),
  minYear: Schema.optionalKey(Schema.Int),
  maxYear: Schema.optionalKey(Schema.Int),
  arrivalWindow: Schema.optionalKey(Schema.Literals(["24h", "48h", "7d"])),
  vinPattern: Schema.optionalKey(Schema.String),
  // Legacy alerts always use the primary index, regardless of the UI sort.
  sortBy: Schema.optionalKey(Schema.String),
});

// This private replay accepts plain words. Reject advanced and year syntax
// before matching so unsupported searches can never look like completed scans.
const plainQuery = Schema.String.check(
  Schema.makeFilter((value) => {
    const words = value.trim() ? value.trim().split(/\s+/u) : [];

    return (
      value.length <= 512 &&
      words.length <= 20 &&
      words.every((w) => /^[a-z0-9]+$/iu.test(w) && !/^(?:and|or|not|\d{4})$/iu.test(w)) &&
      !(words.length > 1 && /^\d{2}$/u.test(words[0] ?? ""))
    );
  }),
);

export const AlertRequest = Schema.Struct({
  query: plainQuery,
  filters: savedFilters,
  hiddenSources: Schema.Array(IngestionSource),
  lastCheckedAtMs: Schema.NullOr(Schema.Int),
  checkedThroughMs: Schema.Int,
});

const Counts = Schema.Tuple([Schema.Struct({ n: Schema.Int })]);
const Cards = Schema.Array(Schema.Struct({ card: AlertCard }));

function normalized(values: readonly string[] | undefined) {
  return (values ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean);
}

/** The caller owns a repeatable-read snapshot spanning the count and preview. */
export function matchAlertInSnapshot(request: typeof AlertRequest.Type) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const f = request.filters;
    const upper = Math.floor(request.checkedThroughMs / 1000);

    const lower =
      request.lastCheckedAtMs === null ? null : Math.floor(request.lastCheckedAtMs / 1000);

    const windowHours = { "24h": 24, "48h": 48, "7d": 168 };

    const since =
      f.arrivalWindow === undefined ? null : upper - windowHours[f.arrivalWindow] * 3600;

    const years = [f.minYear, f.maxYear].filter((y) => y !== undefined).sort((a, b) => a - b);

    const base = yield* vehicleSelection(
      {
        terms: request.query.trim().toLowerCase().split(/\s+/u).filter(Boolean),
        makes: [],
        models: [],
        yardNames: normalized(f.salvageYards),
        service: null,
        earliestArrival: since,
        minimumYear: f.minYear === undefined ? null : (years[0] ?? null),
        maximumYear: f.maxYear === undefined ? null : (years.at(-1) ?? null),
        page: 0,
        hitsPerPage: previewLimit,
      },
      request.hiddenSources,
    );

    const clauses = [
      sql`first_seen <= ${upper}`,
      sql`(card->>'isMissing')::boolean IS FALSE AND (card->>'missingRunCount')::int = 0 AND card->>'missingSinceAt' IS NULL`,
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

    if (f.vinPattern) {
      const groups = alertVinGroups(f.vinPattern);

      if (!groups)
        return { matchedCount: 0, completion: { status: "complete" } as const, vehicles: [] };

      for (const group of groups)
        clauses.push(
          sql`vin_tokens && ARRAY[${sql.join(",", false)(group.map((token) => sql`${token}`))}]::text[]`,
        );
    }

    const where = sql`${base.where} ${base.filtered ? sql`AND` : sql`WHERE`} ${sql.and(clauses)}`;

    const [count] = yield* Schema.decodeUnknownEffect(Counts)(
      yield* sql`SELECT count(*)::int AS n FROM search.vehicle ${where}`,
    );

    const cards = yield* Schema.decodeUnknownEffect(Cards)(
      yield* sql`SELECT card FROM search.vehicle ${where} ORDER BY ${base.order} LIMIT ${previewLimit}`,
    );

    return {
      matchedCount: count.n,
      completion: { status: "complete" } as const,
      vehicles: cards.map(({ card }) => alertPreview(card)),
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
