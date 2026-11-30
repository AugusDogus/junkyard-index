import { z } from "zod/v4";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { rawPage, wireShape } from "~/lib/search-shadow-page";

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  .refine((s) => Number.isFinite(Date.parse(s)));
const count = z.number().int().nonnegative();
const knownSources = new Set<string>(INGESTION_SOURCES);

function panelFilters(filters: string) {
  const parts = filters.split(" AND ");
  while (parts.length) {
    const tail = parts.at(-1);
    const name = tail && /^NOT source:"([a-z0-9]+)"$/.exec(tail)?.[1];
    if (!name || !knownSources.has(name)) break;
    parts.pop();
  }
  const remaining = parts.join(" AND ");
  return !remaining || wireShape.shape.filters.safeParse(remaining).success;
}
const retainedQuery = wireShape.extend({
  filters: z.string().refine(panelFilters).optional(),
});
const batch = z.strictObject({
  requests: z
    .array(
      z.union([
        retainedQuery,
        z.strictObject({ indexName: z.literal("omitted") }),
      ]),
    )
    .max(64),
});
const publicPage = rawPage.strict().extend({
  hits: z
    .array(
      z.strictObject({ objectID: z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/) }),
    )
    .max(1000),
  exhaustive: z.strictObject({ nbHits: z.boolean().optional() }).optional(),
});
const results = z.strictObject({
  results: z.array(z.union([publicPage, z.strictObject({})])).max(64),
});

export function compactJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return JSON.stringify(value) === text ? value : undefined;
  } catch {
    return undefined;
  }
}

const requestBody = z
  .string()
  .refine((text) => !text || batch.safeParse(compactJson(text)).success);
const responseBody = z
  .string()
  .refine(
    (text) =>
      !text ||
      /^\{"results":\[\{"hits":\[\{"vin":"[A-HJ-NPR-Z0-9]{17}",$/.test(text) ||
      results.safeParse(compactJson(text)).success,
  );
const metadata = {
  timestamp: date,
  signature: z.string().regex(/^[a-f0-9]{64}$/),
};
const row = z.discriminatedUnion("method", [
  z.strictObject({
    ...metadata,
    method: z.literal("OTHER"),
    pathname: z.literal("/other"),
    status: z.literal("other"),
    requestBody: z.literal(""),
    responseBody: z.literal(""),
  }),
  z.strictObject({
    ...metadata,
    method: z.literal("POST"),
    pathname: z.literal("/1/indexes/*/queries"),
    status: z.literal("200"),
    requestBody,
    responseBody,
    observedSubqueryCount: count.optional(),
    requestExhaustiveNbHits: z.boolean().optional(),
    requestHitCount: z
      .string()
      .regex(/^\d{1,10}$/)
      .optional(),
  }),
]);
export const LogSlice = z
  .strictObject({
    from: date,
    to: date,
    capturedAt: date,
    physicalPages: count.min(1).max(3),
    archivedRows: count.max(3000),
    lowerBracket: date.nullable(),
    upperBracket: date.nullable(),
    pageLimitReached: z.boolean(),
    logs: z.array(row).max(3000),
  })
  .refine((slice) => slice.logs.length <= slice.archivedRows);
