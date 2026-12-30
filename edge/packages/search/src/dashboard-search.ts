import { Effect, Schema } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import type { BuyerAccess, HiddenYard } from "./buyer-access.ts";
import { buyerPagination } from "./buyer-access.ts";
import { defaultCountRows } from "./default-count.ts";
import { expressionFilter } from "./expression-filter.ts";
import { fullServiceOldestPage } from "./full-service-oldest.ts";
import { dashboardQuery } from "./dashboard-query.ts";
import { phraseFields } from "./phrase-index.ts";
import { GuestPageRows } from "./search-page.ts";
import type { FilterRecovery, FilterRecoveryKind } from "./filter-recovery.ts";
import { isVinTerm, vehicleSelection } from "./search.ts";
import { atMatchPoint, vehicleMatchReady } from "./vehicle-match.ts";
import { readPageFreshness, staleConfirmedAt } from "./yard-confirmation.ts";
import { atNearbyYard, nearbyYardPairs, nearbyYards, yardPairClause } from "./yard-point.ts";

/**
 * Keep the composite (source, location_code) IN predicate small enough that
 * Postgres plans a BitmapOr over newest_yard cheaply. Above this many yards
 * the radius filter barely narrows the inventory, and the IN list stops
 * paying for itself, so we fall back to the near-CTE join alone.
 */
const MAX_YARD_PAIRS_IN_FILTER = 300;

export { InvalidDashboardSearch } from "./guest-text.ts";

interface DashboardSearchPage {
  readonly nbHits: number;
  readonly hits: readonly Schema.JsonObject[];
  readonly extraFullServiceCount: number;
  readonly filterRecovery?: FilterRecovery;
}

const isString = Schema.is(Schema.String);

export function searchGuest(
  params: URLSearchParams,
  now: number,
  hiddenSources: BuyerAccess["hiddenSources"],
  hiddenYards: readonly HiddenYard[] = [],
  yardConfirmedAt?: ReadonlyMap<string, number | null>,
) {
  return searchDashboard(
    params,
    now,
    { tier: "free", hiddenSources, ...(hiddenYards.length ? { hiddenYards } : undefined) },
    yardConfirmedAt,
  );
}

/** The quoted, excluded, alternative and field terms that vehicleSelection does not cover. */
export function keywordClauses(
  sql: SqlClient.SqlClient,
  keywords: Effect.Success<ReturnType<typeof dashboardQuery>>["keywords"],
) {
  const clauses = keywords.fields.map((clause) =>
    sql.or(clause.map((condition) => expressionFilter(sql, condition))),
  );

  for (const term of keywords.exact) {
    const fields = phraseFields(sql);

    const phrase = sql`EXISTS (SELECT FROM unnest(${fields}) field
        WHERE to_tsvector('simple',field) @@ phraseto_tsquery('simple',${term.value}))`;

    // The index narrows positive phrases. Field boundaries and word positions
    // stay authoritative in the exact check. An excluded phrase can match
    // most of the inventory, so it retains the direct field test.
    clauses.push(
      term.excluded
        ? sql`NOT ${phrase}`
        : sql`(search.phrase_document(${fields}) @@ plainto_tsquery('simple',${term.value}) AND ${phrase})`,
    );
  }

  for (const alternatives of keywords.alternatives)
    clauses.push(
      sql.or(
        alternatives.map((term) => {
          const exact = sql`search_tokens @> ARRAY[${term.value.toLowerCase()}]::text[]`;

          return term.excluded ? sql`NOT (${exact})` : exact;
        }),
      ),
    );

  return clauses;
}

type ParsedDashboardQuery = Effect.Success<ReturnType<typeof dashboardQuery>>;

const FoundRow = Schema.Tuple([Schema.Struct({ found: Schema.Boolean })]);
const CountRow = Schema.Tuple([Schema.Struct({ n: Schema.Int })]);
const RecoveryRow = Schema.Tuple([Schema.Record(Schema.String, Schema.Int)]);

