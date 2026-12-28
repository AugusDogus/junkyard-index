import { radiusBoundingBox } from "./search-distance.ts";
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
import { isVinTerm, vehicleSelection } from "./search.ts";
import { atMatchPoint, vehicleMatchReady } from "./vehicle-match.ts";
import { readPageFreshness, staleConfirmedAt } from "./yard-confirmation.ts";
import { atNearbyYard, nearbyYards } from "./yard-point.ts";

export { InvalidDashboardSearch } from "./guest-text.ts";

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

export function searchDashboard(
  params: URLSearchParams,
  now: number,
  access: BuyerAccess,
  yardConfirmedAt?: ReadonlyMap<string, number | null>,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const hiddenYards = access.hiddenYards ?? [];

    // Legacy comma lists can contain a comma inside a registered yard name.
    const names =
      params.getAll("yards").some((value) => value.includes(",")) &&
      !params.getAll("yards[]").some(Boolean)
        ? yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String })))(
            // A yard's cards share its name, so one card per yard is enough.
            yield* sql`SELECT DISTINCT card->>'locationName' AS name
              FROM (SELECT DISTINCT source, location_code FROM search.facet_count) yard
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

    const { spec, sort, origin, radius } = query;
    const selfService = spec.service === "self_service";

    const base = yield* vehicleSelection(
      selfService ? { ...spec, service: null } : spec,
      access.hiddenSources,
      hiddenYards,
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

    // The point index combines with the other filters before the yard join.
    if (origin && meters !== null && !narrow)
      clauses.push(radiusBoundingBox(sql, { ...origin, meters }));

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

    const exactCounts = sql`SELECT ${counts} FROM ${vehicles} ${where}`;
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

    if (page.hits.length === 0) return page;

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

    if (confirmations.size === 0 && vehicleLastSeen.size === 0) return page;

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

    return { ...page, hits: annotatedHits };
  });
}
