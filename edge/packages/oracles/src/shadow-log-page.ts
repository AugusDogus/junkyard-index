import { isDeepStrictEqual } from "node:util";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Option, Schema } from "effect";
import { recordedFirstHit } from "./recorded-first-hit.ts";

const optional = Schema.optionalKey;
const natural = Schema.Natural;
const vin = Schema.String.check(Schema.isPattern(/^[A-HJ-NPR-Z0-9]{17}$/u));
const services = Schema.Literals(["yardTypes:self_service", "yardTypes:full_service"]);

const index = Schema.Literals([
  "vehicles",
  "vehicles_newest",
  "vehicles_oldest",
  "vehicles_year_asc",
  "vehicles_year_desc",
]);

const request = Schema.Struct({
  indexName: index,
  query: optional(Schema.String.check(Schema.isPattern(/^(?:audi(?: (?:s?q5))?|ford|toyota)?$/iu))),
  hitsPerPage: natural.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  page: optional(natural),
  facetFilters: optional(Schema.Array(Schema.Union([services, Schema.Array(services)]))),
  filters: optional(
    Schema.Literals([
      'make:"Toyota"',
      'make:"Audi"',
      'make:"Ford"',
      "yardTypes:self_service",
      "yardTypes:full_service",
    ]),
  ),
  numericFilters: optional(
    Schema.Array(Schema.String.check(Schema.isPattern(/^year(?:>=|<=)(?:18|19|20)\d{2}$/u))).check(
      Schema.isMaxLength(2),
    ),
  ),
  attributesToRetrieve: optional(
    Schema.Array(
      Schema.Literals([
        "objectID",
        "year",
        "make",
        "model",
        "color",
        "vin",
        "stockNumber",
        "availableDate",
        "arrivalDate",
        "source",
        "locationCode",
        "locationName",
        "locationCity",
        "stateAbbr",
        "_geoloc",
        "section",
        "row",
        "space",
        "engine",
        "trim",
        "transmission",
        "sourceModel",
        "imageUrl",
        "detailsUrl",
        "isMissing",
        "missingSinceAt",
      ]),
    ),
  ),
  highlightPreTag: optional(Schema.Literal("__ais-highlight__")),
  highlightPostTag: optional(Schema.Literal("__/ais-highlight__")),
  attributesToHighlight: optional(Schema.Tuple([])),
  attributesToSnippet: optional(Schema.Tuple([])),
  facets: optional(
    Schema.Array(
      Schema.Literals([
        "make",
        "makeAliases",
        "model",
        "color",
        "year",
        "stateAbbr",
        "locationName",
        "source",
        "yardTypes",
      ]),
    ),
  ),
  maxValuesPerFacet: optional(natural.check(Schema.isLessThanOrEqualTo(1000))),
  advancedSyntax: optional(Schema.Literal(true)),
  advancedSyntaxFeatures: optional(
    Schema.Tuple([Schema.Literal("exactPhrase"), Schema.Literal("excludeWords")]),
  ),
});

const vins = Schema.Array(vin).check(
  Schema.makeFilter((items) => new Set(items).size === items.length),
);

const page = Schema.Struct({
  ordinal: natural,
  request,
  effectivePage: natural,
  effectiveHitsPerPage: natural.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  total: natural,
  countPrecision: Schema.Literals(["exact", "estimated", "unknown"]),
  orderedVins: vins,
  mounted: optional(
    Schema.Struct({
      visibleLimit: Schema.NullOr(Schema.Literal(24)),
      positions: Schema.Array(natural),
    }),
  ),
});

