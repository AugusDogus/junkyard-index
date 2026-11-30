import { z } from "zod/v4";
import { INGESTION_SOURCES } from "../../src/lib/ingestion-source";
import { HiddenSources } from "../../src/lib/hidden-source";
import { SEARCH_CARD_ATTRIBUTES } from "../../src/lib/search-vehicles";
import { PLAN_TIERS } from "../../src/lib/plans";

const natural = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sourceList = z
  .array(z.enum(INGESTION_SOURCES))
  .refine((items) => items.length === new Set(items).size);
const grant = z
  .object({
    credential: z.enum([
      "secured",
      "unrestricted-server",
      "unrestricted-browser",
    ]),
    tier: z.enum(PLAN_TIERS),
    hiddenSources: sourceList,
    visibleLimit: z.literal(24).nullable(),
  })
  .strict();

export type ObservedGrant = z.infer<typeof grant>;

const flatRequest = z.record(z.string(), z.json());
const requestBatch = z
  .object({ requests: z.array(flatRequest).max(64) })
  .strict();
const rawPage = z.object({
  page: natural,
  hitsPerPage: natural.max(1000),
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
});
const responseBatch = z.object({ results: z.array(z.unknown()).max(64) });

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
    indexName: z.literal("vehicles"),
    query: catalogQuery.optional(),
    page: natural.optional(),
    hitsPerPage: natural.min(1).max(1000),
    facetFilters: z
      .array(
        z.array(z.enum(["yardTypes:self_service", "yardTypes:full_service"])),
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
const templates = z.array(template).min(1).max(500);

function canonical(value: z.core.util.JSONType): string {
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

function decodeWire(body: Record<string, z.core.util.JSONType>) {
  const { params, ...fields } = body;
  if (params === undefined) return fields;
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
  return fields;
}

function precision(page: z.infer<typeof rawPage>) {
  const modern = page.exhaustive?.nbHits;
  const old = page.exhaustiveNbHits;
  if (modern !== undefined && old !== undefined && modern !== old) return null;
  const exact = modern ?? old;
  return exact === undefined ? "unknown" : exact ? "exact" : "estimated";
}

// Both batches must come from one successfully completed transport attempt.
// Production browser and SSR adapters are deliberately outside this offline judge.
export function projectShadowBatch(input: {
  templates: unknown;
  grant: unknown;
  request: unknown;
  response: unknown;
}) {
  const approved = templates.safeParse(input.templates);
  const access = grant.safeParse(input.grant);
  const request = requestBatch.safeParse(input.request);
  const response = responseBatch.safeParse(input.response);
  if (
    !approved.success ||
    !access.success ||
    !request.success ||
    !response.success ||
    request.data.requests.length !== response.data.results.length
  )
    return { kind: "unpaired-or-invalid" } as const;
  const hidden = HiddenSources.of(access.data.hiddenSources);
  const byShape = new Map(
    approved.data.map(({ id, ...body }) => [
      canonical(HiddenSources.exclude(hidden, body)),
      id,
    ]),
  );
  if (
    byShape.size !== approved.data.length ||
    new Set(byShape.values()).size !== approved.data.length
  )
    return { kind: "unpaired-or-invalid" } as const;
  const receipts = [];
  let outsidePanel = 0;
  let invalidPage = 0;
  for (const [ordinal, body] of request.data.requests.entries()) {
    const wire = decodeWire(body);
    const id = wire && byShape.get(canonical(wire));
    if (id === undefined || id === null) {
      outsidePanel++;
      continue;
    }
    const parsed = rawPage.safeParse(response.data.results[ordinal]);
    if (!parsed.success) {
      invalidPage++;
      continue;
    }
    const page = parsed.data;
    const countPrecision = precision(page);
    const orderedVins = page.hits.map((hit) => hit.objectID);
    if (
      !countPrecision ||
      orderedVins.length > page.hitsPerPage ||
      new Set(orderedVins).size !== orderedVins.length
    ) {
      invalidPage++;
      continue;
    }
    receipts.push({
      template: id,
      ordinal,
      grant: access.data,
      effectivePage: page.page,
      effectiveHitsPerPage: page.hitsPerPage,
      total: page.nbHits,
      countPrecision,
      orderedVins,
    });
  }
  return {
    kind: "observed",
    batchSize: request.data.requests.length,
    receipts,
    outsidePanel,
    invalidPage,
  } as const;
}

if (import.meta.main) {
  const [filename] = process.argv.slice(2);
  if (!filename) throw new Error("Pass a private offline capture packet.");
  const packet: unknown = await Bun.file(filename).json();
  const input = z
    .object({
      templates: z.unknown(),
      grant: z.unknown(),
      request: z.unknown(),
      response: z.unknown(),
    })
    .strict()
    .parse(packet);
  const result = projectShadowBatch(input);
  if (result.kind !== "observed")
    throw new Error("Capture packet could not be paired.");
  console.log(
    JSON.stringify({
      batchSize: result.batchSize,
      matchedPages: result.receipts.length,
      orderedVins: result.receipts.reduce(
        (count, row) => count + row.orderedVins.length,
        0,
      ),
      outsidePanel: result.outsidePanel,
      invalidPages: result.invalidPage,
    }),
  );
}