function executeDashboardSearch(
  query: ParsedDashboardQuery,
  access: BuyerAccess,
  allowTypo: boolean,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const hiddenYards = access.hiddenYards ?? [];
    const { spec, sort, origin, radius } = query;
    const selfService = spec.service === "self_service";

    const base = yield* vehicleSelection(
      selfService ? { ...spec, service: null } : spec,
      access.hiddenSources,
      hiddenYards,
      { allowTypo, termBreaks: query.keywords.wordBreaks },
    );

    const clauses = keywordClauses(sql, query.keywords);

    if (query.makes.length)
      clauses.push(
        sql`make_aliases && ARRAY[${sql.join(",", false)(query.makes.map((make) => sql`${make}`))}]::text[]`,
      );

    if (query.colors.length) clauses.push(sql`lower(color) IN ${sql.in(query.colors)}`);

    if (query.upperArrival !== null) clauses.push(sql`arrival_ts <= ${query.upperArrival}`);

    if (query.sources.length) clauses.push(sql`source IN ${sql.in(query.sources)}`);

    if (query.drivetrains.length)
      clauses.push(sql`lower(drivetrain) IN ${sql.in(query.drivetrains)}`);

    if (query.transmissions.length)
      clauses.push(sql`lower(transmission_kind) IN ${sql.in(query.transmissions)}`);

    if (query.engines.length)
      clauses.push(
        sql`EXISTS (SELECT FROM unnest(engine_specs) s WHERE lower(s) IN ${sql.in(query.engines)})`,
      );

    if (query.trims.length) clauses.push(sql`trim_lower IN ${sql.in(query.trims)}`);

    for (const group of query.vinGroups ?? [])
      clauses.push(
        sql`vin_tokens && ARRAY[${sql.join(",", false)(group.map((token) => sql`${token}`))}]::text[]`,
      );

    // Distance belongs to the yard, so resolve it per yard instead of per vehicle.
    const meters = radius === null ? null : Math.round(radius * 1609.344);

    // Resolve the matching yards from search.yard_point (~500 rows, 184 kB)
    // before building the main query. When the radius matches no visible yards
    // we return an empty page without touching search.vehicle; when it matches
    // a bounded set we pin them as literal (source, location_code) pairs so the
    // planner picks a BitmapOr on newest_yard instead of the wide geo GiST.
    const yardPairsInRadius =
      origin && meters !== null
        ? yield* nearbyYardPairs(origin, meters, access.hiddenSources, hiddenYards)
        : null;

    if (yardPairsInRadius !== null && yardPairsInRadius.length === 0) {
      return {
        page: {
          nbHits: 0,
          extraFullServiceCount: 0,
          hits: [],
        },
        hasTypoFallback: base.hasTypoFallback,
      };
    }

    const near =
      origin && (meters !== null || sort === "distance")
        ? nearbyYards(sql, origin, meters, access.hiddenSources, hiddenYards)
        : null;

    const receiptEligible = base.receiptEligible && clauses.length === 0 && !query.states.length;

    // The counts per yard answer these without reading every vehicle.
    const countable =
      receiptEligible && (!near || (spec.minimumYear === null && spec.maximumYear === null));

    const yearSort = sort === "year-asc" || sort === "year-desc";
    const byDistance = sort === "distance";

    // search.vehicle_match lacks the card, token and VIN columns that these need,
    // and phrase ranking reads the model from the card.
    const canNarrow =
      !base.usesSearchTokens &&
      !spec.yardNames.length &&
      !query.vinGroups &&
      !query.keywords.fields.length &&
      !query.keywords.exact.length &&
      !query.keywords.alternatives.length &&
      !spec.terms.some(isVinTerm) &&
      (spec.terms.length < 2 || sort === "newest" || sort === "oldest");

    // Countable non-distance nearby queries still get exact totals from
    // search.yard_point, while paging from the narrow copy avoids per-yard
    // LATERAL scans on wide cards and WindowAgg sorts over every match.
    const narrowCountedNearby =
      countable && near !== null && !byDistance && (yield* vehicleMatchReady);

    const narrow = !countable && canNarrow && (yield* vehicleMatchReady);
    const counted = countable;
    const vehicles = narrow ? sql`search.vehicle_match` : sql`search.vehicle`;

    if (query.states.length)
      clauses.push(
        sql`${narrow ? sql`state` : sql`lower(card->>'state')`} IN ${sql.in(query.states)}`,
      );

    // Pin the matching yards as literal (source, location_code) pairs so the
    // planner picks a BitmapOr on newest_yard that it can BitmapAnd with the
    // keyword GIN index, instead of the wide geo GiST whose selectivity
    // estimate is wildly off (rows=2, cost=621 for a 500 mi radius that covers
    // 90 yards). The near-CTE join still enforces exact meters and split-yard
    // lat/lng, so this predicate is a sound superset filter.
    if (
      yardPairsInRadius !== null &&
      yardPairsInRadius.length > 0 &&
      yardPairsInRadius.length <= MAX_YARD_PAIRS_IN_FILTER &&
      !narrow
    )
      clauses.push(yardPairClause(sql, yardPairsInRadius));

    const combinedServices = sql`service IN ('self_service','full_service','both')`;

    if (query.includeBothServices) clauses.push(combinedServices);

    const where = clauses.length
      ? sql`${base.where} ${base.filtered ? sql`AND` : sql`WHERE`} ${sql.and(clauses)}`
      : base.where;

    const shown = selfService
      ? sql`${where} ${base.filtered || clauses.length ? sql`AND` : sql`WHERE`} service IN ('self_service','both')`
      : where;

    const counts = selfService
      ? sql`count(*) FILTER (WHERE service IN ('self_service','both'))::int AS "nbHits",
        count(*) FILTER (WHERE service='full_service')::int AS "extraFullServiceCount"`
      : sql`count(*)::int AS "nbHits",0::int AS "extraFullServiceCount"`;

    const order = {
      newest: spec.sort === "newest" ? base.order : sql`known DESC,arrival_ts DESC,vin`,
      oldest: sql`known DESC,arrival_ts ASC,vin`,
      "year-desc": sql`year DESC,${base.order}`,
      "year-asc": sql`year ASC,${base.order}`,
      relevance: base.order,
      distance: near ? sql`meters ASC,${base.order}` : base.order,
    }[sort];

    const { hitsPerPage, page: pageNumber } = buyerPagination(access, {
      ...spec,
      page: query.page,
    });

    const offset = pageNumber * hitsPerPage;

    const cardWithDistance = sql`v.card || jsonb_build_object(
      '_rankingInfo',jsonb_build_object('geoDistance',round(meters)::int))`;

    const ranked = (columns: Statement.Fragment, rows: Statement.Fragment) =>
      sql`SELECT ${columns} FROM ${rows} ORDER BY ${order} LIMIT ${hitsPerPage} OFFSET ${offset}`;

    const cards = (rows: Statement.Fragment) =>
      narrow
        ? sql`array_to_json(ARRAY(
            SELECT (SELECT v.card FROM search.vehicle AS v WHERE v.vin = page.vin)
            FROM (${ranked(sql`vin`, rows)}) page
          ))`
        : sql`array_to_json(ARRAY(${ranked(sql`card`, rows)}))`;

    // Only newest follows an index to its page. Without the OFFSET 0 fence, the
    // other sorts can walk that index across every match in random heap order.
    const hits = cards(
      narrow && sort !== "newest"
        ? sql`(SELECT * FROM ${vehicles} ${shown} OFFSET 0) matches`
        : sql`${vehicles} ${shown}`,
    );

    // When the narrow projection carries every column the predicate reads, count
    // from it even in the wide path. The receipt fallback runs whenever a year
    // bound overlaps the inventory, and reading the 300 MB narrow projection
    // instead of the 2.27 GB card table turns a 10-15 s scan into a few hundred
    // milliseconds. The hits still load cards from search.vehicle.
    // The state clause lives in `clauses` with the wide `lower(card->>'state')`
    // form when !narrow, so counting from the narrow projection is only sound
    // when no state filter is active.
    const canNarrowCounts =
      !narrow && canNarrow && !query.states.length && (yield* vehicleMatchReady);

    const countsTable = canNarrowCounts ? sql`search.vehicle_match` : vehicles;

    const exactCounts = sql`SELECT ${counts} FROM ${countsTable} ${where}`;
    let result = sql`SELECT ${counts}, ${hits} AS hits FROM ${vehicles} ${where}`;

    const serviceScope = query.includeBothServices
      ? combinedServices
      : spec.service === null
        ? sql`TRUE`
        : sql`service IN (${spec.service},'both')`;

    const summedCounts = selfService
      ? sql`coalesce(sum(vehicles) FILTER (WHERE ${serviceScope}),0)::int AS "nbHits",
          coalesce(sum(vehicles) FILTER (WHERE service='full_service'),0)::int AS "extraFullServiceCount"`
      : sql`coalesce(sum(vehicles) FILTER (WHERE ${serviceScope}),0)::int AS "nbHits",
          0::int AS "extraFullServiceCount"`;

    if (near) {
      const end = offset + hitsPerPage;

      // Nearest first, a yard matters only if its vehicles overlap the page.
      // Yards at the same distance interleave, so they rank as one group.
      const wanted = byDistance
        ? sql`SELECT * FROM (
            SELECT *, through - sum(vehicles) OVER (PARTITION BY meters) AS nearer FROM (
              SELECT *, sum(vehicles) OVER (ORDER BY meters) AS through FROM shown
            ) running
          ) ranked WHERE nearer < ${end}::bigint AND through > ${offset}::bigint`
        : sql`SELECT *, 0::bigint AS nearer FROM shown`;

      const isShown = selfService ? sql`service IN ('self_service','both')` : sql`TRUE`;

      // Every vehicle has a yard point. LEFT keeps Postgres filtering vehicles
      // first instead of reading the whole inventory yard by yard.
      // `near` is materialized below, or Postgres recomputes it for every match.
      const matched = sql`FROM ${vehicles} AS vehicle
        ${meters === null ? sql`LEFT JOIN` : sql`JOIN`} near
        ON ${narrow ? atMatchPoint(sql) : atNearbyYard(sql)} ${where}`;

      if (narrowCountedNearby) {
        result = sql`WITH near AS MATERIALIZED (${near}),
          shown AS MATERIALIZED (
            SELECT near_source, near_code, near_service, near_lat, near_lng, meters
            FROM (SELECT *, near_service AS service FROM near) yards
            WHERE ${serviceScope}
          ),
          totals AS MATERIALIZED (
            SELECT ${summedCounts} FROM (SELECT near_service AS service, vehicles FROM near) yards
          )
          SELECT totals.*, CASE WHEN "nbHits" <= ${offset}::bigint THEN '[]'::json ELSE array_to_json(ARRAY(
            SELECT (SELECT ${cardWithDistance} FROM search.vehicle AS v WHERE v.vin = page.vin)
            FROM (
              SELECT vehicle.vin, shown.meters
              FROM shown
              JOIN search.vehicle_match AS vehicle ON ${atMatchPoint(sql)}
              ORDER BY ${order} LIMIT ${hitsPerPage} OFFSET ${offset}
            ) page
          )) END AS hits
          FROM totals`;
      } else if (counted) {
        result = sql`WITH near AS MATERIALIZED (${near}),
          shown AS (SELECT * FROM (SELECT *, near_service AS service FROM near) yards WHERE ${serviceScope}),
          wanted AS MATERIALIZED (${wanted})
          SELECT totals.*, CASE WHEN "nbHits" <= ${offset}::bigint THEN '[]'::json ELSE array_to_json(ARRAY(
            SELECT (SELECT ${cardWithDistance} FROM search.vehicle AS v
                    WHERE v.ctid = page.ctid AND v.tableoid = page.tableoid)
            FROM wanted CROSS JOIN LATERAL (
              SELECT tableoid, ctid, year, known, arrival_ts, vin FROM search.vehicle
              WHERE ${atNearbyYard(sql)} ORDER BY ${order} LIMIT ${end}::bigint - nearer
            ) page
            ORDER BY ${order} LIMIT ${hitsPerPage}
            OFFSET ${offset}::bigint - (SELECT min(nearer) FROM wanted)
          )) END AS hits
          FROM (SELECT ${summedCounts} FROM (SELECT near_service AS service, vehicles FROM near) yards) totals`;
      } else if (byDistance) {
        // Count every match by distance, then rank only the ones on the page's yards.
        result = sql`WITH near AS MATERIALIZED (${near}), matched AS MATERIALIZED (
            SELECT vin, service, meters ${matched}
          ),
          shown AS (SELECT meters, count(*)::int AS vehicles FROM matched WHERE ${isShown} GROUP BY meters),
          wanted AS MATERIALIZED (${wanted})
          SELECT ${counts}, CASE WHEN count(*) FILTER (WHERE ${isShown}) <= ${offset}::bigint
            THEN '[]'::json ELSE array_to_json(ARRAY(
            SELECT (SELECT ${cardWithDistance} FROM search.vehicle AS v WHERE v.vin = page.vin)
            FROM (SELECT vin AS match, meters FROM matched JOIN wanted USING (meters) WHERE ${isShown}) m
            CROSS JOIN LATERAL (
              SELECT * FROM ${vehicles} AS vehicle WHERE vehicle.vin = match OFFSET 0
            ) page
            ORDER BY ${order} LIMIT ${hitsPerPage}
            OFFSET ${offset}::bigint - (SELECT min(nearer) FROM wanted)
          )) END AS hits FROM matched`;
      } else {
        // Count and page radius matches in one scan, carrying only tuple IDs and
        // yard distances through the sort before loading selected cards.
        result = sql`WITH near AS MATERIALIZED (${near}), matched AS MATERIALIZED (
          SELECT vin, service, meters, CASE WHEN ${isShown}
            THEN row_number() OVER (PARTITION BY (${isShown}) ORDER BY ${order}) END AS position ${matched}
        )
        SELECT ${counts}, CASE WHEN count(*) FILTER (WHERE ${isShown}) <= ${offset}::bigint
          THEN '[]'::json ELSE array_to_json(ARRAY(
          SELECT (SELECT ${cardWithDistance} FROM search.vehicle AS v WHERE v.vin = m.vin)
          FROM matched AS m
          WHERE m.position > ${offset}::bigint AND m.position <= ${end}::bigint
          ORDER BY m.position
        )) END AS hits FROM matched`;
      }
    } else if (receiptEligible) {
      const page =
        sort === "oldest" &&
        spec.service === "full_service" &&
        spec.minimumYear === null &&
        spec.maximumYear === null
          ? fullServiceOldestPage(sql, access.hiddenSources, offset, hitsPerPage, hiddenYards)
          : hits;

      result = sql`SELECT totals.*, CASE WHEN "nbHits" <= ${offset}::bigint
        THEN '[]'::json ELSE ${page} END AS hits FROM (
        ${defaultCountRows(sql, access.hiddenSources, summedCounts, exactCounts, spec, hiddenYards)}
      ) totals`;
    } else if (
      (sort === "newest" || yearSort) &&
      (narrow || spec.terms.length > 0) &&
      !query.keywords.exact.length &&
      !query.keywords.alternatives.length
    ) {
      // Walking an ordered index takes about pageSize * relationRows / visibleHits
      // entries to fill a page. Sort the candidates when there are fewer.
      // A stale relation estimate only changes which equivalent page is read.
      // Year ties use the same keyword and phrase ranking as relevance.
      const candidateColumns = narrow
        ? sql`*`
        : yearSort
          ? sql`year,words,search_tokens,make,make_aliases,color,vin,known,arrival_ts,card`
          : sql`vin,known,arrival_ts,card`;

      result = sql`WITH totals AS MATERIALIZED (${exactCounts})
        SELECT totals.*, CASE WHEN "nbHits" <= ${offset}::bigint THEN '[]'::json WHEN
          "nbHits"::bigint * ("nbHits"::bigint + "extraFullServiceCount") <= least("nbHits"::bigint, ${offset}::bigint + ${hitsPerPage}::bigint) *
            (SELECT reltuples::bigint FROM pg_catalog.pg_class WHERE oid='search.vehicle'::regclass)
        THEN (
          WITH candidates AS MATERIALIZED (
            SELECT ${candidateColumns} FROM ${vehicles} ${shown}
          )
          SELECT ${cards(sql`candidates`)}
        ) ELSE ${hits} END AS hits FROM totals`;
    }

    const [page] = yield* Schema.decodeUnknownEffect(GuestPageRows)(yield* result);

    return { page, hasTypoFallback: base.hasTypoFallback };
  });
}

