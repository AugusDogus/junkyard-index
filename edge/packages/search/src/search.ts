import { Effect, Schema } from "effect";
import { SqlClient, type Statement } from "effect/sql";

import { distanceMeters, radiusBoundingBox, SearchRadius } from "./search-distance.ts";
import { defaultCountRows } from "./default-count.ts";
import { compileQueryWords } from "./query-aliases.ts";
import { SearchPageRows, unpackSearchPage } from "./search-page.ts";
import { BuyerAccess, buyerPagination, type HiddenYard } from "./buyer-access.ts";

export { BuyerAccess, HiddenYard } from "./buyer-access.ts";

const values = Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(100));

const terms = Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9]+$/u))).check(
  Schema.isMaxLength(20),
  Schema.makeFilter((words) => words.join(" ").length <= 512, {
    description: "Search text must fit the 512-byte query limit.",
  }),
);

export const SearchSpec = Schema.Struct({
  terms,
  sort: Schema.optional(Schema.Literal("newest")),
  radius: Schema.optionalKey(SearchRadius),
  excludedSources: Schema.optionalKey(BuyerAccess.fields.hiddenSources),
  makes: values,
  models: values,
  yardNames: values,
  service: Schema.NullOr(Schema.Literals(["self_service", "full_service"])),
  earliestArrival: Schema.NullOr(Schema.Int),
  minimumYear: Schema.NullOr(Schema.Int),
  maximumYear: Schema.NullOr(Schema.Int),
  page: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })),
  hitsPerPage: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })),
});

export type SearchSpec = typeof SearchSpec.Type;

export const isVinTerm = (term: string) => term.length >= 8 && /\d/u.test(term);

