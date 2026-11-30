import { z } from "zod/v4";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";

const source = z.enum(INGESTION_SOURCES);
const sources = z
  .array(source)
  .max(INGESTION_SOURCES.length)
  .refine((items) => new Set(items).size === items.length);
const count = z.number().int().nonnegative();
const optionalCount = count.nullable();
const generation = z.strictObject({
  id: z.uuid(),
  snapshotChangeId: optionalCount,
  moveTaskId: optionalCount,
  liveAt: optionalCount,
  status: z.enum(["requested", "loading", "moving", "live"]),
});
const samples = z
  .array(
    z.strictObject({
      source,
      examined: count.max(65),
      publishedAt: optionalCount,
      ownerHidden: z.union([z.literal(0), z.literal(1)]),
    }),
  )
  .length(INGESTION_SOURCES.length)
  .refine(
    (rows) => new Set(rows.map((row) => row.source)).size === rows.length,
  );

export const SourceCheckpoint = z.strictObject({
  capturedAt: count,
  sourceSamples: samples,
  latestPublication: z
    .strictObject({
      sequence: count,
      inventoryAt: optionalCount,
      searchAt: optionalCount,
    })
    .nullable(),
  latestSearchReleaseAt: optionalCount,
  indexVersion: optionalCount,
  liveGeneration: generation.nullable(),
  inFlightGeneration: generation.nullable(),
  projector: z
    .strictObject({
      through: count,
      updatedAt: count,
      lastSuccessAt: optionalCount,
      blockedUntil: optionalCount,
    })
    .nullable(),
  retainedOutboxTip: optionalCount,
  visibility: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("observed"), hiddenSources: sources }),
    z.strictObject({
      status: z.literal("source-lookback-truncated"),
      incompleteSources: sources,
    }),
  ]),
  projection: z.enum([
    "missing-checkpoint",
    "no-retained-changes",
    "retained-changes-ahead",
    "cursor-covers-retained-tip",
  ]),
  historicalRequestGeneration: z.literal("unknown"),
});