export const Paired = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("paired"),
  sentAt: natural,
  grant: Schema.NullOr(
    Schema.Struct({
      credential: Schema.Literals(["secured", "unrestricted-browser"]),
      tier: Schema.Literals(["free", "lite", "full"]),
      hiddenSources: Schema.Array(IngestionSource).check(
        Schema.makeFilter((items) => new Set(items).size === items.length),
      ),
      visibleLimit: Schema.Literal("unknown"),
    }),
  ),
  batchSize: natural.check(Schema.isLessThanOrEqualTo(64)),
  auxiliary: natural,
  outsidePanel: natural,
  invalidPages: natural,
  unknownGrant: natural,
  oversized: natural,
  pages: Schema.Array(page),
}).check(
  Schema.makeFilter(
    (b) =>
      b.auxiliary +
        b.outsidePanel +
        b.invalidPages +
        b.unknownGrant +
        b.oversized +
        b.pages.length ===
        b.batchSize &&
      new Set(b.pages.map((p) => p.ordinal)).size === b.pages.length &&
      b.pages.every(
        (p) => p.ordinal < b.batchSize && p.orderedVins.length <= p.effectiveHitsPerPage,
      ) &&
      (b.pages.length === 0 || b.grant !== null),
  ),
);

export const ArchivedLog = Schema.Struct({
  timestamp: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u),
    Schema.makeFilter((s) => Number.isFinite(Date.parse(s))),
  ),
  signature: Schema.NonEmptyString,
  method: Schema.String,
  pathname: Schema.String,
  status: Schema.String,
  requestBody: Schema.String,
  responseBody: Schema.String,
  requestHitCount: optional(Schema.String),
  requestExhaustiveNbHits: optional(Schema.Boolean),
  observedSubqueryCount: optional(natural),
});

const wire = Schema.Record(Schema.String, Schema.Json);

const requestBatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ requests: Schema.Array(wire) })),
);

const responseBatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ results: Schema.Array(Schema.Json) })),
);

const answer = Schema.decodeUnknownOption(
  Schema.Struct({
    page: natural,
    hitsPerPage: natural,
    nbHits: natural,
    hits: Schema.Array(Schema.Struct({ objectID: vin })),
    exhaustiveNbHits: optional(Schema.Boolean),
    exhaustive: optional(Schema.Struct({ nbHits: optional(Schema.Boolean) })),
  }),
);

const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

function decodedWire(raw: typeof wire.Type) {
  const { params, ...explicit } = raw;
  const fields = new Map(Object.entries(explicit));

  if (params === undefined) return explicit;

  if (!Schema.is(Schema.String)(params)) return null;

  for (const [key, value] of new URLSearchParams(params)) {
    if (fields.has(key) || ["__proto__", "prototype", "constructor"].includes(key)) return null;

    if (["page", "hitsPerPage", "maxValuesPerFacet"].includes(key) && /^\d{1,6}$/u.test(value))
      fields.set(key, Number(value));
    else if (value.startsWith("[") || (key === "advancedSyntax" && value === "true")) {
      const parsed = json(value);

      if (Option.isNone(parsed)) return null;
      fields.set(key, parsed.value);
    } else fields.set(key, value);
  }

  return Object.fromEntries(fields);
}

function matchesRequest(
  p: typeof page.Type,
  raw: typeof wire.Type,
  hidden: readonly IngestionSource[],
) {
  const fields = decodedWire(raw);

  if (!fields) return false;

  const filters = [
    p.request.filters,
    ...IngestionSource.literals
      .filter((s) => hidden.includes(s))
      .map((s) => 'NOT source:"' + s + '"'),
  ]
    .filter(Boolean)
    .join(" AND ");

  const expected = filters ? { ...p.request, filters } : p.request;

  return isDeepStrictEqual(fields, expected);
}

