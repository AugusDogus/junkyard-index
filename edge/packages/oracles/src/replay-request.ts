import { SearchSpec } from "@junkyard-index/search";
import { Effect, Schema } from "effect";

class UnsupportedRequest extends Schema.TaggedError<UnsupportedRequest>()("UnsupportedRequest", {
  message: Schema.String,
}) {}

const unsupported = (message: string) => new UnsupportedRequest({ message });
const textOrNumber = Schema.Union([Schema.Int, Schema.String]);
const numericFilters = Schema.Array(Schema.String);

const Params = Schema.Struct({
  params: Schema.optional(Schema.String),
  query: Schema.optional(Schema.String),
  aroundLatLng: Schema.optional(Schema.String),
  aroundRadius: Schema.optional(textOrNumber),
  filters: Schema.optional(Schema.String),
  hitsPerPage: Schema.optional(textOrNumber),
  page: Schema.optional(textOrNumber),
  numericFilters: Schema.optional(
    Schema.Union([numericFilters, Schema.fromJsonString(numericFilters)]),
  ),
});

const Multi = Schema.Struct({
  requests: Schema.Tuple([
    Schema.Struct({ indexName: Schema.Literal("vehicles"), ...Params.fields }),
  ]),
});

const strict = { onExcessProperty: "error" } as const;

const atom =
  /(make|model|locationName|yardTypes):(?:"((?:[^"\\]|\\["\\])*)"|([a-z_]+))|availableDateTs\s*>=\s*(\d+)|NOT source:(?:"([a-z0-9_-]+)"|([a-z0-9_-]+))/uy;

function readFilters(expression: string) {
  return Effect.gen(function* () {
    const facets = new Map<string, string[]>();
    const excludedSources: string[] = [];
    let earliestArrival: number | null = null;
    let offset = 0;

    while (offset < expression.length) {
      const group = expression[offset] === "(";

      if (group) offset++;
      let field: string | undefined;

      do {
        // Sticky matching keeps quoted AND and OR inside their facet value.
        atom.lastIndex = offset;
        const match = atom.exec(expression);

        if (!match) return yield* unsupported("Unsupported recorded filter atom.");
        offset = atom.lastIndex;

        const excluded = match[5] ?? match[6];

        if (excluded !== undefined) {
          if (group) return yield* unsupported("Unsupported grouped source exclusion.");
          excludedSources.push(excluded);
        } else if (match[4] !== undefined) {
          if (group || earliestArrival !== null)
            return yield* unsupported("Unsupported numeric disjunction.");
          earliestArrival = Number(match[4]);
        } else {
          const name = match[1];
          const value = (match[2] ?? match[3])?.replace(/\\(["\\])/gu, "$1");

          if (!name || !value || (field ? field !== name : facets.has(name)))
            return yield* unsupported("Unsupported mixed or repeated facet conjunction.");
          field = name;
          const values = facets.get(name) ?? [];
          values.push(value);
          facets.set(name, values);
        }

        if (!group || !expression.startsWith(" OR ", offset)) break;
        offset += 4;
      } while (offset < expression.length);

      if (group && expression[offset++] !== ")")
        return yield* unsupported("Unterminated recorded filter group.");

      if (offset === expression.length) break;

      if (!expression.startsWith(" AND ", offset))
        return yield* unsupported("Unsupported recorded filter operator.");
      offset += 5;

      if (offset === expression.length)
        return yield* unsupported("Trailing recorded filter operator.");
    }

    const services = facets.get("yardTypes") ?? [];

    if (services.length > 1) return yield* unsupported("Unsupported service disjunction.");

    const filters = {
      makes: facets.get("make") ?? [],
      models: facets.get("model") ?? [],
      yardNames: facets.get("locationName") ?? [],
      service: services[0] ?? null,
      earliestArrival,
    };

    return excludedSources.length ? { ...filters, excludedSources } : filters;
  });
}

function readRadius(params: typeof Params.Type) {
  const { aroundLatLng, aroundRadius } = params;

  if (aroundLatLng === undefined && aroundRadius === undefined) return Effect.succeed({});

  const decimalPair =
    /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*$/u;

  const pair = aroundLatLng?.match(decimalPair);

  if (!pair || aroundRadius === undefined || !/^\d+$/u.test(String(aroundRadius)))
    return Effect.fail(
      unsupported(
        "Recorded radius searches require a coordinate pair and a positive radius in meters.",
      ),
    );

  return Effect.succeed({
    radius: { lat: Number(pair[1]), lng: Number(pair[2]), meters: Number(aroundRadius) },
  });
}

export function parseRecordedRequest(path: string, body: string) {
  return Effect.gen(function* () {
    let input: typeof Params.Type;

    if (path === "/1/indexes/*/queries") {
      const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Multi))(body, strict);
      const { indexName: _index, ...fields } = data.requests[0];
      input = fields;
    } else if (path === "/1/indexes/vehicles/query") {
      input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Params))(body, strict);
    } else return yield* unsupported("Unsupported recorded endpoint.");
    const { params, ...explicit } = input;
    const encoded = new URLSearchParams(params);
    const entries = [...encoded];

    if (
      entries.length !== new Set(encoded.keys()).size ||
      entries.some(([key]) => Object.hasOwn(explicit, key))
    )
      return yield* unsupported("Duplicate request parameter.");

    const merged = yield* Schema.decodeUnknownEffect(Params)(
      { ...Object.fromEntries(entries), ...explicit },
      strict,
    );

    if (merged.params !== undefined)
      return yield* unsupported("Nested encoded request parameters.");
    const filters = yield* readFilters(merged.filters ?? "");
    let minimumYear: number | null = null;
    let maximumYear: number | null = null;

    for (const filter of merged.numericFilters ?? []) {
      const match = /^year(>=|<=)(\d{4})$/u.exec(filter);

      if (!match) return yield* unsupported("Unsupported numeric filter.");
      const year = Number(match[2]);

      if (match[1] === ">=") minimumYear = Math.max(minimumYear ?? year, year);
      else maximumYear = Math.min(maximumYear ?? year, year);
    }

    const query = merged.query?.trim().toLowerCase() ?? "";

    if (query && !/^[a-z0-9]+(?:\s+[a-z0-9]+)*$/u.test(query))
      return yield* unsupported("Unsupported recorded text syntax.");

    return yield* Schema.decodeUnknownEffect(SearchSpec)({
      ...filters,
      ...(yield* readRadius(merged)),
      minimumYear,
      maximumYear,
      terms: query ? query.split(/\s+/u) : [],
      page: Number(merged.page ?? 0),
      hitsPerPage: Number(merged.hitsPerPage ?? 1000),
    });
  }).pipe(
    Effect.mapError((error) =>
      error instanceof UnsupportedRequest
        ? error
        : unsupported("Recorded parameters do not match the supported search schema."),
    ),
  );
}