function findFilterRecovery(
  query: ParsedDashboardQuery,
  access: BuyerAccess,
  allowTypo: boolean,
  includeFilterRecovery: boolean,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const hiddenYards = access.hiddenYards ?? [];
    const { spec, origin, radius } = query;
    const meters = radius === null ? null : Math.round(radius * 1609.344);
    const hasRadius = origin !== null && meters !== null;

    const hasScopedFacets =
      spec.yardNames.length > 0 ||
      query.states.length > 0 ||
      query.sources.length > 0 ||
      query.makes.length > 0 ||
      query.colors.length > 0 ||
      query.drivetrains.length > 0 ||
      query.transmissions.length > 0 ||
      query.engines.length > 0 ||
      query.trims.length > 0;

    const hasTextQuery =
      spec.terms.length > 0 ||
      query.keywords.fields.length > 0 ||
      query.keywords.exact.length > 0 ||
      query.keywords.alternatives.length > 0 ||
      query.vinGroups !== null;

    if (!includeFilterRecovery && !hasTextQuery) {
      return { anyExact: 0, recovery: undefined };
    }

    const textBase = hasTextQuery
      ? yield* vehicleSelection(
          {
            ...spec,
            service: null,
            yardNames: [],
            earliestArrival: null,
            minimumYear: null,
            maximumYear: null,
          },
          access.hiddenSources,
          hiddenYards,
          { allowTypo, termBreaks: query.keywords.wordBreaks },
        )
      : yield* vehicleSelection(
          {
            ...spec,
            terms: [],
            service: null,
            yardNames: [],
            earliestArrival: null,
            minimumYear: null,
            maximumYear: null,
          },
          access.hiddenSources,
          hiddenYards,
          { allowTypo: false },
        );

    // Count on the narrow projection whenever the query does not need card JSON,
    // search_tokens, vin_tokens, or phrase expressions.
    const canNarrow =
      !textBase.usesSearchTokens &&
      !spec.yardNames.length &&
      !query.vinGroups &&
      !query.keywords.fields.length &&
      !query.keywords.exact.length &&
      !query.keywords.alternatives.length &&
      !spec.terms.some(isVinTerm);

    const narrow = canNarrow && (yield* vehicleMatchReady);
    const recoveryTable = narrow ? sql`search.vehicle_match` : sql`search.vehicle`;
    const joinNear = narrow ? atMatchPoint(sql) : atNearbyYard(sql);

    // Same yard pre-fetch as the main search. Pin the matching yards as a
    // composite IN instead of the geo GiST so Postgres can use newest_yard with
    // a BitmapAnd on the keyword index, both for the "drop radius" recovery
    // and for the single-filter counts that keep the radius predicate.
    const yardPairsInRadius =
      hasRadius && origin && meters !== null
        ? yield* nearbyYardPairs(origin, meters, access.hiddenSources, hiddenYards)
        : null;

    const yardPairsFitInFilter =
      yardPairsInRadius !== null && yardPairsInRadius.length <= MAX_YARD_PAIRS_IN_FILTER;

    const radiusYardPredicate = (): Statement.Fragment | null => {
      if (yardPairsInRadius === null) return null;

      if (yardPairsInRadius.length === 0) return sql`FALSE`;

      if (!yardPairsFitInFilter) return null;

      return yardPairClause(sql, yardPairsInRadius);
    };

    type RelaxableFilter = {
      readonly kind: Exclude<FilterRecoveryKind, "all">;
      readonly predicate: Statement.Fragment;
    };

    const activeFilters: RelaxableFilter[] = [];
    // Filters kept fixed even when clearing all URL filters (for example, a
    // standalone typed year like "2027" where stripping the year leaves no query).
    const fixedYearClauses: Statement.Fragment[] = [];
    // Free accounts unlock states/sources/yards only while an arrival window is active.
    // Single-filter removals keep this arrival window; "all" (Clear filters) drops both
    // the facets and this arrival window together.
    let freeArrivalUnlockerPred: Statement.Fragment | null = null;

    if (hasRadius) {
      activeFilters.push({ kind: "radius", predicate: sql`near.near_source IS NOT NULL` });
    }

    const hasArrival = query.upperArrival !== null && spec.earliestArrival !== null;

    if (hasArrival) {
      const arrivalPred = sql`arrival_ts >= ${spec.earliestArrival} AND arrival_ts <= ${query.upperArrival}`;

      if (access.tier !== "free" || !hasScopedFacets) {
        activeFilters.push({ kind: "arrivalWindow", predicate: arrivalPred });
      } else {
        freeArrivalUnlockerPred = arrivalPred;
      }
    }

    const hasYearBounds = spec.minimumYear !== null || spec.maximumYear !== null;

    if (hasYearBounds) {
      const yearParts: Statement.Fragment[] = [];

      if (spec.minimumYear !== null) yearParts.push(sql`year >= ${spec.minimumYear}`);

      if (spec.maximumYear !== null) yearParts.push(sql`year <= ${spec.maximumYear}`);
      const yearPred = sql.and(yearParts);

      // A typed year alone (e.g. q="2027") has an empty typedYearQuery; keep it fixed
      // rather than offering a button that would clear the entire search text.
      if (query.hasUrlYearFilter || Boolean(query.typedYearQuery?.trim())) {
        activeFilters.push({ kind: "year", predicate: yearPred });
      } else {
        fixedYearClauses.push(yearPred);
      }
    }

    if (spec.yardNames.length) {
      activeFilters.push({
        kind: "yards",
        predicate: sql`lower(card->>'locationName') IN ${sql.in(
          spec.yardNames.map((n) => n.toLocaleLowerCase("en-US")),
        )}`,
      });
    }

    if (query.states.length) {
      activeFilters.push({
        kind: "states",
        predicate: narrow
          ? sql`state IN ${sql.in(query.states)}`
          : sql`lower(card->>'state') IN ${sql.in(query.states)}`,
      });
    }

    if (query.sources.length) {
      activeFilters.push({
        kind: "sources",
        predicate: sql`source IN ${sql.in(query.sources)}`,
      });
    }

    if (query.colors.length) {
      activeFilters.push({
        kind: "colors",
        predicate: sql`lower(color) IN ${sql.in(query.colors)}`,
      });
    }

    if (query.trims.length) {
      activeFilters.push({
        kind: "trims",
        predicate: sql`trim_lower IN ${sql.in(query.trims)}`,
      });
    }

    if (query.engines.length) {
      activeFilters.push({
        kind: "engines",
        predicate: sql`EXISTS (SELECT FROM unnest(engine_specs) s WHERE lower(s) IN ${sql.in(query.engines)})`,
      });
    }

    if (query.transmissions.length) {
      activeFilters.push({
        kind: "transmissions",
        predicate: sql`lower(transmission_kind) IN ${sql.in(query.transmissions)}`,
      });
    }

    if (query.drivetrains.length) {
      activeFilters.push({
        kind: "drivetrains",
        predicate: sql`lower(drivetrain) IN ${sql.in(query.drivetrains)}`,
      });
    }

    if (query.makes.length) {
      activeFilters.push({
        kind: "makes",
        predicate: sql`make_aliases && ARRAY[${sql.join(",", false)(query.makes.map((make) => sql`${make}`))}]::text[]`,
      });
    }

    const combinedServices = sql`service IN ('self_service','full_service','both')`;

    const shownServiceCond =
      spec.service === "self_service"
        ? sql`service IN ('self_service','both')`
        : query.includeBothServices
          ? combinedServices
          : spec.service === null
            ? sql`TRUE`
            : sql`service IN (${spec.service},'both')`;

    const makeRecovery = (kind: FilterRecoveryKind, count: number): FilterRecovery => ({
      kind,
      count,
      ...((kind === "year" || kind === "all") && query.typedYearQuery !== null
        ? { clearedQuery: query.typedYearQuery }
        : undefined),
    });

    if (hasTextQuery) {
      const extraTextClauses = keywordClauses(sql, query.keywords);

      for (const group of query.vinGroups ?? [])
        extraTextClauses.push(
          sql`vin_tokens && ARRAY[${sql.join(",", false)(group.map((token) => sql`${token}`))}]::text[]`,
        );

      const textWhere = extraTextClauses.length
        ? sql`${textBase.where} ${textBase.filtered ? sql`AND` : sql`WHERE`} ${sql.and(extraTextClauses)}`
        : textBase.where;

      if (!includeFilterRecovery || (activeFilters.length === 0 && !freeArrivalUnlockerPred)) {
        if (
          activeFilters.length === 0 &&
          !freeArrivalUnlockerPred &&
          spec.service !== "full_service" &&
          fixedYearClauses.length === 0
        ) {
          return { anyExact: 0, recovery: undefined };
        }

        const [check] = yield* Schema.decodeUnknownEffect(FoundRow)(
          yield* sql`SELECT EXISTS (SELECT 1 FROM ${recoveryTable} ${textWhere}) AS found`,
        );

        return { anyExact: check.found ? 1 : 0, recovery: undefined };
      }

      const columns: Statement.Fragment[] = [sql`count(*)::int AS "anyExact"`];

      const singleExtras = [
        ...fixedYearClauses,
        ...(freeArrivalUnlockerPred ? [freeArrivalUnlockerPred] : []),
      ];

      for (const [index] of activeFilters.entries()) {
        const remaining = [
          shownServiceCond,
          ...singleExtras,
          ...activeFilters.flatMap((item, other) => (other === index ? [] : [item.predicate])),
        ];

        const alias = sql.literal(`"f${index}"`);
        columns.push(sql`count(*) FILTER (WHERE ${sql.and(remaining)})::int AS ${alias}`);
      }

      const includeAll = activeFilters.length >= 2 || freeArrivalUnlockerPred !== null;

      if (includeAll) {
        const allCond = fixedYearClauses.length
          ? sql.and([shownServiceCond, ...fixedYearClauses])
          : shownServiceCond;

        columns.push(sql`count(*) FILTER (WHERE ${allCond})::int AS "all"`);
      }

      // Only join near when at least one single-filter count keeps the radius filter.
      const needsNearJoin = hasRadius && activeFilters.length >= 2;

      const nearCte = needsNearJoin
        ? nearbyYards(sql, origin, meters, access.hiddenSources, hiddenYards)
        : null;

      const recoveryQuery = nearCte
        ? sql`WITH near AS MATERIALIZED (${nearCte})
            SELECT ${sql.join(", ", false)(columns)}
            FROM ${recoveryTable} AS vehicle
            LEFT JOIN near ON ${joinNear}
            ${textWhere}`
        : sql`SELECT ${sql.join(", ", false)(columns)}
            FROM ${recoveryTable} AS vehicle
            ${textWhere}`;

      const [counts] = yield* Schema.decodeUnknownEffect(RecoveryRow)(yield* recoveryQuery);
      const anyExact = counts["anyExact"] ?? 0;

      for (const [index, filter] of activeFilters.entries()) {
        const count = counts[`f${index}`] ?? 0;

        if (count > 0) return { anyExact, recovery: makeRecovery(filter.kind, count) };
      }

      const allCount = counts["all"] ?? 0;

      if (includeAll && allCount > 0) {
        return { anyExact, recovery: makeRecovery("all", allCount) };
      }

      return { anyExact, recovery: undefined };
    }

    if (activeFilters.length === 0 && !freeArrivalUnlockerPred) {
      return { anyExact: 0, recovery: undefined };
    }

    const readDefaultBrowseCount = Effect.gen(function* () {
      const summed = sql`coalesce(sum(vehicles) FILTER (WHERE ${shownServiceCond}),0)::int AS n`;

      const exactCount = sql`SELECT count(*)::int AS n FROM ${recoveryTable} ${textBase.where} ${textBase.filtered ? sql`AND` : sql`WHERE`} ${shownServiceCond}`;

      const [row] = yield* Schema.decodeUnknownEffect(CountRow)(
        yield* defaultCountRows(
          sql,
          access.hiddenSources,
          summed,
          exactCount,
          { minimumYear: null, maximumYear: null },
          hiddenYards,
        ),
      );

      return row.n;
    });

    if (
      activeFilters.length === 1 &&
      fixedYearClauses.length === 0 &&
      freeArrivalUnlockerPred === null
    ) {
      const [only] = activeFilters;

      if (!only) return { anyExact: 0, recovery: undefined };

      const count = yield* readDefaultBrowseCount;

      if (count > 0) return { anyExact: count, recovery: makeRecovery(only.kind, count) };

      return { anyExact: 0, recovery: undefined };
    }

    // Combine every single-filter browse count into one statement so each subquery
    // uses its own best index on the narrow projection with a single round trip.
    const needsNearJoin = hasRadius && activeFilters.length >= 2;

    const nearCte = needsNearJoin
      ? nearbyYards(sql, origin, meters, access.hiddenSources, hiddenYards)
      : null;

    const singleExtras = [
      ...fixedYearClauses,
      ...(freeArrivalUnlockerPred ? [freeArrivalUnlockerPred] : []),
    ];

    const subqueries: Statement.Fragment[] = [];

    for (const [index] of activeFilters.entries()) {
      const remaining = activeFilters.filter((_, other) => other !== index);
      const keepsRadius = remaining.some((item) => item.kind === "radius");

      const parts = [
        shownServiceCond,
        ...singleExtras,
        ...remaining.flatMap((item) => (item.kind === "radius" ? [] : [item.predicate])),
      ];

      if (keepsRadius && !narrow) {
        const yardPredicate = radiusYardPredicate();

        if (yardPredicate !== null) parts.push(yardPredicate);
      }

      const where = textBase.filtered
        ? sql`${textBase.where} AND ${sql.and(parts)}`
        : sql`WHERE ${sql.and(parts)}`;

      const alias = sql.literal(`"f${index}"`);

      subqueries.push(
        keepsRadius && nearCte
          ? sql`(SELECT count(*)::int FROM ${recoveryTable} AS vehicle JOIN near ON ${joinNear} ${where}) AS ${alias}`
          : sql`(SELECT count(*)::int FROM ${recoveryTable} AS vehicle ${where}) AS ${alias}`,
      );
    }

    if (subqueries.length > 0) {
      const combined = nearCte
        ? sql`WITH near AS MATERIALIZED (${nearCte}) SELECT ${sql.join(", ", false)(subqueries)}`
        : sql`SELECT ${sql.join(", ", false)(subqueries)}`;

      const [counts] = yield* Schema.decodeUnknownEffect(RecoveryRow)(yield* combined);

      for (const [index, candidate] of activeFilters.entries()) {
        const count = counts[`f${index}`] ?? 0;

        if (count > 0) return { anyExact: count, recovery: makeRecovery(candidate.kind, count) };
      }
    }

    if (
      fixedYearClauses.length === 0 &&
      (activeFilters.length >= 2 || freeArrivalUnlockerPred !== null)
    ) {
      const allCount = yield* readDefaultBrowseCount;

      if (allCount > 0) return { anyExact: allCount, recovery: makeRecovery("all", allCount) };
    }

    return { anyExact: 0, recovery: undefined };
  });
}