export function vehicleSelection(
  spec: SearchSpec,
  hiddenSources: BuyerAccess["hiddenSources"] = [],
  hiddenYards: readonly HiddenYard[] = [],
  options?: { readonly allowTypo?: boolean; readonly termBreaks?: ReadonlySet<number> },
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const allowTypo = options?.allowTypo ?? false;
    const clauses = [];

    if (hiddenSources.length) clauses.push(sql`source NOT IN ${sql.in(hiddenSources)}`);

    for (const yard of hiddenYards)
      clauses.push(sql`NOT (source = ${yard.source} AND location_code = ${yard.code})`);

    if (spec.service !== null) clauses.push(sql`service IN (${spec.service},'both')`);

    const visibilityClauses = clauses.length;

    if (spec.excludedSources?.length)
      clauses.push(sql`source NOT IN ${sql.in(spec.excludedSources)}`);

    const distance = spec.radius && distanceMeters(sql, spec.radius);

    if (distance && spec.radius) {
      clauses.push(radiusBoundingBox(sql, spec.radius));
      clauses.push(sql`${distance} <= ${spec.radius.meters}`);
    }

    const geoOrder = distance ? sql`${distance} ASC,` : sql``;

    const lower = (names: readonly string[]) =>
      names.map((name) => name.toLocaleLowerCase("en-US"));

    const makes = lower(spec.makes);

    if (makes.length) clauses.push(sql`lower(make) IN ${sql.in(makes)}`);

    if (spec.models.length)
      clauses.push(sql`lower(card->>'model') IN ${sql.in(lower(spec.models))}`);

    if (spec.yardNames.length)
      clauses.push(sql`lower(card->>'locationName') IN ${sql.in(lower(spec.yardNames))}`);

    if (spec.earliestArrival !== null) clauses.push(sql`arrival_ts >= ${spec.earliestArrival}`);

    const beforeYears = clauses.length;

    if (spec.minimumYear !== null) clauses.push(sql`year >= ${spec.minimumYear}`);

    if (spec.maximumYear !== null) clauses.push(sql`year <= ${spec.maximumYear}`);

    const yearClauses = clauses.length - beforeYears;
    const nonVinTerms: string[] = [];
    const nonVinBreaks = new Set<number>();

    // The projection indexes the canonical make as the first word. If every
    // allowed make already matches a single ASCII word exactly, its text
    // predicate and typo rank are constant across the filtered rows.
    const [firstTerm] = spec.terms;

    const makeMatchesTerm =
      spec.terms.length === 1 &&
      firstTerm !== undefined &&
      /^[a-z]+$/u.test(firstTerm) &&
      makes.length > 0 &&
      makes.every((make) => make === firstTerm);

    // With every source visible, the text index also narrows the exact count.
    // Dropping that predicate can make Postgres walk the entire raw-make index.
    const searchTerms =
      makeMatchesTerm && (hiddenSources.length > 0 || hiddenYards.length > 0) ? [] : spec.terms;

    let pendingBreak = false;

    for (const [index, term] of searchTerms.entries()) {
      if (options?.termBreaks?.has(index)) pendingBreak = true;

      if (isVinTerm(term)) {
        const normalized = term.toUpperCase();
        clauses.push(
          term.length >= 17
            ? sql`search_vin = ${normalized}`
            : sql`search_vin >= ${normalized} AND search_vin < ${normalized + "\u{10ffff}"}`,
        );
        pendingBreak = true;
      } else {
        if (pendingBreak && nonVinTerms.length > 0) nonVinBreaks.add(nonVinTerms.length);
        nonVinTerms.push(term);
        pendingBreak = false;
      }
    }

    const compiled = compileQueryWords(
      nonVinTerms,
      nonVinBreaks.size > 0 ? { breaks: nonVinBreaks } : undefined,
    );

    const {
      words,
      exactWords,
      strictWords,
      phraseWords,
      tokenGroups,
      guardedTokenGroups,
      dlUnits,
    } = compiled;

    const hasTypoFallback =
      !makeMatchesTerm && words.some((word, index) => word !== exactWords[index]);

    const activeWords = allowTypo ? words : exactWords;

    const penalties =
      makeMatchesTerm || !allowTypo
        ? []
        : compiled.interiors.map(
            ({ exact, interior }) => sql`CASE
          WHEN words @@ to_tsquery('simple', ${exact}) THEN 0
          WHEN words @@ to_tsquery('simple', ${interior}) THEN 1 ELSE 2 END`,
          );

    const tokenClauses = [
      ...tokenGroups.map(
        (group) =>
          sql`search_tokens @> ARRAY[${sql.join(",", false)(group.map((t) => sql`${t}`))}]::text[]`,
      ),
      ...guardedTokenGroups.map((group) => {
        const pairGuards = group.orderedPairs.map(({ digits, suffix }) => {
          const digitsOnly = `(${digits} | -${digits})`;
          const forward = `(${digitsOnly} <-> ${suffix})`;
          const reverse = `(${suffix} <-> ${digitsOnly})`;

          return sql`(NOT (to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${reverse}))
            AND NOT (to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${reverse}))
            AND (
              to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${forward})
              OR to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${forward})
              OR (
                to_tsvector('simple', coalesce(card->>'trim', '')) @@ to_tsquery('simple', ${forward})
                AND NOT (to_tsvector('simple', coalesce(card->>'trim', '')) @@ to_tsquery('simple', ${reverse}))
              )
              OR (
                (to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${digitsOnly})
                  OR to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${digitsOnly}))
                AND to_tsvector('simple', coalesce(card->>'trim', '')) @@ to_tsquery('simple', ${suffix})
              )
            ))`;
        });

        return sql`(search_tokens @> ARRAY[${sql.join(",", false)(group.tokens.map((t) => sql`${t}`))}]::text[] AND ${sql.and(pairGuards)})`;
      }),
    ];

    const tokenClause = tokenClauses.length > 0 ? sql.or(tokenClauses) : null;

    const dlFallbackGuards = allowTypo
      ? dlUnits
          .filter((unit) => unit.spaced)
          .map((unit) => {
            const extraLetters = Math.max(0, 3 - unit.suffix.length);
            const suffixCode = `${unit.suffix}${extraLetters > 0 ? `[a-z]{0,${extraLetters}}` : ""}`;
            const reverseModelPattern = `(^|[^a-z0-9])${suffixCode}(?:[ -]+class)?[ -]+${unit.digits}([^0-9]|$)`;
            const shortCodePattern = `(^|[^a-z0-9])${suffixCode}([^a-z0-9]|$)`;
            const digitsOnly = `(${unit.digits} | -${unit.digits})`;

            return sql`NOT (
              coalesce(card->>'model', '') ~* ${reverseModelPattern}
              OR coalesce(card->>'sourceModel', '') ~* ${reverseModelPattern}
              OR (
                NOT (
                  to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${digitsOnly})
                  OR to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${digitsOnly})
                )
                AND (
                  coalesce(card->>'model', '') ~* ${shortCodePattern}
                  OR coalesce(card->>'sourceModel', '') ~* ${shortCodePattern}
                )
              )
            )`;
          })
      : [];

    const wordsClause =
      activeWords.length === 0
        ? null
        : dlFallbackGuards.length > 0
          ? sql`(words @@ to_tsquery('simple', ${activeWords.join(" & ")}) AND ${sql.and(dlFallbackGuards)})`
          : sql`words @@ to_tsquery('simple', ${activeWords.join(" & ")})`;

    if (wordsClause && tokenClause) {
      clauses.push(sql`(${wordsClause} OR (${tokenClause}))`);
    } else if (wordsClause) {
      clauses.push(wordsClause);
    }

    const where = clauses.length ? sql`WHERE ${sql.and(clauses)}` : sql``;

    // Exact make/model matches in `words` rank first, then exact trim matches in
    // `search_tokens`, then prefix-only `words` matches, then typo matches.
    const matchTierOrder = tokenClause
      ? allowTypo
        ? sql`CASE
          WHEN words @@ to_tsquery('simple', ${strictWords.join(" & ")}) THEN 0
          WHEN (${tokenClause}) THEN 1
          WHEN words @@ to_tsquery('simple', ${exactWords.join(" & ")}) THEN 2
          ELSE 3 END ASC,`
        : sql`CASE
          WHEN words @@ to_tsquery('simple', ${strictWords.join(" & ")}) THEN 0
          WHEN (${tokenClause}) THEN 1
          ELSE 2 END ASC,`
      : sql``;

    const typoOrder = penalties.length ? sql`${sql.join(" + ")(penalties)} ASC,` : sql``;

    // Keep attribute boundaries. Flattening make and model would score them
    // as adjacent even when the phrase never appears in a single field.
    const phraseOrder =
      phraseWords.length > 1 && nonVinTerms.length === searchTerms.length
        ? sql`EXISTS (SELECT FROM unnest(
            ARRAY[make, card->>'model', card->>'sourceModel', color, year::text] || make_aliases
          ) field WHERE to_tsvector('simple', field) @@ to_tsquery('simple', ${phraseWords.join(" <-> ")})) DESC,`
        : sql``;

    return {
      where,
      filtered: clauses.length > 0,
      usesSearchTokens: tokenClause !== null,
      hasTypoFallback,
      receiptEligible: clauses.length === visibilityClauses + yearClauses,
      order:
        spec.sort === "newest"
          ? sql`known DESC, arrival_ts DESC, vin DESC`
          : sql`${matchTierOrder} ${typoOrder} ${geoOrder} ${phraseOrder} known DESC, arrival_ts DESC, vin`,
    };
  });
}