function matchesAnswer(
  p: typeof page.Type,
  raw: Schema.Json,
  log: typeof ArchivedLog.Type,
  single: boolean,
) {
  const parsed = answer(raw);

  if (Option.isNone(parsed)) return null;
  const v = parsed.value;

  const flags = [
    v.exhaustive?.nbHits,
    v.exhaustiveNbHits,
    single ? log.requestExhaustiveNbHits : undefined,
  ].filter((v) => v !== undefined);

  if (new Set(flags).size > 1) return false;
  const precision = flags.length === 0 ? "unknown" : flags[0] ? "exact" : "estimated";

  return (
    p.effectiveHitsPerPage === v.hitsPerPage &&
    p.effectivePage === v.page &&
    p.total === v.nbHits &&
    p.countPrecision === precision &&
    (!single || log.requestHitCount === undefined || String(v.nbHits) === log.requestHitCount) &&
    isDeepStrictEqual(
      p.orderedVins,
      v.hits.map((h) => h.objectID),
    )
  );
}

// A clipped candidate remains a possible collision until a trusted field rules it out.
export function compareShadowBatch(b: typeof Paired.Type, log: typeof ArchivedLog.Type) {
  if (
    !b.grant ||
    !b.pages.length ||
    (log.observedSubqueryCount !== undefined && log.observedSubqueryCount !== b.batchSize)
  )
    return "different";
  const requests = requestBatch(log.requestBody);

  if (
    Option.isSome(requests) &&
    (requests.value.requests.length !== b.batchSize ||
      !b.pages.every((p) => {
        const raw = requests.value.requests[p.ordinal];

        return raw !== undefined && matchesRequest(p, raw, b.grant?.hiddenSources ?? []);
      }))
  )
    return "different";
  const result = responseBatch(log.responseBody);

  if (Option.isSome(result)) {
    if (result.value.results.length !== b.batchSize) return "different";

    const answers = b.pages.map((p) => {
      const raw = result.value.results[p.ordinal];

      return raw === undefined ? null : matchesAnswer(p, raw, log, b.batchSize === 1);
    });

    if (answers.includes(false)) return "different";

    if (answers.includes(null)) return "partial";

    return Option.isSome(requests) ? "complete" : "partial";
  }

  const first = recordedFirstHit(log.pathname, log.responseBody);
  const p = b.pages.find((p) => p.ordinal === 0);

  if (p && first !== null && p.orderedVins[0] !== first) return "different";

  if (
    b.batchSize === 1 &&
    p &&
    log.requestHitCount !== undefined &&
    log.requestHitCount !== String(p.total)
  )
    return "different";

  if (
    b.batchSize === 1 &&
    p &&
    log.requestExhaustiveNbHits !== undefined &&
    p.countPrecision !== (log.requestExhaustiveNbHits ? "exact" : "estimated")
  )
    return "different";

  return p && first !== null && Option.isSome(requests) ? "retained-first-vin" : "partial";
}

// Apply the browser's public panel to the archived request independently. The
// browser's omitted-page counters cannot establish that a subquery was auxiliary.
const panelRequest = Schema.decodeUnknownOption(request, { onExcessProperty: "error" });

export function archivedPanelOrdinals(log: typeof ArchivedLog.Type) {
  const batch = requestBatch(log.requestBody);

  if (Option.isNone(batch)) return null;
  const ordinals = [];

  for (const [ordinal, raw] of batch.value.requests.entries()) {
    const fields = decodedWire(raw);

    if (!fields) return null;

    if (fields.type === "facet" || fields.hitsPerPage === 0) continue;
    const { filters, ...other } = fields;

    if (filters === undefined) {
      if (Option.isSome(panelRequest(other))) ordinals.push(ordinal);
      continue;
    }

    if (!Schema.is(Schema.String)(filters)) continue;
    const parts = filters.split(" AND ");

    while (parts.length) {
      const tail = parts.at(-1);
      const name = tail && /^NOT source:"([a-z0-9]+)"$/u.exec(tail)?.[1];

      if (!name || !Schema.is(IngestionSource)(name)) break;
      parts.pop();
    }

    const searchFilters = parts.join(" AND ");

    if (Option.isSome(panelRequest(searchFilters ? { ...other, filters: searchFilters } : other)))
      ordinals.push(ordinal);
  }

  return ordinals;
}
