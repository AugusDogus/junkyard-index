import { WrenchApartChunkReceipt } from "./wrenchapart-observed";
import { PullNSaveChunk } from "./pullnsave-receipt";
import { ChesterfieldChunkReceipt } from "./chesterfield-chunk-receipt";
import { UrgiisReceiptRef, urgiisReceiptPath } from "./urgiis-receipt";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import {
  REPORTED_YARD_CHECK_OUTCOMES,
  type YardCheckReport,
} from "~/lib/yard-check";
import type { DurableIngestionSource } from "./durable-source";
import type { CanonicalVehicle } from "./types";

/**
 * One checkpointed chunk of a source run: the vehicles it fetched and the VINs
 * it observed without a usable snapshot. Chunks are staged outside the
 * database so a run's writes scale with inventory changes, not inventory size.
 */
export interface IngestionSnapshotChunk {
  urgiisReceipt?: UrgiisReceiptRef;
  urgiisManifest?: UrgiisReceiptRef[];
  vehicles: CanonicalVehicle[];
  observedVins: string[];
  /** Per-yard results; chunks staged before they existed have none. */
  yardChecks?: YardCheckReport[];
  chesterfieldReceipt?: ChesterfieldChunkReceipt;
  wrenchApartReceipt?: WrenchApartChunkReceipt;
  pullNSaveReceipt?: PullNSaveChunk;
  checkpointState?: unknown;
  /** The source crawl started over here: earlier chunks of this source run
   * no longer describe its inventory. */
  restart?: true;
}

export interface IngestionSnapshotStore {
  /** Stores a chunk under a new, unique pathname and returns that pathname. */
  put(params: {
    runId: string;
    source: DurableIngestionSource;
    chunk: IngestionSnapshotChunk;
  }): Promise<string>;
  /**
   * Stores one checkpoint's provider state alone, as a chunk with no vehicles,
   * under a new, unique pathname that {@link IngestionSnapshotStore.isCheckpointStatePath}
   * recognizes. Inventory loads skip these, so a large state is never
   * fetched once per chunk.
   */
  putCheckpointState(params: {
    runId: string;
    source: DurableIngestionSource;
    state: unknown;
    urgiisManifest?: UrgiisReceiptRef[];
  }): Promise<string>;
  load(pathname: string): Promise<IngestionSnapshotChunk>;
  delete(pathnames: readonly string[]): Promise<void>;
}

const nullableText = z.string().nullable();
const CanonicalVehicleSchema = z.object({
  vin: z.string().min(1),
  source: z.enum(INGESTION_SOURCES),
  year: z.number(),
  make: z.string(),
  model: z.string(),
  color: nullableText,
  stockNumber: nullableText,
  imageUrl: nullableText,
  availableDate: nullableText,
  locationCode: z.string(),
  locationName: z.string(),
  locationCity: z.string(),
  state: z.string(),
  stateAbbr: z.string(),
  lat: z.number(),
  lng: z.number(),
  section: nullableText,
  row: nullableText,
  space: nullableText,
  detailsUrl: nullableText,
  partsUrl: nullableText,
  pricesUrl: nullableText,
  engine: nullableText,
  trim: nullableText,
  transmission: nullableText,
}) satisfies z.ZodType<CanonicalVehicle>;
const SnapshotChunkSchema = z.object({
  urgiisReceipt: UrgiisReceiptRef.optional(),
  urgiisManifest: z.array(UrgiisReceiptRef).optional(),
  vehicles: z.array(CanonicalVehicleSchema),
  observedVins: z.array(z.string().min(1)),
  yardChecks: z
    .array(
      z.object({
        locationCode: z.string().min(1),
        outcome: z.enum(REPORTED_YARD_CHECK_OUTCOMES),
      }),
    )
    .optional(),
  chesterfieldReceipt: ChesterfieldChunkReceipt.optional(),
  wrenchApartReceipt: WrenchApartChunkReceipt.optional(),
  pullNSaveReceipt: PullNSaveChunk.optional(),
  checkpointState: z.unknown().optional(),
  restart: z.literal(true).optional(),
});

const BLOB_PREFIX = "ingestion-runs";
const CHECKPOINT_STATE_FOLDER = "checkpoint-state";
const CHECKPOINT_STATE_PATH = new RegExp(
  `^${BLOB_PREFIX}/[^/]+/[^/]+/${CHECKPOINT_STATE_FOLDER}/[^/]+$`,
);
function encode(chunk: IngestionSnapshotChunk): Buffer {
  return gzipSync(JSON.stringify(chunk));
}

function checkpointStateChunk(state: unknown): IngestionSnapshotChunk {
  return { vehicles: [], observedVins: [], checkpointState: state };
}

function decode(pathname: string, body: Uint8Array): IngestionSnapshotChunk {
  const parsed = SnapshotChunkSchema.safeParse(
    JSON.parse(gunzipSync(body).toString("utf8")),
  );
  if (!parsed.success) {
    throw new Error(
      `Ingestion snapshot chunk ${pathname} is not a valid chunk: ${parsed.error.message}. The run cannot be reconciled from it; restart the run.`,
    );
  }
  return parsed.data;
}

export const IngestionSnapshotStore = {
  /** Whether a pathname holds checkpoint state alone rather than inventory. */
  isCheckpointStatePath(pathname: string): boolean {
    return CHECKPOINT_STATE_PATH.test(pathname);
  },

  memory(): IngestionSnapshotStore & { pathnames(): string[] } {
    const blobs = new Map<string, Uint8Array>();
    return {
      async put({ runId, source, chunk }) {
        const pathname = `${BLOB_PREFIX}/${runId}/${source}/${urgiisReceiptPath(chunk.urgiisReceipt)}${crypto.randomUUID()}.json.gz`;
        blobs.set(pathname, encode(chunk));
        return pathname;
      },
      async putCheckpointState({ runId, source, state, urgiisManifest }) {
        const pathname = `${BLOB_PREFIX}/${runId}/${source}/${CHECKPOINT_STATE_FOLDER}/${crypto.randomUUID()}.json.gz`;
        blobs.set(
          pathname,
          encode({
            ...checkpointStateChunk(state),
            ...(urgiisManifest && { urgiisManifest }),
          }),
        );
        return pathname;
      },
      async load(pathname) {
        const body = blobs.get(pathname);
        if (!body) {
          throw new Error(
            `Ingestion snapshot chunk ${pathname} is missing from memory.`,
          );
        }
        return decode(pathname, body);
      },
      async delete(pathnames) {
        for (const pathname of pathnames) blobs.delete(pathname);
      },
      pathnames: () => [...blobs.keys()],
    };
  },
} as const;
