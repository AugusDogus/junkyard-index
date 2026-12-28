import { Effect, Schema } from "effect";
import { SqlClient, type Statement } from "effect/sql";

import { distanceMeters, radiusBoundingBox, SearchRadius } from "./search-distance.ts";
import { defaultCountRows } from "./default-count.ts";
import {
  buildSearchTokenGroups,
  isSingleWordMakeTerm,
  splitAlphanumericCode,
  translateQueryAlias,
} from "./query-aliases.ts";
import { SearchPageRows, unpackSearchPage } from "./search-page.ts";
import { wordQuery } from "./word-query.ts";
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
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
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
    const words: string[] = [];
    const exactWords: string[] = [];
    const strictWords: string[] = [];
    const phraseWords: string[] = [];
    const nonVinTerms: string[] = [];
    const penalties = [];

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

    for (const [i, term] of searchTerms.entries()) {
      if (isVinTerm(term)) {
        const normalized = term.toUpperCase();
        clauses.push(
          term.length >= 17
            ? sql`search_vin = ${normalized}`
            : sql`search_vin >= ${normalized} AND search_vin < ${normalized + "\u{10ffff}"}`,
        );
      } else {
        const isLast = i === searchTerms.length - 1;
        const word = wordQuery(term, isLast);
        const isNumeric = /^[0-9]+$/u.test(term);
        // PostgreSQL's simple parser turns hyphenated letter-digit model codes
        // ("F-150", "CX-5", "S-10") into signed integer lexemes ("-150", "-5",
        // "-10"). Match both unsigned and hyphen-prefixed digit tokens so
        // hyphenated queries and space-separated queries both match indexed models.
        const baseExact = isNumeric ? `(${word.exact} | -${word.exact})` : word.exact;
        const baseStrict = isNumeric ? `(${term} | -${term})` : term;
        const baseAll = isNumeric ? `(${word.exact} | -${word.exact})` : word.all;

        const alias = isNumeric ? null : translateQueryAlias(term);
        const split = isNumeric || alias ? null : splitAlphanumericCode(term);

        let termAll = baseAll;
        let termExact = baseExact;
        let termStrict = baseStrict;
        let termPhrase = baseExact;

        if (alias) {
          const aliasExact =
            alias.tokens.length === 1
              ? `${alias.tokens[0]}${isLast ? ":*" : ""}`
              : `(${alias.tokens.join(" & ")})`;

          const aliasStrict =
            alias.tokens.length === 1 ? alias.tokens[0] : `(${alias.tokens.join(" & ")})`;

          const aliasPhrase =
            alias.tokens.length === 1
              ? `${alias.tokens[0]}${isLast ? ":*" : ""}`
              : `(${alias.tokens
                  .map((token, idx) =>
                    idx === alias.tokens.length - 1 && isLast ? `${token}:*` : token,
                  )
                  .join(" <-> ")})`;

          termAll = `(${baseAll} | ${aliasExact})`;
          termExact = `(${baseExact} | ${aliasExact})`;
          termStrict = `(${baseStrict} | ${aliasStrict})`;
          termPhrase = `(${baseExact} | ${aliasPhrase})`;
        } else if (split) {
          const [prefix, digits] = split;
          const splitClause = `(${prefix} <-> (${digits} | -${digits}))`;
          termAll = `(${baseAll} | ${splitClause})`;
          termExact = `(${baseExact} | ${splitClause})`;
          termStrict = `(${baseStrict} | ${splitClause})`;
          termPhrase = `(${baseExact} | ${splitClause})`;
        }

        nonVinTerms.push(term);
        words.push(termAll);
        exactWords.push(termExact);
        strictWords.push(termStrict);
        phraseWords.push(termPhrase);

        if (!makeMatchesTerm && word.interior !== null)
          penalties.push(sql`CASE
          WHEN words @@ to_tsquery('simple', ${termExact}) THEN 0
          WHEN words @@ to_tsquery('simple', ${word.interior}) THEN 1 ELSE 2 END`);
      }
    }

    // Single-word make queries ("ford", "chevy") always live in `words` and stay on
    // `search.vehicle_match`. Other queries also check `search_tokens` so trim words
    // ("camry le", "honda civic lx", "f-150 lariat") match at query time.
    const allowTrimTokens =
      nonVinTerms.length > 0 &&
      !(nonVinTerms.length === 1 && isSingleWordMakeTerm(nonVinTerms[0] ?? ""));

    const tokenGroups = allowTrimTokens ? buildSearchTokenGroups(nonVinTerms) : [];

    const tokenClause =
      tokenGroups.length > 0
        ? sql.or(
            tokenGroups.map(
              (group) =>
                sql`search_tokens @> ARRAY[${sql.join(",", false)(group.map((t) => sql`${t}`))}]::text[]`,
            ),
          )
        : null;

    if (words.length && tokenClause) {
      clauses.push(sql`(words @@ to_tsquery('simple', ${words.join(" & ")}) OR (${tokenClause}))`);
    } else if (words.length) {
      clauses.push(sql`words @@ to_tsquery('simple', ${words.join(" & ")})`);
    }

    const where = clauses.length ? sql`WHERE ${sql.and(clauses)}` : sql``;

    // Exact make/model matches in `words` rank first, then exact trim matches in
    // `search_tokens`, then prefix-only `words` matches, then typo matches.
    const matchTierOrder = tokenClause
      ? sql`CASE
          WHEN words @@ to_tsquery('simple', ${strictWords.join(" & ")}) THEN 0
          WHEN (${tokenClause}) THEN 1
          WHEN words @@ to_tsquery('simple', ${exactWords.join(" & ")}) THEN 2
          ELSE 3 END ASC,`
      : sql``;

    const typoOrder = penalties.length ? sql`${sql.join(" + ")(penalties)} ASC,` : sql``;

    // Keep attribute boundaries. Flattening make and model would score them
    // as adjacent even when the phrase never appears in a single field.
    const phraseOrder =
      phraseWords.length > 1 && phraseWords.length === searchTerms.length
        ? sql`EXISTS (SELECT FROM unnest(
            ARRAY[make, card->>'model', card->>'sourceModel', color, year::text] || make_aliases
          ) field WHERE to_tsvector('simple', field) @@ to_tsquery('simple', ${phraseWords.join(" <-> ")})) DESC,`
        : sql``;

    return {
      where,
      filtered: clauses.length > 0,
      usesSearchTokens: tokenClause !== null,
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

function readSearch(
  spec: SearchSpec,
  hiddenSources: BuyerAccess["hiddenSources"],
  hiddenYards: readonly HiddenYard[] = [],
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const { where, order, receiptEligible } = yield* vehicleSelection(
      spec,
      hiddenSources,
      hiddenYards,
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
    )
      return yield* unpackSearchPage(
        yield* rankedPage(sql, where, order, offset, spec.hitsPerPage),
      );

    const rows = yield* sql`SELECT (${count}) AS "nbHits", array_to_json(ARRAY(
      SELECT card FROM search.vehicle ${where}
      ORDER BY ${order} LIMIT ${spec.hitsPerPage} OFFSET ${offset}
    )) AS hits`;

    const [page] = yield* Schema.decodeUnknownEffect(SearchPageRows)(rows);

    return page;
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
