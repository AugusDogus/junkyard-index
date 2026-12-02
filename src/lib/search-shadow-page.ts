import { z } from "zod/v4";
import { INGESTION_SOURCES } from "./ingestion-source";
import { SEARCH_CARD_ATTRIBUTES } from "./search-vehicles";
import { PLAN_TIERS } from "./plans";

const natural = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sourceList = z
  .array(z.enum(INGESTION_SOURCES))
  .refine((items) => items.length === new Set(items).size);
export const grant = z
  .object({
    credential: z.enum([
      "secured",
      "unrestricted-server",
      "unrestricted-browser",
    ]),
    tier: z.enum(PLAN_TIERS),
    hiddenSources: sourceList,
    visibleLimit: z.union([z.literal(24), z.null(), z.literal("unknown")]),
  })
  .strict();

export type ObservedGrant = z.infer<typeof grant>;

const flatRequest = z.record(z.string(), z.json());
export const requestBatch = z
  .object({ requests: z.array(flatRequest).max(64) })
  .strict();
const responseHits = {
  nbHits: natural,
  exhaustiveNbHits: z.boolean().optional(),
  exhaustive: z.object({ nbHits: z.boolean().optional() }).optional(),
  hits: z
    .array(
      z.object({
        objectID: z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/),
      }),
    )
    .max(1000),
};
export const rawPage = z.object({
  page: natural,
  hitsPerPage: natural.max(1000),
  ...responseHits,
});

const offsetPage = z.object({
  ...responseHits,
  hits: responseHits.hits.max(24),
  offset: z.literal(0),
  length: z.literal(24),
  page: z.never().optional(),
  hitsPerPage: z.never().optional(),
});

// Free keys pin the same first 24 hits in both Algolia pagination formats.
// Keep archived pages in their original receipt schema.
export const physicalPage = z.union([
  rawPage.extend({
    offset: z.never().optional(),
    length: z.never().optional(),
  }),
  offsetPage.transform(
    ({ offset, length, nbHits, hits, exhaustive, exhaustiveNbHits }) => ({
      page: offset,
      hitsPerPage: length,
      nbHits,
      exhaustiveNbHits,
      exhaustive,
      hits,
    }),
  ),
]);

export const responseBatch = z.object({
  results: z.array(z.unknown()).max(64),
});

// The only named queries are reviewed public catalog phrases. Arbitrary query
// text, facets and geography never become a receipt, even in a query digest.
const publicPhrases = new Set([
  "",
  "audi",
  "audi q5",
  "audi sq5",
  "ford",
  "toyota",
]);
const catalogQuery = z
  .string()
  .max(8)
  .refine((value) => publicPhrases.has(value.toLowerCase()));
const template = z
  .object({
    id: natural.positive(),
    indexName: z.enum([
      "vehicles",
      "vehicles_newest",
      "vehicles_oldest",
      "vehicles_year_asc",
      "vehicles_year_desc",
    ]),
    query: catalogQuery.optional(),
    page: natural.optional(),
    hitsPerPage: natural.min(1).max(1000),
    facetFilters: z
      .array(
        z.union([
          z.enum(["yardTypes:self_service", "yardTypes:full_service"]),
          z.array(z.enum(["yardTypes:self_service", "yardTypes:full_service"])),
        ]),
      )
      .optional(),
    filters: z
      .enum([
        "yardTypes:self_service",
        "yardTypes:full_service",
        'make:"Toyota"',
        'make:"Ford"',
        'make:"Audi"',
      ])
      .optional(),
    numericFilters: z
      .array(z.string().regex(/^year(?:>=|<=)(?:18|19|20)\d{2}$/))
      .max(2)
      .optional(),
    attributesToRetrieve: z.array(z.enum(SEARCH_CARD_ATTRIBUTES)).optional(),
    highlightPreTag: z.literal("__ais-highlight__").optional(),
    highlightPostTag: z.literal("__/ais-highlight__").optional(),
    attributesToHighlight: z.tuple([]).optional(),
    attributesToSnippet: z.tuple([]).optional(),
    facets: z
      .array(
        z.enum([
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
      )
      .optional(),
    maxValuesPerFacet: natural.max(1000).optional(),
    advancedSyntax: z.literal(true).optional(),
    advancedSyntaxFeatures: z
      .tuple([z.literal("exactPhrase"), z.literal("excludeWords")])
      .optional(),
  })
  .strict();
export const templates = z.array(template).min(1).max(500);
export const wireShape = template.omit({ id: true });

export function canonical(value: z.core.util.JSONType): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

const geoFlags = ["aroundLatLngViaIP", "getRankingInfo"];

export function decodeWire(body: Record<string, z.core.util.JSONType>) {
  const { params = "", ...fields } = body;
  if (typeof params !== "string") return null;
  for (const [key, value] of new URLSearchParams(params)) {
    if (
      Object.hasOwn(fields, key) ||
      ["__proto__", "prototype", "constructor"].includes(key)
    )
      return null;
    if (
      ["page", "hitsPerPage", "maxValuesPerFacet"].includes(key) &&
      /^\d{1,6}$/.test(value)
    )
      fields[key] = Number(value);
    else if (geoFlags.includes(key) && value === "false") fields[key] = false;
    else if (
      value.startsWith("[") ||
      (key === "advancedSyntax" && value === "true")
    ) {
      try {
        const parsed = z.json().safeParse(JSON.parse(value));
        if (!parsed.success) return null;
        fields[key] = parsed.data;
      } catch {
        return null;
      }
    } else fields[key] = value;
  }
  // The search page sends false for disabled geo options. Strip them only
  // after merging params so duplicate flags still fail the check above.
  for (const key of geoFlags) {
    if (fields[key] === false) delete fields[key];
  }
  return fields;
}

export function precision(page: z.infer<typeof rawPage>) {
  const modern = page.exhaustive?.nbHits;
  const old = page.exhaustiveNbHits;
  if (modern !== undefined && old !== undefined && modern !== old) return null;
  const exact = modern ?? old;
  return exact === undefined ? "unknown" : exact ? "exact" : "estimated";
}
