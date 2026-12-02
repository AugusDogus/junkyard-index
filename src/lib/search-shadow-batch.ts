import { z } from "zod/v4";
import { HiddenSources } from "./hidden-source";
import {
  decodeWire,
  grant,
  precision,
  physicalPage,
  requestBatch,
  responseBatch,
  wireShape,
  type ObservedGrant,
} from "./search-shadow-page";

const count = z.number().int().min(0).max(64);
const mounted = z
  .object({
    visibleLimit: z.union([z.literal(24), z.null()]),
    positions: z.array(z.number().int().min(0).max(999)).min(1).max(1000),
  })
  .strict();
const page = z
  .object({
    ordinal: count,
    request: wireShape,
    effectivePage: z.number().int().nonnegative().max(10_000),
    effectiveHitsPerPage: z.number().int().nonnegative().max(1000),
    total: z.number().int().nonnegative().max(100_000_000),
    countPrecision: z.enum(["exact", "estimated", "unknown"]),
    mounted: mounted.optional(),
    orderedVins: z.array(z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/)).max(1000),
  })
  .strict()
  .refine(
    (item) =>
      item.orderedVins.length <= item.effectiveHitsPerPage &&
      new Set(item.orderedVins).size === item.orderedVins.length &&
      (!item.mounted ||
        ((item.mounted.visibleLimit === null || item.effectivePage === 0) &&
          item.mounted.positions.every(
            (slot, index, positions) =>
              slot <
                Math.min(
                  item.orderedVins.length,
                  item.mounted?.visibleLimit ?? 1000,
                ) &&
              (index === 0 || slot > (positions[index - 1] ?? slot)),
          ))),
  );
const paired = z
  .object({
    version: z.literal(1),
    kind: z.literal("paired"),
    sentAt: z.number().int().nonnegative(),
    grant: grant
      .extend({
        credential: z.enum(["secured", "unrestricted-browser"]),
        visibleLimit: z.literal("unknown"),
      })
      .nullable(),
    batchSize: count,
    auxiliary: count,
    outsidePanel: count,
    invalidPages: count,
    unknownGrant: count,
    oversized: count,
    pages: z.array(page).max(64),
  })
  .strict()
  .refine(
    (b) =>
      b.pages.length +
        b.auxiliary +
        b.outsidePanel +
        b.invalidPages +
        b.unknownGrant +
        b.oversized ===
        b.batchSize &&
      new Set(b.pages.map((p) => p.ordinal)).size === b.pages.length &&
      b.pages.every((p) => p.ordinal < b.batchSize) &&
      (b.grant !== null || b.pages.length === 0),
  );
export const ShadowSubmission = z.union([
  paired,
  z
    .object({
      version: z.literal(1),
      kind: z.enum(["unpaired", "oversized-batch"]),
      sentAt: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type ShadowSubmission = z.infer<typeof ShadowSubmission>;
export const SHADOW_BYTES = 8192;

function reviewedShape(
  fields: ReturnType<typeof decodeWire>,
  observed: ObservedGrant,
) {
  if (!fields) return null;
  const hidden = HiddenSources.algoliaFilter(
    HiddenSources.of(observed.hiddenSources),
  );
  if (hidden) {
    const own = fields.filters;
    if (own === hidden) delete fields.filters;
    else if (typeof own === "string" && own.endsWith(" AND " + hidden))
      fields.filters = own.slice(0, -(" AND " + hidden).length);
    else return null;
  }
  const spec = wireShape.safeParse(fields);
  return spec.success ? spec.data : null;
}

export function projectPhysicalBatch(
  sentAt: number,
  observed: z.infer<typeof paired>["grant"],
  body: string,
  content: string,
): ShadowSubmission {
  return projectAnsweredBatch(sentAt, observed, body, content);
}

export function projectAnsweredBatch<G extends ObservedGrant | null>(
  sentAt: number,
  observed: G,
  body: string,
  content: string,
) {
  // Avoid parsing unexpectedly large provider bodies in a buyer's tab.
  if (body.length > 65_536 || content.length > 2 * 1024 * 1024)
    return { version: 1, kind: "oversized-batch", sentAt } as const;
  let request: unknown, response: unknown;
  try {
    request = JSON.parse(body);
    response = JSON.parse(content);
  } catch {
    return { version: 1, kind: "unpaired", sentAt } as const;
  }
  const req = requestBatch.safeParse(request),
    res = responseBatch.safeParse(response);
  if (
    !req.success ||
    !res.success ||
    req.data.requests.length !== res.data.results.length
  )
    return { version: 1, kind: "unpaired", sentAt } as const;
  const batch: Omit<z.infer<typeof paired>, "grant"> & { grant: G } = {
    version: 1,
    kind: "paired",
    sentAt,
    grant: observed,
    batchSize: req.data.requests.length,
    auxiliary: 0,
    outsidePanel: 0,
    invalidPages: 0,
    unknownGrant: 0,
    oversized: 0,
    pages: [],
  };
  for (const [ordinal, raw] of req.data.requests.entries()) {
    const fields = decodeWire(raw);
    if (fields?.type === "facet" || fields?.hitsPerPage === 0) {
      batch.auxiliary++;
      continue;
    }
    if (!observed) {
      batch.unknownGrant++;
      continue;
    }
    const shape = reviewedShape(fields, observed);
    if (!shape) {
      batch.outsidePanel++;
      continue;
    }
    const hit = physicalPage.safeParse(res.data.results[ordinal]);
    const countPrecision = hit.success ? precision(hit.data) : null;
    if (!hit.success || countPrecision === null) {
      batch.invalidPages++;
      continue;
    }
    const value = page.safeParse({
      ordinal,
      request: shape,
      effectiveHitsPerPage: hit.data.hitsPerPage,
      effectivePage: hit.data.page,
      total: hit.data.nbHits,
      countPrecision,
      orderedVins: hit.data.hits.map((h) => h.objectID),
    });
    if (!value.success) {
      batch.invalidPages++;
      continue;
    }
    batch.pages.push(value.data);
  }
  if (new TextEncoder().encode(JSON.stringify(batch)).length > SHADOW_BYTES) {
    batch.oversized = batch.pages.length;
    batch.pages = [];
  }
  return batch;
}