export function searchDashboard(
  params: URLSearchParams,
  now: number,
  access: BuyerAccess,
  yardConfirmedAt?: ReadonlyMap<string, number | null>,
  options?: { readonly includeFilterRecovery?: boolean },
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const includeFilterRecovery = options?.includeFilterRecovery ?? true;

    // Legacy comma lists can contain a comma inside a registered yard name.
    const names =
      params.getAll("yards").some((value) => value.includes(",")) &&
      !params.getAll("yards[]").some(Boolean)
        ? yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String })))(
            // A yard's cards share its name, so one card per yard is enough.
            yield* sql`SELECT DISTINCT card->>'locationName' AS name
              FROM (SELECT DISTINCT source, location_code FROM search.yard_point WHERE vehicles > 0) yard
              CROSS JOIN LATERAL (
                SELECT card FROM search.vehicle AS v
                WHERE (v.source, v.location_code) = (yard.source, yard.location_code) LIMIT 1
              ) vehicle`,
          )
        : [];

    const query = yield* dashboardQuery(
      params,
      now,
      names.map((row) => row.name),
      access.tier,
    );

    const exact = yield* executeDashboardSearch(query, access, false);
    let page = exact.page;
    let filterRecovery: FilterRecovery | undefined;

    if (page.nbHits === 0 && page.extraFullServiceCount === 0) {
      const check = yield* findFilterRecovery(query, access, false, includeFilterRecovery);

      if (check.anyExact === 0 && exact.hasTypoFallback) {
        const fallback = yield* executeDashboardSearch(query, access, true);
        page = fallback.page;

        if (page.nbHits === 0 && page.extraFullServiceCount === 0 && includeFilterRecovery) {
          filterRecovery = (yield* findFilterRecovery(query, access, true, true)).recovery;
        }
      } else {
        filterRecovery = check.recovery;
      }
    }

    const resultPage = (
      hits: readonly Schema.JsonObject[],
      recovery?: FilterRecovery,
    ): DashboardSearchPage => ({
      ...page,
      hits,
      ...(recovery ? { filterRecovery: recovery } : undefined),
    });

    if (page.hits.length === 0) return resultPage(page.hits, filterRecovery);

    const distinctPairs = new Map<string, { readonly source: string; readonly code: string }>();
    const vins: string[] = [];

    for (const hit of page.hits) {
      const source = hit["source"];
      const code = hit["locationCode"];
      const key = isString(hit["objectID"]) ? hit["objectID"] : hit["vin"];

      if (isString(key)) vins.push(key);

      if (isString(source) && isString(code)) {
        const pairKey = `${source}:${code}`;

        if (!distinctPairs.has(pairKey)) distinctPairs.set(pairKey, { source, code });
      }
    }

    const { yards: confirmations, vehicles: vehicleLastSeen } = yield* readPageFreshness(
      [...distinctPairs.values()],
      vins,
      now,
      yardConfirmedAt,
    );

    if (confirmations.size === 0 && vehicleLastSeen.size === 0) return resultPage(page.hits);

    const annotatedHits = page.hits.map((hit) => {
      const source = hit["source"];
      const code = hit["locationCode"];
      const key = isString(hit["objectID"]) ? hit["objectID"] : hit["vin"];

      if (!isString(source) || !isString(code)) return hit;

      const confirmedAt = staleConfirmedAt(
        confirmations,
        source,
        code,
        now,
        isString(key) ? vehicleLastSeen.get(key) : undefined,
      );

      return confirmedAt === undefined ? hit : { ...hit, yardConfirmedAt: confirmedAt };
    });

    return resultPage(annotatedHits);
  });
}
