import { createHash, timingSafeEqual } from "node:crypto";
import { INGESTION_SOURCES, type IngestionSource } from "../../src/lib/ingestion-source";
import {
  DURABLE_SOURCE_DEFINITIONS,
  type DurableSourceCursor,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "../../src/server/ingestion/durable-source";
import type { fetchDurableSourceChunk } from "../../src/server/ingestion/durable-source-fetch";
import type { FetchedDurableSourceChunk } from "../../src/server/ingestion/durable-ingestion-types";
import { IngestionSnapshotStore } from "../../src/server/ingestion/ingestion-snapshot-store";
import { ProviderChunkClock } from "../../src/server/ingestion/provider-chunk-clock";

const DEFAULT_DEFERRAL_DELAY_MS = 5 * 60_000;
const MIN_DEFERRAL_DELAY_MS = 60_000;

async function loadDefaultFetcher(): Promise<typeof fetchDurableSourceChunk> {
  const mod = await import("../../src/server/ingestion/durable-source-fetch");
  return mod.fetchDurableSourceChunk;
}

const SOURCE_SET = new Set<string>(INGESTION_SOURCES);

function sha256Bytes(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function isAuthorized(
  authorization: string | null,
  expectedSecret: string | undefined,
): boolean {
  if (!expectedSecret || !authorization?.startsWith("Bearer ")) return false;
  const presented = authorization.slice("Bearer ".length).trim();
  if (!presented) return false;
  return timingSafeEqual(sha256Bytes(presented), sha256Bytes(expectedSecret));
}

export function isTerminalChunk<Source extends IngestionSource>(
  source: Source,
  chunk: Pick<FetchedDurableSourceChunk<Source>, "status" | "cursor">,
): boolean {
  if (chunk.status !== "complete") return false;
  const terminal = DURABLE_SOURCE_DEFINITIONS[source].terminal;
  if (terminal.kind === "connector-status") return true;
  return (terminal.isTerminal as (cursor: DurableSourceCursor) => boolean)(chunk.cursor);
}

export interface ChunkRequestPayload {
  source: IngestionSource;
  day: string;
  runId: string;
  cursor?: unknown;
  checkpointState?: unknown;
}

export async function handleChunkRequest(
  payload: ChunkRequestPayload,
  fetcher?: typeof fetchDurableSourceChunk,
  snapshotStore?: IngestionSnapshotStore,
) {
  const { source } = payload;
  const definition = DURABLE_SOURCE_DEFINITIONS[source];
  const cursor =
    payload.cursor === undefined
      ? definition.initialCursor
      : typeof payload.cursor === "string"
        ? parseDurableSourceCursor(source, payload.cursor)
        : parseDurableSourceCursor(
            source,
            serializeDurableSourceCursor(payload.cursor as DurableSourceCursor),
          );

  const runFetch = fetcher ?? (await loadDefaultFetcher());
  let chunk: FetchedDurableSourceChunk<typeof source>;
  try {
    chunk = await runFetch(cursor as never);
  } catch (cause) {
    const deferral = ProviderChunkClock.deferralOf(cause);
    if (!deferral) throw cause;
    const cooldown = ProviderChunkClock.cooldownOf(deferral);
    const retryAfterMs = Math.max(
      MIN_DEFERRAL_DELAY_MS,
      cooldown?.delayMs ?? DEFAULT_DEFERRAL_DELAY_MS,
      cooldown?.retryAfterMs ?? 0,
    );
    return {
      source,
      status: "paused" as const,
      terminal: false,
      cursor,
      pagesProcessed: 0,
      raw: 0,
      processed: 0,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: [],
      yards: [],
      observedVins: [],
      errors: [],
      ...(payload.checkpointState !== undefined
        ? { checkpointState: payload.checkpointState }
        : {}),
      retryAfterMs,
    };
  }

  let nextCursor = chunk.cursor;
  let checkpointStatePersisted = false;
  if (chunk.checkpointState !== undefined) {
    const store =
      snapshotStore ??
      (process.env.BLOB_READ_WRITE_TOKEN
        ? IngestionSnapshotStore.vercelBlob(process.env.BLOB_READ_WRITE_TOKEN)
        : undefined);
    if (store) {
      const statePathname = await store.putCheckpointState({
        runId: payload.runId,
        source,
        state: chunk.checkpointState,
      });
      nextCursor = parseDurableSourceCursor(
        source,
        JSON.stringify({
          ...(chunk.cursor as Record<string, unknown>),
          statePath: statePathname,
        }),
      ) as typeof chunk.cursor;
      checkpointStatePersisted = true;
    }
  }

  const terminal = isTerminalChunk(source, {
    status: chunk.status,
    cursor: nextCursor,
  } as never);

  const locationByVin = new Map(chunk.vehicles.map((v) => [v.vin, v.locationCode]));
  const fallbackLocation = chunk.yards[0]?.code ?? "";
  const observedVins = (chunk.observedVins ?? [])
    .map((vin) => ({
      vin,
      locationCode: locationByVin.get(vin) ?? fallbackLocation,
    }))
    .filter((entry) => entry.vin.length > 0 && entry.locationCode.length > 0);

  const cursorRetryAt =
    typeof nextCursor === "object" &&
    nextCursor !== null &&
    "retryAt" in nextCursor &&
    typeof (nextCursor as { retryAt?: unknown }).retryAt === "number"
      ? (nextCursor as { retryAt: number }).retryAt
      : undefined;
  const cursorRetryAfterMs =
    cursorRetryAt !== undefined ? Math.max(0, cursorRetryAt - Date.now()) : 0;
  const pausedWaitMs = chunk.pausedWait
    ? Math.max(chunk.pausedWait.cooldown.delayMs, chunk.pausedWait.cooldown.retryAfterMs)
    : 0;
  const retryAfterMs = Math.max(pausedWaitMs, cursorRetryAfterMs);

  return {
    source,
    status: chunk.status,
    terminal,
    cursor: nextCursor,
    pagesProcessed: chunk.pagesProcessed,
    raw: Math.max(chunk.vehiclesProcessed, chunk.uniqueVehicles + chunk.rejectedVehicles),
    processed: chunk.vehiclesProcessed,
    rejected: chunk.rejectedVehicles,
    duplicateVehicles: chunk.duplicateVehicles,
    vehicles: chunk.vehicles,
    yards: chunk.yards,
    observedVins,
    errors: chunk.errors,
    ...(chunk.checkpointState !== undefined && !checkpointStatePersisted
      ? { checkpointState: chunk.checkpointState }
      : {}),
    ...(chunk.restart ? { restart: true } : {}),
    ...(chunk.failureKind ? { failureKind: chunk.failureKind } : {}),
    ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
  };
}

export function createIngestionContainerHandler(options?: {
  secret?: string;
  fetcher?: typeof fetchDurableSourceChunk;
  snapshotStore?: IngestionSnapshotStore;
}) {
  const secret = options?.secret ?? process.env.INGESTION_CONTAINER_SECRET;
  const fetcher = options?.fetcher;
  const snapshotStore = options?.snapshotStore;

  return async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return Response.json({ ready: true, sources: INGESTION_SOURCES.length });
    }

    if (request.method === "POST" && url.pathname === "/crawl/chunk") {
      if (!isAuthorized(request.headers.get("authorization"), secret)) {
        return new Response(null, { status: 401 });
      }

      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body." }, { status: 400 });
      }

      if (typeof raw !== "object" || raw === null) {
        return Response.json({ error: "Body must be a JSON object." }, { status: 400 });
      }

      const candidate = raw as Record<string, unknown>;
      if (typeof candidate.source !== "string" || !SOURCE_SET.has(candidate.source)) {
        return Response.json({ error: "Unknown ingestion source." }, { status: 400 });
      }
      if (typeof candidate.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(candidate.day)) {
        return Response.json({ error: "Invalid day format (expected YYYY-MM-DD)." }, { status: 400 });
      }
      if (typeof candidate.runId !== "string" || candidate.runId.length === 0) {
        return Response.json({ error: "Missing runId." }, { status: 400 });
      }

      try {
        const result = await handleChunkRequest(
          {
            source: candidate.source as IngestionSource,
            day: candidate.day,
            runId: candidate.runId,
            cursor: candidate.cursor,
            checkpointState: candidate.checkpointState,
          },
          fetcher,
          snapshotStore,
        );
        return Response.json(result);
      } catch (cause) {
        return Response.json(
          {
            error: cause instanceof Error ? cause.message : String(cause),
          },
          { status: 500 },
        );
      }
    }

    return new Response(null, { status: 404 });
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? "8080");
  Bun.serve({
    hostname: "0.0.0.0",
    port,
    idleTimeout: 255,
    fetch: createIngestionContainerHandler(),
  });
  console.log(`Ingestion container listening on :${port} (${INGESTION_SOURCES.length} sources)`);
}
