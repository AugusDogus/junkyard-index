import { gunzipSync } from "node:zlib";
import type { IngestionSource } from "~/lib/ingestion-source";
import type { Yard } from "~/lib/yard";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import {
  DURABLE_SOURCE_DEFINITIONS,
  durableSourceCursorEquals,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
  type DurableCursorFor,
  type DurableIngestionSource,
  type DurableSourceCursor,
} from "./durable-source";
import type { CanonicalVehicle } from "./types";
import { YardCheckPolicy } from "./yard-check-policy";

export interface CloudflareHandoffConfig {
  readonly url: string;
  readonly key: string;
}

interface RawHandoffSnapshot {
  version: 1;
  source: IngestionSource;
  day: string;
  runId: string;
  publishedAt: number;
  terminalCursor: unknown;
  pagesProcessed: number;
  vehiclesProcessed: number;
  uniqueVehicles: number;
  duplicateVehicles: number;
  rejectedVehicles: number;
  errors: string[];
  vehicles: CanonicalVehicle[];
  yards: Yard[];
  observedVins: string[];
}

function isRawHandoffSnapshot(value: unknown): value is RawHandoffSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.source === "string" &&
    typeof candidate.day === "string" &&
    typeof candidate.runId === "string" &&
    typeof candidate.publishedAt === "number" &&
    typeof candidate.pagesProcessed === "number" &&
    typeof candidate.vehiclesProcessed === "number" &&
    typeof candidate.uniqueVehicles === "number" &&
    typeof candidate.duplicateVehicles === "number" &&
    typeof candidate.rejectedVehicles === "number" &&
    Array.isArray(candidate.errors) &&
    Array.isArray(candidate.vehicles) &&
    Array.isArray(candidate.yards) &&
    Array.isArray(candidate.observedVins)
  );
}

/**
 * Checks whether Cloudflare's DailyIngestion Worker has already crawled,
 * validated, and published this source for the current UTC day. When present,
 * Vercel ingests the verified normalized census from R2 without making a second
 * round of supplier HTTP requests. Returns null on 404 or any error so Vercel
 * safely falls back to its direct crawler.
 */
export async function tryReadCloudflareHandoff<
  Source extends DurableIngestionSource,
>(params: {
  readonly cursor: DurableCursorFor<Source>;
  readonly day: string;
  readonly config: CloudflareHandoffConfig | null;
  readonly fetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
}): Promise<FetchedDurableSourceChunk<Source> | null> {
  if (!params.config) return null;

  const source = params.cursor.source;
  const definition = DURABLE_SOURCE_DEFINITIONS[source];
  if (
    !durableSourceCursorEquals(
      params.cursor as DurableSourceCursor,
      definition.initialCursor as DurableSourceCursor,
    )
  ) {
    return null;
  }

  const endpoint = new URL(
    `/handoff/${encodeURIComponent(params.day)}/${encodeURIComponent(source)}`,
    params.config.url,
  );
  const doFetch = params.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await doFetch(endpoint, {
      method: "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${params.config.key}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.warn("[CloudflareHandoff] Request failed; falling back to direct crawl", {
      source,
      day: params.day,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  if (response.status === 404) return null;
  if (!response.ok) {
    console.warn("[CloudflareHandoff] Unexpected status; falling back to direct crawl", {
      source,
      day: params.day,
      status: response.status,
    });
    return null;
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return null;
  }

  if (
    !isRawHandoffSnapshot(parsed) ||
    parsed.source !== source ||
    parsed.day !== params.day
  ) {
    return null;
  }

  let terminalCursor: DurableCursorFor<Source>;
  try {
    const serialized =
      typeof parsed.terminalCursor === "string"
        ? parsed.terminalCursor.startsWith("gzip:")
          ? gunzipSync(
              Buffer.from(parsed.terminalCursor.slice("gzip:".length), "base64"),
              { maxOutputLength: 64 * 1024 * 1024 },
            ).toString("utf8")
          : parsed.terminalCursor
        : serializeDurableSourceCursor(
            parsed.terminalCursor as DurableSourceCursor,
          );
    terminalCursor = parseDurableSourceCursor(
      source,
      serialized,
    ) as DurableCursorFor<Source>;
  } catch {
    return null;
  }

  if (
    definition.terminal.kind === "cursor" &&
    !(definition.terminal.isTerminal as (c: DurableSourceCursor) => boolean)(
      terminalCursor as DurableSourceCursor,
    )
  ) {
    return null;
  }

  return {
    cursor: terminalCursor,
    status: "complete",
    pagesProcessed: parsed.pagesProcessed,
    vehiclesProcessed: parsed.vehiclesProcessed,
    uniqueVehicles: parsed.uniqueVehicles,
    duplicateVehicles: parsed.duplicateVehicles,
    rejectedVehicles: parsed.rejectedVehicles,
    errors: parsed.errors,
    vehicles: parsed.vehicles,
    yards: parsed.yards,
    observedVins: parsed.observedVins,
    yardChecks: YardCheckPolicy.chunkReports(source, parsed.vehicles),
  };
}