// Count and page the same ranked matches, scanning the search index once.
// Carry tuple IDs through the sort and load the selected cards within this snapshot.
function rankedPage(
  sql: SqlClient.SqlClient,
  where: Statement.Fragment,
  order: Statement.Fragment,
  offset: number,
  limit: number,
) {
  return sql`WITH ranked AS MATERIALIZED (
    SELECT tableoid, ctid, row_number() OVER (ORDER BY ${order}) AS position
    FROM search.vehicle ${where}
  )
  SELECT (SELECT count(*)::integer FROM ranked) AS "nbHits", array_to_json(ARRAY(
    SELECT (SELECT coalesce(v.packed_card_v1, v.card) FROM search.vehicle AS v
            WHERE v.ctid = r.ctid AND v.tableoid = r.tableoid)
    FROM ranked AS r
    WHERE r.position > ${offset}::bigint AND r.position <= ${offset + limit}::bigint
    ORDER BY r.position
  )) AS hits`;
}

const FoundRow = Schema.Tuple([Schema.Struct({ found: Schema.Boolean })]);

function executeReadSearch(
  spec: SearchSpec,
  hiddenSources: BuyerAccess["hiddenSources"],
  hiddenYards: readonly HiddenYard[],
  allowTypo: boolean,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const { where, order, receiptEligible, hasTypoFallback } = yield* vehicleSelection(
      spec,
      hiddenSources,
      hiddenYards,
      { allowTypo },
    );

    const exact = sql`SELECT count(*)::integer FROM search.vehicle ${where}`;
    let count = exact;

    if (receiptEligible) {
      const total =
        spec.service === null
          ? sql`coalesce(sum(vehicles),0)::integer`
          : sql`coalesce(sum(vehicles) FILTER (WHERE service IN (${spec.service},'both')),0)::integer`;

      count = defaultCountRows(sql, hiddenSources, total, exact, spec, hiddenYards);
    }

    // Both subqueries share the statement snapshot. ARRAY retains the page order
    // and returns an empty array when the requested offset exceeds the total.
    const offset = spec.page * spec.hitsPerPage;

    if (
      (spec.models.length > 1 || spec.terms.length > 1 || spec.radius !== undefined) &&
      spec.hitsPerPage > 0
    ) {
      const page = yield* unpackSearchPage(
        yield* rankedPage(sql, where, order, offset, spec.hitsPerPage),
      );

      return { page, hasTypoFallback };
    }

    const rows = yield* sql`SELECT (${count}) AS "nbHits", array_to_json(ARRAY(
      SELECT card FROM search.vehicle ${where}
      ORDER BY ${order} LIMIT ${spec.hitsPerPage} OFFSET ${offset}
    )) AS hits`;

    const [page] = yield* Schema.decodeUnknownEffect(SearchPageRows)(rows);

    return { page, hasTypoFallback };
  });
}

