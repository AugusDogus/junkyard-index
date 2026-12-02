import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";

const optional = Schema.optionalKey;
const natural = Schema.Natural;
export const PublicVin = Schema.String.check(Schema.isPattern(/^[A-HJ-NPR-Z0-9]{17}$/u));
const services = Schema.Literals(["yardTypes:self_service", "yardTypes:full_service"]);

const index = Schema.Literals([
  "vehicles",
  "vehicles_newest",
  "vehicles_oldest",
  "vehicles_year_asc",
  "vehicles_year_desc",
]);

const publicPhrases = new Set(["", "audi", "audi q5", "audi sq5", "ford", "toyota"]);

export const ObservedRequest = Schema.Struct({
  indexName: index,
  query: optional(
    Schema.String.check(Schema.makeFilter((value) => publicPhrases.has(value.toLowerCase()))),
  ),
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
        "state",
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

const vins = Schema.Array(PublicVin).check(
  Schema.makeFilter((items) => new Set(items).size === items.length),
);

export const ObservedPage = Schema.Struct({
  ordinal: natural,
  request: ObservedRequest,
  effectivePage: natural,
  effectiveHitsPerPage: natural.check(Schema.isLessThanOrEqualTo(1000)),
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

export const PairedSubmission = Schema.Struct({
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
  pages: Schema.Array(ObservedPage),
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
