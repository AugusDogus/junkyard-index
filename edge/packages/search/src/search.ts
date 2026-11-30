import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { wordQuery } from "./word-query.ts";
import { BuyerAccess, buyerPagination } from "./buyer-access.ts";

export { BuyerAccess } from "./buyer-access.ts";

const values = Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(100));

const terms = Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9]+$/u))).check(
  Schema.isMaxLength(20),
  Schema.makeFilter((words) => words.join(" ").length <= 512, {
    description: "Search text must fit the 512-byte query limit.",
  }),
);

export const SearchSpec = Schema.Struct({
  terms,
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

const Count = Schema.Tuple([Schema.Struct({ n: Schema.Int })]);
const Cards = Schema.Array(Schema.Struct({ card: Schema.JsonObject }));

export function vehicleSelection(
  spec: SearchSpec,
  hiddenSources: BuyerAccess["hiddenSources"] = [],
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const clauses = [];

    if (hiddenSources.length) clauses.push(sql`source NOT IN ${sql.in(hiddenSources)}`);

    const lower = (names: readonly string[]) =>
      names.map((name) => name.toLocaleLowerCase("en-US"));

    if (spec.makes.length) clauses.push(sql`lower(make) IN ${sql.in(lower(spec.makes))}`);

    if (spec.models.length)
      clauses.push(sql`lower(card->>'model') IN ${sql.in(lower(spec.models))}`);

    if (spec.yardNames.length)
      clauses.push(sql`lower(card->>'locationName') IN ${sql.in(lower(spec.yardNames))}`);

    if (spec.earliestArrival !== null) clauses.push(sql`arrival_ts >= ${spec.earliestArrival}`);

    if (spec.minimumYear !== null) clauses.push(sql`year >= ${spec.minimumYear}`);

    if (spec.maximumYear !== null) clauses.push(sql`year <= ${spec.maximumYear}`);

    if (spec.service !== null) clauses.push(sql`service IN (${spec.service},'both')`);
    const words = [];
    const exactWords = [];
    const penalties = [];

    for (const [i, term] of spec.terms.entries()) {
      if (term.length >= 8 && /\d/u.test(term)) {
        const normalized = term.toUpperCase();
        clauses.push(
          term.length >= 17
            ? sql`search_vin = ${normalized}`
            : sql`search_vin >= ${normalized} AND search_vin < ${normalized + "\u{10ffff}"}`,
        );
      } else {
        const word = wordQuery(term, i === spec.terms.length - 1);
        words.push(word.all);
        exactWords.push(word.exact);

        if (word.interior !== null)
          penalties.push(sql`CASE
          WHEN words @@ to_tsquery('simple', ${word.exact}) THEN 0
          WHEN words @@ to_tsquery('simple', ${word.interior}) THEN 1 ELSE 2 END`);
      }
    }

    if (words.length) clauses.push(sql`words @@ to_tsquery('simple', ${words.join(" & ")})`);
    const where = clauses.length ? sql`WHERE ${sql.and(clauses)}` : sql``;

    const typoOrder = penalties.length ? sql`${sql.join(" + ")(penalties)} ASC,` : sql``;

    // Keep attribute boundaries. Flattening make and model would score them
    // as adjacent even when the phrase never appears in a single field.
    const phraseOrder =
      exactWords.length > 1 && exactWords.length === spec.terms.length
        ? sql`EXISTS (SELECT FROM unnest(
            ARRAY[make, card->>'model', card->>'sourceModel', color, year::text] || make_aliases
          ) field WHERE to_tsvector('simple', field) @@ to_tsquery('simple', ${exactWords.join(" <-> ")})) DESC,`
        : sql``;

    return {
      where,
      filtered: clauses.length > 0,
      order: sql`${typoOrder} ${phraseOrder} known DESC, arrival_ts DESC, vin`,
    };
  });
}

function readSearch(spec: SearchSpec, hiddenSources: BuyerAccess["hiddenSources"]) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { where, order, filtered } = yield* vehicleSelection(spec, hiddenSources);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        const count = filtered
          ? yield* sql`SELECT count(*)::integer AS n FROM search.vehicle ${where}`
          : yield* sql`SELECT coalesce(sum(vehicles),0)::integer AS n FROM search.facet_count`;

        const [total] = yield* Schema.decodeUnknownEffect(Count)(count);

        const page = yield* sql`SELECT card FROM search.vehicle ${where}
        ORDER BY ${order} LIMIT ${spec.hitsPerPage} OFFSET ${spec.page * spec.hitsPerPage}`;

        const cards = yield* Schema.decodeUnknownEffect(Cards)(page);

        return { nbHits: total.n, hits: cards.map((item) => item.card) };
      }),
    );
  });
}

export function search(spec: SearchSpec) {
  return readSearch(spec, []);
}

export function searchForBuyer(access: BuyerAccess, spec: SearchSpec) {
  return readSearch({ ...spec, ...buyerPagination(access, spec) }, access.hiddenSources);
}
