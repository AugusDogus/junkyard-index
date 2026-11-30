import { z } from "zod/v4";
import { grant, wireShape } from "~/lib/search-shadow-page";

const natural = z.number().int().nonnegative();
const count = natural.max(64);
const vins = z
  .array(z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/))
  .max(1000)
  .refine((ids) => new Set(ids).size === ids.length);
const pages = z
  .array(
    z.strictObject({
      ordinal: count,
      request: wireShape,
      effectivePage: natural.max(10000),
      effectiveHitsPerPage: natural.max(1000),
      total: natural.max(100000000),
      countPrecision: z.enum(["exact", "estimated", "unknown"]),
      orderedVins: vins,
    }),
  )
  .max(64);
const base = { version: z.literal(1), sentAt: natural };
const paired = z
  .strictObject({
    ...base,
    kind: z.literal("paired"),
    grant: grant.extend({
      credential: z.literal("unrestricted-server"),
      visibleLimit: z.literal("unknown"),
    }),
    batchSize: count,
    auxiliary: count,
    outsidePanel: count,
    invalidPages: count,
    unknownGrant: z.literal(0),
    oversized: count,
    pages,
  })
  .refine(
    (b) =>
      b.batchSize ===
        b.pages.length +
          b.auxiliary +
          b.outsidePanel +
          b.invalidPages +
          b.oversized &&
      new Set(b.pages.map((p) => p.ordinal)).size === b.pages.length &&
      b.pages.every(
        (p) =>
          p.ordinal < b.batchSize &&
          p.orderedVins.length <= p.effectiveHitsPerPage,
      ),
  );
export const SsrReceipt = z
  .strictObject({
    version: z.literal(1),
    path: z.literal("signed-in-ssr"),
    sentAt: natural,
    receivedAt: natural,
    batch: z.union([
      paired,
      z.strictObject({
        ...base,
        kind: z.enum(["unpaired", "oversized-batch"]),
      }),
    ]),
  })
  .refine((r) => r.sentAt === r.batch.sentAt && r.sentAt <= r.receivedAt);