function readSearch(
  spec: SearchSpec,
  hiddenSources: BuyerAccess["hiddenSources"],
  hiddenYards: readonly HiddenYard[] = [],
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const { page, hasTypoFallback } = yield* executeReadSearch(
      spec,
      hiddenSources,
      hiddenYards,
      false,
    );

    if (page.nbHits > 0 || !hasTypoFallback) return page;

    const hasRestrictingFilters =
      spec.radius !== undefined ||
      spec.makes.length > 0 ||
      spec.models.length > 0 ||
      spec.yardNames.length > 0 ||
      spec.earliestArrival !== null ||
      spec.minimumYear !== null ||
      spec.maximumYear !== null ||
      spec.service !== null;

    if (hasRestrictingFilters) {
      const { radius: _droppedRadius, ...withoutRadius } = spec;

      const unfiltered = yield* vehicleSelection(
        {
          ...withoutRadius,
          makes: [],
          models: [],
          yardNames: [],
          earliestArrival: null,
          minimumYear: null,
          maximumYear: null,
          service: null,
        },
        hiddenSources,
        hiddenYards,
        { allowTypo: false },
      );

      const [check] = yield* Schema.decodeUnknownEffect(FoundRow)(
        yield* sql`SELECT EXISTS (SELECT 1 FROM search.vehicle ${unfiltered.where}) AS found`,
      );

      if (check.found) return page;
    }

    const fallback = yield* executeReadSearch(spec, hiddenSources, hiddenYards, true);

    return fallback.page;
  });
}

export function search(spec: SearchSpec) {
  return readSearch(spec, []);
}

export function searchForBuyer(access: BuyerAccess, spec: SearchSpec) {
  return readSearch(
    { ...spec, ...buyerPagination(access, spec) },
    access.hiddenSources,
    access.hiddenYards ?? [],
  );
}
