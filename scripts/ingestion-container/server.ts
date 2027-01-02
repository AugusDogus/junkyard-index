import { CONTAINER_CHUNK_TIMEOUT_MS } from "@junkyard-index/inventory/chunk-limits";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Cause, Runtime } from "effect";
import {
  INGESTION_SOURCES,
  type IngestionSource,
} from "../../src/lib/ingestion-source";
import {
  DURABLE_SOURCE_DEFINITIONS,
  type DurableSourceCursor,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "../../src/server/ingestion/durable-source";
import type {
  DurableSourceFetchRuntimeOptions,
  fetchDurableSourceChunk,
} from "../../src/server/ingestion/durable-source-fetch";
import type { FetchedDurableSourceChunk } from "../../src/server/ingestion/durable-ingestion-types";
import { AutorecyclerOrgGeoStoreContext } from "../../src/server/ingestion/autorecycler-geo";
import type { IngestionSnapshotStore } from "../../src/server/ingestion/ingestion-snapshot-store";
import {
  KernelUsageStoreContext,
  METERED_KERNEL_SOURCES,
  type KernelUsageEntry,
} from "../../src/server/ingestion/kernel-usage-store";
import {
  ProviderChunkClock,
  type ProviderDeferralKind,
} from "../../src/server/ingestion/provider-chunk-clock";
import { ShopifyYardProviderError } from "../../src/server/ingestion/shopify-yard-client";
import {
  KernelUsageEntrySchema,
  parseDurableSourceCrawlContext,
  type DurableSourceCrawlContext,
} from "../../src/server/ingestion/source-crawl-context";
import { URGIIS_MAX_CURSOR_BYTES } from "../../src/server/ingestion/urgiis-cursor";
import { URGIIS_TENANTS } from "../../src/server/ingestion/urgiis-configuration";
import { UrgiisRunCursor } from "../../src/server/ingestion/urgiis-run-cursor";
import {
  createAutonomousRunner,
  MeteredChunkFailure,
  parseAutonomousRunStartPayload,
} from "./autonomous-runner";
import { executeEngineFetch, parseEngineFetchRequest } from "./engine-fetch";
import { UrgiisTenant } from "../../src/server/ingestion/urgiis-tenant";
import { createWeberbrothersMemoryDetailCache } from "../../src/server/ingestion/weberbrothers-detail-cache";
import {
  installPageRecorderFetchShim,
  withRequestChunkRecorder,
  type ChunkRecordingSink,
} from "../../src/server/ingestion/page-recorder";

const DEFAULT_DEFERRAL_DELAY_MS = 5 * 60_000;
const MIN_DEFERRAL_DELAY_MS = 60_000;
const CHUNK_ALLOWANCE_RESUME_DELAY_MS = 15_000;
const MAX_SHOPIFY_DEFERRAL_DELAY_MS = 60 * 60_000;

function shopifyRetryAfterMs(error: unknown, now = Date.now()): number | null {
  const candidates: unknown[] = [error];
  if (Runtime.isFiberFailure(error)) {
    candidates.push(...Cause.failures(error[Runtime.FiberFailureCauseId]));
  }
  for (const candidate of candidates) {
    if (
      candidate instanceof ShopifyYardProviderError &&
      candidate.retryAt !== null &&
      Number.isFinite(candidate.retryAt)
    ) {
      return Math.min(
        MAX_SHOPIFY_DEFERRAL_DELAY_MS,
        Math.max(MIN_DEFERRAL_DELAY_MS, Math.ceil(candidate.retryAt - now)),
      );
    }
  }
  return null;
}
export const DEFAULT_MAX_VEHICLES_PER_RESPONSE = 4_000;
export const DEFAULT_IDLE_SHUTDOWN_MS = 60_000;
const IDLE_CHECK_INTERVAL_MS = 5_000;
const MAX_PENDING_BATCHES = 8;
const PENDING_BATCH_TTL_MS = 15 * 60_000;

export function parseIdleShutdownMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_SHUTDOWN_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

export interface IdleShutdownTracker {
  readonly onRequestStart: () => void;
  readonly onRequestEnd: () => void;
  readonly checkIdle: () => boolean;
  readonly start: () => () => void;
}

export function createIdleShutdownTracker(options: {
  readonly idleMs: number;
  readonly onIdle: () => void;
  readonly now?: () => number;
  readonly checkIntervalMs?: number;
}): IdleShutdownTracker {
  const now = options.now ?? Date.now;
  const checkIntervalMs = Math.max(
    10,
    Math.min(
      options.checkIntervalMs ?? IDLE_CHECK_INTERVAL_MS,
      Math.max(10, options.idleMs),
    ),
  );
  let activeRequests = 0;
  let lastActivityAt = now();
  let triggered = false;

  const checkIdle = (): boolean => {
    if (triggered || options.idleMs <= 0 || activeRequests > 0) return false;
    if (now() - lastActivityAt < options.idleMs) return false;
    triggered = true;
    options.onIdle();
    return true;
  };

  return {
    onRequestStart() {
      activeRequests += 1;
      lastActivityAt = now();
    },
    onRequestEnd() {
      activeRequests = Math.max(0, activeRequests - 1);
      lastActivityAt = now();
    },
    checkIdle,
    start() {
      if (options.idleMs <= 0) return () => {};
      const timer = setInterval(checkIdle, checkIntervalMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
      return () => clearInterval(timer);
    },
  };
}

export interface BatchContinuation {
  readonly id: string;
  readonly offset: number;
}

export interface ContainerEngineChunkResponsePayload {
  readonly source: IngestionSource;
  readonly status: "paused" | "complete" | "failed";
  readonly terminal: boolean;
  readonly cursor: unknown;
  readonly pagesProcessed: number;
  readonly raw: number;
  readonly processed: number;
  readonly rejected: number;
  readonly duplicateVehicles: number;
  readonly vehicles: readonly unknown[];
  readonly yards: readonly unknown[];
  readonly observedVins: readonly unknown[];
  readonly errors: readonly string[];
  readonly restart?: boolean;
  readonly [key: string]: unknown;
}

export type ContainerEngineChunkExecutionResult =
  | { readonly ok: true; readonly response: ContainerEngineChunkResponsePayload }
  | { readonly ok: false; readonly status: 400 | 500 | 503; readonly error: string };

export type ContainerEngineChunkExecutor = (
  payload: unknown,
) => Promise<ContainerEngineChunkExecutionResult>;

const ENGINE_RUNNER_FILENAME = "engine-container-runner.js";
let cachedEngineChunkExecutor: Promise<ContainerEngineChunkExecutor> | null = null;

async function loadDefaultEngineChunkExecutor(): Promise<ContainerEngineChunkExecutor> {
  if (cachedEngineChunkExecutor !== null) return cachedEngineChunkExecutor;

  const overridePath = process.env.ENGINE_CONTAINER_RUNNER_PATH?.trim();
  const modulePath = overridePath
    ? path.resolve(overridePath)
    : path.join(import.meta.dir, ENGINE_RUNNER_FILENAME);

  const pending = import(modulePath).then((mod: unknown) => {
    if (
      typeof mod !== "object" ||
      mod === null ||
      !("executeContainerEngineChunk" in mod) ||
      typeof mod.executeContainerEngineChunk !== "function"
    ) {
      throw new Error(
        `Container engine runner at ${modulePath} does not export executeContainerEngineChunk().`,
      );
    }

    return mod.executeContainerEngineChunk as ContainerEngineChunkExecutor;
  });

  cachedEngineChunkExecutor = pending.catch((err: unknown) => {
    cachedEngineChunkExecutor = null;
    throw err;
  });

  return cachedEngineChunkExecutor;
}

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
  return (terminal.isTerminal as (cursor: DurableSourceCursor) => boolean)(
    chunk.cursor,
  );
}

/** Marks an observed VIN whose chunk names no yard: many connectors report the
 * yard only when it closes. Matches `UNPLACED_LOCATION` in
 * edge/apps/hosted/cloud/src/ingestion/contracts.ts. */
const UNPLACED_LOCATION = "*";

const PACKED_CURSOR = "gzip:";
const PACKED_JSON_PREFIX = "gzip-json-v1:";
const PACKED_SNAPSHOT_GZIP_PREFIX = "snapshot-gzip-v1:";
export const R2_CHECKPOINT_STATE_PREFIX = "checkpoint-state/v1/";
export const R2_TERMINAL_CHECKPOINT_STATE_PREFIX =
  "terminal-checkpoint-state/v1/";
export const PACK_CURSOR_BYTES = 1024 * 1024;
const MAX_CURSOR_BYTES = 64 * 1024 * 1024;
const MAX_CHECKPOINT_STATE_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_CONTEXT_BYTES = 32 * 1024 * 1024;
const MAX_SNAPSHOT_SEED_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_CONTEXT_CACHE = 4;
const MAX_CHECKPOINT_STATE_CACHE = 4;

const parsedSourceContextCache = new Map<string, DurableSourceCrawlContext>();
const parsedUrgiisSeedCache = new Map<
  string,
  { readonly wire: string; readonly state: unknown }
>();
const checkpointStateCache = new Map<
  string,
  { readonly wire?: string; readonly state: unknown }
>();

function sanitizePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128) || "run";
}

export function isR2EphemeralCheckpointStatePath(path: string): boolean {
  return path.startsWith(R2_CHECKPOINT_STATE_PREFIX);
}

export function isR2TerminalCheckpointStatePath(path: string): boolean {
  return path.startsWith(R2_TERMINAL_CHECKPOINT_STATE_PREFIX);
}

export function isR2CheckpointStatePath(path: string): boolean {
  return (
    isR2EphemeralCheckpointStatePath(path) ||
    isR2TerminalCheckpointStatePath(path)
  );
}

export function buildR2CheckpointStatePath(
  runId: string,
  source: IngestionSource,
): string {
  return `${R2_CHECKPOINT_STATE_PREFIX}${source}/${sanitizePathSegment(runId)}/${randomUUID()}.json.gz`;
}

export function buildR2TerminalCheckpointStatePath(
  runId: string,
  source: IngestionSource,
): string {
  return `${R2_TERMINAL_CHECKPOINT_STATE_PREFIX}${source}/${sanitizePathSegment(runId)}/${randomUUID()}.json.gz`;
}

function extractCursorStatePath(cursor: unknown): string | undefined {
  if (
    typeof cursor !== "object" ||
    cursor === null ||
    !("statePath" in cursor)
  ) {
    return undefined;
  }
  const raw = (cursor as { statePath?: unknown }).statePath;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

export function packCheckpointState(state: unknown): string {
  return PACKED_CURSOR + gzipSync(JSON.stringify(state)).toString("base64");
}

export function unpackCheckpointState(wire: unknown): unknown {
  if (typeof wire !== "string" || !wire.startsWith(PACKED_CURSOR)) {
    return wire;
  }
  const json = gunzipSync(
    Buffer.from(wire.slice(PACKED_CURSOR.length), "base64"),
    { maxOutputLength: MAX_CHECKPOINT_STATE_BYTES },
  ).toString("utf8");
  return JSON.parse(json);
}

function rememberCheckpointState(
  path: string,
  state: unknown,
  wire?: string,
): void {
  checkpointStateCache.delete(path);
  checkpointStateCache.set(path, { wire, state });
  while (checkpointStateCache.size > MAX_CHECKPOINT_STATE_CACHE) {
    const oldest = checkpointStateCache.keys().next().value;
    if (oldest === undefined) break;
    checkpointStateCache.delete(oldest);
  }
}

function unpackCheckpointStateForDiagnostics(
  path: string | undefined,
  wire: unknown,
): unknown {
  if (path !== undefined) {
    const cached = checkpointStateCache.get(path);
    if (cached !== undefined) return cached.state;
  }
  if (typeof wire === "string" && wire.startsWith(PACKED_CURSOR)) {
    try {
      const unpacked = unpackCheckpointState(wire);
      if (path !== undefined) rememberCheckpointState(path, unpacked, wire);
      return unpacked;
    } catch {
      return undefined;
    }
  }
  return wire;
}

function unpackSourceContextData(
  raw: unknown,
): DurableSourceCrawlContext | undefined {
  if (raw === undefined || raw === null) return undefined;
  const gzipPrefix =
    typeof raw === "string"
      ? raw.startsWith(PACKED_JSON_PREFIX)
        ? PACKED_JSON_PREFIX
        : raw.startsWith(PACKED_CURSOR)
          ? PACKED_CURSOR
          : null
      : null;
  if (typeof raw === "string" && gzipPrefix !== null) {
    const cached = parsedSourceContextCache.get(raw);
    if (cached !== undefined) {
      parsedSourceContextCache.delete(raw);
      parsedSourceContextCache.set(raw, cached);
      return cached;
    }
    const json = gunzipSync(
      Buffer.from(raw.slice(gzipPrefix.length), "base64"),
      { maxOutputLength: MAX_SOURCE_CONTEXT_BYTES },
    ).toString("utf8");
    const parsed = parseDurableSourceCrawlContext(JSON.parse(json));
    if (parsed !== undefined) {
      parsedSourceContextCache.set(raw, parsed);
      while (parsedSourceContextCache.size > MAX_SOURCE_CONTEXT_CACHE) {
        const oldest = parsedSourceContextCache.keys().next().value;
        if (oldest === undefined) break;
        parsedSourceContextCache.delete(oldest);
      }
    }
    return parsed;
  }
  return parseDurableSourceCrawlContext(raw);
}

function unpackSnapshotGzipSeed(path: string, wire: string): unknown {
  const cached = parsedUrgiisSeedCache.get(path);
  if (cached !== undefined && cached.wire === wire) {
    return cached.state;
  }
  if (!wire.startsWith(PACKED_SNAPSHOT_GZIP_PREFIX)) {
    throw new Error(
      `Invalid URG IIS census seed encoding for ${path}: expected ${PACKED_SNAPSHOT_GZIP_PREFIX}.`,
    );
  }
  const json = gunzipSync(
    Buffer.from(wire.slice(PACKED_SNAPSHOT_GZIP_PREFIX.length), "base64"),
    { maxOutputLength: MAX_SNAPSHOT_SEED_BYTES },
  ).toString("utf8");
  const parsed: unknown = JSON.parse(json);
  const state =
    typeof parsed === "object" && parsed !== null && "checkpointState" in parsed
      ? (parsed as { checkpointState: unknown }).checkpointState
      : parsed;
  parsedUrgiisSeedCache.set(path, { wire, state });
  return state;
}

type ParsedKernelUsageState =
  | { readonly status: "ready"; readonly entries: readonly KernelUsageEntry[] }
  | { readonly status: "unreadable"; readonly reason: string };

function parseSourceContextEnvelope(
  source: IngestionSource,
  raw: unknown,
): {
  readonly data?: DurableSourceCrawlContext;
  readonly kernelUsageState: ParsedKernelUsageState;
} {
  const isMetered = METERED_KERNEL_SOURCES.has(source);
  const missingState: ParsedKernelUsageState = isMetered
    ? {
        status: "unreadable",
        reason: `Kernel usage ledger was omitted from sourceContext for metered source ${source}`,
      }
    : { status: "ready", entries: [] };

  if (raw === undefined || raw === null) {
    return { kernelUsageState: missingState };
  }
  if (typeof raw !== "object") {
    return {
      data: unpackSourceContextData(raw),
      kernelUsageState: missingState,
    };
  }
  const record = raw as Record<string, unknown>;
  if ("kind" in record && typeof record.kind === "string") {
    return {
      data: unpackSourceContextData(record),
      kernelUsageState: missingState,
    };
  }

  let kernelUsageState: ParsedKernelUsageState;
  if (
    typeof record.kernelUsageError === "string" &&
    record.kernelUsageError.trim().length > 0
  ) {
    kernelUsageState = {
      status: "unreadable",
      reason: record.kernelUsageError.trim(),
    };
  } else if (record.kernelUsage === undefined) {
    kernelUsageState = missingState;
  } else if (!Array.isArray(record.kernelUsage)) {
    kernelUsageState = {
      status: "unreadable",
      reason: "Invalid kernelUsage payload in sourceContext (expected array)",
    };
  } else {
    const entries: KernelUsageEntry[] = [];
    let invalidReason: string | null = null;
    for (const [index, item] of record.kernelUsage.entries()) {
      const parsed = KernelUsageEntrySchema.safeParse(item);
      if (!parsed.success) {
        invalidReason = `Invalid Kernel usage entry at index ${index} in sourceContext`;
        break;
      }
      entries.push(parsed.data);
    }
    kernelUsageState =
      invalidReason !== null
        ? { status: "unreadable", reason: invalidReason }
        : { status: "ready", entries };
  }

  return {
    data: unpackSourceContextData(record.data),
    kernelUsageState,
  };
}

/** The Worker sends a packed cursor straight back, usually to the same process.
 * Reading 10+ MiB of evidence again takes longer than fetching the next pages,
 * so an unchanged one is reused. Anything else is unpacked and validated. */
let lastPacked: {
  source: IngestionSource;
  wire: string;
  cursor: DurableSourceCursor;
} | null = null;

function serializeCursorForPacking(
  source: IngestionSource,
  cursor: DurableSourceCursor,
  rawWire: string,
): { readonly wire: string; readonly canonical: boolean } {
  if (cursor.source !== source) {
    return { wire: rawWire, canonical: false };
  }
  try {
    return { wire: serializeDurableSourceCursor(cursor), canonical: true };
  } catch {
    return { wire: rawWire, canonical: false };
  }
}

function canReusePackedCursor(
  source: IngestionSource,
  wireBytes: number,
  canonical: boolean,
): boolean {
  if (source === "urgiis") return wireBytes <= URGIIS_MAX_CURSOR_BYTES;
  return canonical && wireBytes <= MAX_CURSOR_BYTES;
}

/** Multi-megabyte cursors (URG, Calton, Hollander, etc.) sit inside the
 * Worker's 128 MiB isolate and R2 checkpoints. The Worker only stores and
 * forwards the cursor, so any cursor whose raw JSON exceeds 1 MiB travels
 * compressed in its canonical serialized wire form while smaller cursors stay
 * plain readable JSON. */
export function packCursor(
  source: IngestionSource,
  cursor: DurableSourceCursor,
): unknown {
  const rawWire = JSON.stringify(cursor);
  if (Buffer.byteLength(rawWire) <= PACK_CURSOR_BYTES) return cursor;
  const { wire, canonical } = serializeCursorForPacking(
    source,
    cursor,
    rawWire,
  );
  const wireBytes = Buffer.byteLength(wire);
  const packed = PACKED_CURSOR + gzipSync(wire).toString("base64");
  // Validation refuses a cursor over the limit, so reuse must not let one pass.
  lastPacked = canReusePackedCursor(source, wireBytes, canonical)
    ? { source, wire: packed, cursor }
    : null;
  return packed;
}

export function unpackCursor(value: string): string {
  return value.startsWith(PACKED_CURSOR)
    ? gunzipSync(Buffer.from(value.slice(PACKED_CURSOR.length), "base64"), {
        maxOutputLength: MAX_CURSOR_BYTES,
      }).toString("utf8")
    : value;
}

function unpackPreviousCursor(
  source: IngestionSource,
  value: unknown,
): unknown {
  if (typeof value !== "string" || !value.startsWith(PACKED_CURSOR)) {
    return value ?? null;
  }
  try {
    const unpacked = unpackCursor(value);
    try {
      return parseDurableSourceCursor(source, unpacked);
    } catch {
      return JSON.parse(unpacked);
    }
  } catch {
    return value;
  }
}

export interface ChunkYardIssuePayload {
  readonly code: string;
  readonly disposition: "blocked" | "preserved";
  readonly reason: string;
}

export interface ChunkPreservedModelsPayload {
  readonly code: string;
  readonly unreadableModels: readonly string[];
  readonly readModels: readonly { readonly make: string; readonly model: string }[];
}

/** Extracts per-yard unreadable model preservation directives before cursor gzip-packing. */
export function extractChunkPreservedModels(
  source: IngestionSource,
  cursor: unknown,
): ChunkPreservedModelsPayload[] {
  if (source !== "urgiis" || typeof cursor !== "object" || cursor === null) {
    return [];
  }
  const record = cursor as Record<string, unknown>;
  if (!Array.isArray(record.completed)) return [];
  const out: ChunkPreservedModelsPayload[] = [];
  for (const entry of record.completed) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.code !== "string" ||
      !Array.isArray(item.unreadableModels) ||
      item.unreadableModels.length === 0
    ) {
      continue;
    }
    const unreadableModels = item.unreadableModels.filter(
      (slug): slug is string => typeof slug === "string" && slug.length > 0,
    );
    if (unreadableModels.length === 0) continue;
    const readModels = Array.isArray(item.readModels)
      ? item.readModels.flatMap((m) => {
          if (typeof m !== "object" || m === null) return [];
          const rec = m as Record<string, unknown>;
          return typeof rec.make === "string" &&
            rec.make.length > 0 &&
            typeof rec.model === "string" &&
            rec.model.length > 0
            ? [{ make: rec.make, model: rec.model }]
            : [];
        })
      : [];
    const tenant = URGIIS_TENANTS.find((t) => t.code === item.code);
    const yardCodes = tenant
      ? UrgiisTenant.yards(tenant).map((y) => y.code)
      : [item.code];
    for (const code of yardCodes) {
      out.push({ code, unreadableModels, readModels });
    }
  }
  return out;
}

export interface ChunkDeferralDiagnosticPayload {
  readonly status: number | "timeout";
  readonly retryAfter: string | null;
  readonly elapsedMs: number;
  readonly kind: ProviderDeferralKind;
  readonly message?: string;
}

const MAX_YARD_ISSUE_REASON_CHARS = 500;
const MAX_CHUNK_WARNINGS = 50;
const MAX_CHUNK_WARNING_CHARS = 500;

function boundDiagnosticString(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 12)} [truncated]`;
}

const PRESERVED_SNAPSHOT_FALLBACK_REASON =
  "Yard preserved by connector (detailed reason stored in checkpoint snapshot).";

/** Extracts per-yard blocked/preserved reasons before cursor gzip-packing or
 * checkpointState offloading hides them from the Worker. */
export function extractChunkYardIssues(
  cursor: unknown,
  checkpointState: unknown,
): ChunkYardIssuePayload[] {
  const byCode = new Map<string, ChunkYardIssuePayload>();
  const preservedFallbackCodes: string[] = [];

  const collectFromObject = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;

    if (Array.isArray(record.completed)) {
      for (const entry of record.completed) {
        if (typeof entry !== "object" || entry === null) continue;
        const item = entry as Record<string, unknown>;
        if (
          typeof item.code === "string" &&
          item.code.trim().length > 0 &&
          typeof item.blocked === "string" &&
          item.blocked.trim().length > 0
        ) {
          const code = item.code.trim();
          byCode.set(code, {
            code,
            disposition: "blocked",
            reason: boundDiagnosticString(
              item.blocked,
              MAX_YARD_ISSUE_REASON_CHARS,
            ),
          });
        }
      }
    }

    if (Array.isArray(record.preserved)) {
      for (const entry of record.preserved) {
        if (typeof entry === "string") {
          const code = entry.trim();
          if (code.length > 0) preservedFallbackCodes.push(code);
          continue;
        }
        if (typeof entry !== "object" || entry === null) continue;
        const item = entry as Record<string, unknown>;
        if (
          typeof item.code === "string" &&
          item.code.trim().length > 0 &&
          typeof item.reason === "string" &&
          item.reason.trim().length > 0
        ) {
          const code = item.code.trim();
          byCode.set(code, {
            code,
            disposition: "preserved",
            reason: boundDiagnosticString(
              item.reason,
              MAX_YARD_ISSUE_REASON_CHARS,
            ),
          });
        }
      }
    }
  };

  collectFromObject(cursor);
  collectFromObject(checkpointState);

  for (const code of preservedFallbackCodes) {
    if (!byCode.has(code)) {
      byCode.set(code, {
        code,
        disposition: "preserved",
        reason: PRESERVED_SNAPSHOT_FALLBACK_REASON,
      });
    }
  }

  return [...byCode.values()];
}

function boundChunkWarnings(warnings: readonly string[] | undefined): string[] {
  if (!warnings?.length) return [];
  const seen = new Set<string>();
  const bounded: string[] = [];
  for (const warning of warnings) {
    const clean = boundDiagnosticString(warning, MAX_CHUNK_WARNING_CHARS);
    if (clean.length === 0 || seen.has(clean)) continue;
    seen.add(clean);
    bounded.push(clean);
    if (bounded.length >= MAX_CHUNK_WARNINGS) break;
  }
  return bounded;
}

export interface ChunkRequestPayload {
  source: IngestionSource;
  urgiisTenantCode?: string;
  checkpointStateScope?: { readonly day: string; readonly runnerKey: string };
  day: string;
  runId: string;
  smoke?: boolean;
  cursor?: unknown;
  checkpointState?: unknown;
  checkpointStatePath?: string;
  previousCursor?: unknown;
  sourceContext?: unknown;
}

export async function handleChunkRequest(
  payload: ChunkRequestPayload,
  fetcher?: typeof fetchDurableSourceChunk,
  snapshotStore?: IngestionSnapshotStore,
  requestedAt = Date.now(),
) {
  const { source } = payload;
  const definition = DURABLE_SOURCE_DEFINITIONS[source];
  const singleUrg =
    source === "urgiis" && payload.urgiisTenantCode !== undefined
      ? URGIIS_TENANTS.filter((t) => t.code === payload.urgiisTenantCode)
      : [];
  if (
    source === "urgiis" &&
    payload.urgiisTenantCode !== undefined &&
    singleUrg.length === 0
  ) {
    throw new Error(
      `Unknown URG IIS tenant code: "${payload.urgiisTenantCode}".`,
    );
  }
  const cursor =
    payload.cursor === undefined
      ? singleUrg.length > 0
        ? UrgiisRunCursor.initial(singleUrg)
        : definition.initialCursor
      : singleUrg.length > 0
        ? ((typeof payload.cursor === "string"
            ? UrgiisRunCursor.fromWire(unpackCursor(payload.cursor), singleUrg)
            : UrgiisRunCursor.parse(payload.cursor, singleUrg)) as DurableSourceCursor)
        : typeof payload.cursor === "string"
          ? lastPacked !== null &&
            lastPacked.source === source &&
            payload.cursor === lastPacked.wire
            ? lastPacked.cursor
            : parseDurableSourceCursor(source, unpackCursor(payload.cursor))
          : parseDurableSourceCursor(
              source,
              serializeDurableSourceCursor(payload.cursor as DurableSourceCursor),
            );

  const envelope = parseSourceContextEnvelope(source, payload.sourceContext);
  const sourceContext = envelope.data;
  const kernelUsageStore =
    envelope.kernelUsageState.status === "ready"
      ? KernelUsageStoreContext.inMemory(envelope.kernelUsageState.entries)
      : KernelUsageStoreContext.unreadable(envelope.kernelUsageState.reason);
  const autorecyclerOrgGeoStore =
    source === "autorecycler"
      ? AutorecyclerOrgGeoStoreContext.inMemory(
          sourceContext?.kind === "autorecycler" ? sourceContext.orgs : [],
        )
      : undefined;
  const weberbrothersDetailCache =
    source === "weberbrothers"
      ? createWeberbrothersMemoryDetailCache(
          sourceContext?.kind === "weberbrothers" ? sourceContext.entries : {},
        )
      : undefined;
  const urgiisCensusSeeds =
    source === "urgiis" && sourceContext?.kind === "urgiis"
      ? sourceContext.censusSeeds
      : undefined;
  const loadUrgiisCensusSeed = urgiisCensusSeeds
    ? async (path: string): Promise<unknown> => {
        const wire = urgiisCensusSeeds[path];
        if (wire === undefined) {
          throw new Error(
            `URG IIS census seed ${path} is missing from R2 HandoffSnapshots sourceContext. Prior published inventory is preserved.`,
          );
        }
        return unpackSnapshotGzipSeed(path, wire);
      }
    : undefined;

  const loadCheckpointState = async (path: string): Promise<unknown> => {
    if (
      payload.checkpointStatePath === path &&
      payload.checkpointState !== undefined
    ) {
      const cached = checkpointStateCache.get(path);
      if (
        cached !== undefined &&
        typeof payload.checkpointState === "string" &&
        cached.wire === payload.checkpointState
      ) {
        return cached.state;
      }
      const unpacked = unpackCheckpointState(payload.checkpointState);
      rememberCheckpointState(
        path,
        unpacked,
        typeof payload.checkpointState === "string"
          ? payload.checkpointState
          : undefined,
      );
      return unpacked;
    }
    const cached = checkpointStateCache.get(path);
    if (cached !== undefined) return cached.state;
    if (snapshotStore) {
      return (await snapshotStore.load(path)).checkpointState;
    }
    throw new Error(
      `Checkpoint state ${path} was not sent with this chunk. Prior published inventory is preserved; restart the run to rebuild checkpoint state in R2.`,
    );
  };

  const runtimeOptions: DurableSourceFetchRuntimeOptions = {
    loadCheckpointState,
    ...(payload.urgiisTenantCode ? { urgiisTenantCode: payload.urgiisTenantCode } : {}),
    ...(sourceContext !== undefined ? { sourceContext } : {}),
    ...(loadUrgiisCensusSeed !== undefined ? { loadUrgiisCensusSeed } : {}),
    ...(autorecyclerOrgGeoStore !== undefined
      ? { autorecyclerOrgGeoStore }
      : {}),
    ...(weberbrothersDetailCache !== undefined
      ? { weberbrothersDetailCache }
      : {}),
    kernelUsageStore,
  };

  const runFetch = fetcher ?? (await loadDefaultFetcher());
  if (payload.smoke === true) {
    return {
      source, status: "paused" as const, terminal: false, cursor: packCursor(source, cursor),
      pagesProcessed: 0, raw: 0, processed: 0, rejected: 0, duplicateVehicles: 0,
      vehicles: [], yards: [], observedVins: [], errors: [],
    };
  }
  let chunk: FetchedDurableSourceChunk<typeof source>;
  try {
    // Always pass an explicit previousCursor (null when absent) so Cloudflare
    // runners (Container and IngestionHttpRunner Worker) rely strictly on R2
    // cursors and never fall back to querying legacy Turso.
    chunk = await runFetch(
      cursor as never,
      undefined,
      undefined,
      undefined,
      unpackPreviousCursor(source, payload.previousCursor),
      requestedAt,
      runtimeOptions,
    );
  } catch (cause) {
    const deferral = ProviderChunkClock.deferralOf(cause);
    const shopifyRetry = deferral ? null : shopifyRetryAfterMs(cause);
    if (!deferral && shopifyRetry === null) {
      throw METERED_KERNEL_SOURCES.has(source)
        ? new MeteredChunkFailure(cause, kernelUsageStore.recordedEntries())
        : cause;
    }
    const isAllowanceDeferral =
      deferral !== null && ProviderChunkClock.isWorkAllowanceDeferral(deferral);
    const cooldown = deferral ? ProviderChunkClock.cooldownOf(deferral) : null;
    const retryAfterMs =
      shopifyRetry !== null
        ? shopifyRetry
        : isAllowanceDeferral
          ? CHUNK_ALLOWANCE_RESUME_DELAY_MS
          : Math.max(
              MIN_DEFERRAL_DELAY_MS,
              cooldown?.delayMs ?? DEFAULT_DEFERRAL_DELAY_MS,
              cooldown?.retryAfterMs ?? 0,
            );
    const deferralMessage = deferral
      ? deferral.message
      : cause instanceof Error
        ? cause.message
        : String(cause);
    const diagnostic = deferral
      ? ProviderChunkClock.diagnosticOf(deferral)
      : shopifyRetry !== null
        ? {
            status: 429 as const,
            retryAfter: String(Math.ceil(shopifyRetry / 1000)),
            elapsedMs: 0,
          }
        : null;
    const deferralKind: ProviderDeferralKind =
      shopifyRetry !== null
        ? "refusal"
        : deferral && !ProviderChunkClock.isServerRefusalDeferral(deferral)
          ? "transient"
          : "refusal";
    const effectiveDiagnostic =
      diagnostic ??
      (deferralKind === "transient"
        ? { status: "timeout" as const, retryAfter: null, elapsedMs: 0 }
        : null);
    const deferralPayload: ChunkDeferralDiagnosticPayload | undefined =
      effectiveDiagnostic !== null
        ? {
            status: effectiveDiagnostic.status,
            retryAfter: effectiveDiagnostic.retryAfter,
            elapsedMs: Math.max(0, Math.round(effectiveDiagnostic.elapsedMs)),
            kind: deferralKind,
            ...(deferralMessage
              ? {
                  message: boundDiagnosticString(
                    deferralMessage,
                    MAX_CHUNK_WARNING_CHARS,
                  ),
                }
              : {}),
          }
        : undefined;
    const formattedError = deferralMessage
      ? diagnostic !== null
        ? `${deferralMessage} [${ProviderChunkClock.formatDiagnostic(diagnostic)}]`
        : deferralMessage
      : diagnostic !== null
        ? ProviderChunkClock.formatDiagnostic(diagnostic)
        : "";
    const deferralStatePath =
      payload.checkpointStatePath ?? extractCursorStatePath(cursor);
    const yardIssues = extractChunkYardIssues(
      cursor,
      unpackCheckpointStateForDiagnostics(
        deferralStatePath,
        payload.checkpointState,
      ),
    );
    const kernelUsageEvents = kernelUsageStore.recordedEntries();
    const yardReads = kernelUsageStore.recordedYardReads();
    const autorecyclerOrgGeoUpdates =
      autorecyclerOrgGeoStore?.recordedUpdates() ?? [];
    const weberbrothersDetailUpdates =
      weberbrothersDetailCache?.recordedWrites() ?? {};
    const hasWeberbrothersUpdates =
      Object.keys(weberbrothersDetailUpdates).length > 0;
    return {
      source,
      status: "paused" as const,
      terminal: false,
      cursor: packCursor(source, cursor),
      pagesProcessed: 0,
      raw: 0,
      processed: 0,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: [],
      yards: [],
      observedVins: [],
      errors: formattedError ? [formattedError] : [],
      ...(yardIssues.length > 0 ? { yardIssues } : {}),
      ...(deferralPayload !== undefined ? { deferral: deferralPayload } : {}),
      ...(deferralStatePath !== undefined
        ? { checkpointStatePath: deferralStatePath }
        : payload.checkpointState !== undefined
          ? { checkpointState: payload.checkpointState }
          : {}),
      ...(kernelUsageEvents.length > 0 ? { kernelUsageEvents } : {}),
      ...(yardReads.length > 0 ? { yardReads } : {}),
      ...(autorecyclerOrgGeoUpdates.length > 0
        ? { autorecyclerOrgGeoUpdates }
        : {}),
      ...(hasWeberbrothersUpdates ? { weberbrothersDetailUpdates } : {}),
      retryAfterMs,
    };
  }

  const terminal = isTerminalChunk(source, {
    status: chunk.status,
    cursor: chunk.cursor,
  } as never);

  let nextCursor = chunk.cursor;
  let checkpointStatePersisted = false;
  let checkpointStatePath: string | undefined;
  let packedCheckpointState: string | undefined;
  const makeStatePath = (isTerminal: boolean) => {
    const scope = payload.checkpointStateScope;
    if (!scope)
      return isTerminal
        ? buildR2TerminalCheckpointStatePath(payload.runId, source)
        : buildR2CheckpointStatePath(payload.runId, source);
    const safeRun = sanitizePathSegment(payload.runId);
    return isTerminal
      ? `${R2_TERMINAL_CHECKPOINT_STATE_PREFIX}${scope.runnerKey}/${safeRun}/${randomUUID()}.json.gz`
      : `${R2_CHECKPOINT_STATE_PREFIX}${scope.day}/${scope.runnerKey}/${safeRun}-${randomUUID()}.json.gz`;
  };
  const withStatePath = (base: unknown, statePath: string) => {
    const next = { ...(base as Record<string, unknown>), statePath };
    return (
      singleUrg.length > 0
        ? UrgiisRunCursor.parse(next, singleUrg)
        : parseDurableSourceCursor(source, JSON.stringify(next))
    ) as typeof chunk.cursor;
  };

  if (chunk.checkpointState !== undefined) {
    if (snapshotStore) {
      const statePathname = await snapshotStore.putCheckpointState({
        runId: payload.runId,
        source,
        state: chunk.checkpointState,
      });
      nextCursor = withStatePath(chunk.cursor, statePathname);
      checkpointStatePersisted = true;
    } else if (typeof chunk.cursor === "object" && chunk.cursor !== null) {
      const r2StatePath = makeStatePath(terminal);
      nextCursor = withStatePath(chunk.cursor, r2StatePath);
      const packed = packCheckpointState(chunk.checkpointState);
      rememberCheckpointState(r2StatePath, chunk.checkpointState, packed);
      checkpointStatePath = r2StatePath;
      packedCheckpointState = packed;
    }
  } else if (
    !snapshotStore &&
    typeof nextCursor === "object" &&
    nextCursor !== null
  ) {
    const existingStatePath = extractCursorStatePath(nextCursor);
    if (existingStatePath !== undefined) {
      const needsLegacyMigration = !isR2CheckpointStatePath(existingStatePath);
      const needsTerminalPromotion =
        terminal && isR2EphemeralCheckpointStatePath(existingStatePath);
      if (needsLegacyMigration || needsTerminalPromotion) {
        const r2StatePath = makeStatePath(terminal);
        let packed: string;
        if (
          payload.checkpointStatePath === existingStatePath &&
          typeof payload.checkpointState === "string"
        ) {
          packed = payload.checkpointState;
          const cached = checkpointStateCache.get(existingStatePath);
          if (cached !== undefined) {
            rememberCheckpointState(r2StatePath, cached.state, packed);
          }
        } else {
          const state = await loadCheckpointState(existingStatePath);
          packed = packCheckpointState(state);
          rememberCheckpointState(r2StatePath, state, packed);
        }
        nextCursor = withStatePath(nextCursor, r2StatePath);
        checkpointStatePath = r2StatePath;
        packedCheckpointState = packed;
      } else {
        // Forward the existing R2 state path explicitly alongside the cursor
        // so the Worker isolate never has to gunzip packed cursors to inspect it.
        checkpointStatePath = existingStatePath;
      }
    }
  }

  const locationByVin = new Map(
    chunk.vehicles.map((v) => [v.vin, v.locationCode]),
  );
  const fallbackLocation = chunk.yards[0]?.code ?? UNPLACED_LOCATION;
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
    ? Math.max(
        chunk.pausedWait.cooldown.delayMs,
        chunk.pausedWait.cooldown.retryAfterMs,
      )
    : 0;
  const retryAfterMs = Math.max(pausedWaitMs, cursorRetryAfterMs);

  const pausedWaitDiagnostic = chunk.pausedWait?.diagnostic;
  const pausedWaitKind: ProviderDeferralKind =
    chunk.pausedWait?.kind ?? "refusal";
  const effectivePausedWaitDiagnostic =
    pausedWaitDiagnostic ??
    (chunk.pausedWait !== undefined && pausedWaitKind === "transient"
      ? { status: "timeout" as const, retryAfter: null, elapsedMs: 0 }
      : undefined);
  const pausedWaitDeferral: ChunkDeferralDiagnosticPayload | undefined =
    effectivePausedWaitDiagnostic !== undefined
      ? {
          status: effectivePausedWaitDiagnostic.status,
          retryAfter: effectivePausedWaitDiagnostic.retryAfter,
          elapsedMs: Math.max(
            0,
            Math.round(effectivePausedWaitDiagnostic.elapsedMs),
          ),
          kind: pausedWaitKind,
          ...(chunk.pausedWait?.message
            ? {
                message: boundDiagnosticString(
                  chunk.pausedWait.message,
                  MAX_CHUNK_WARNING_CHARS,
                ),
              }
            : {}),
        }
      : undefined;
  const pausedWaitWarning = chunk.pausedWait
    ? pausedWaitDiagnostic !== undefined
      ? `${chunk.pausedWait.message} [${ProviderChunkClock.formatDiagnostic(pausedWaitDiagnostic)}]`
      : chunk.pausedWait.message
    : undefined;
  const warnings = boundChunkWarnings(
    pausedWaitWarning !== undefined
      ? [...(chunk.warnings ?? []), pausedWaitWarning]
      : chunk.warnings,
  );
  const yardIssues = extractChunkYardIssues(
    nextCursor,
    chunk.checkpointState ??
      (checkpointStatePath !== undefined
        ? unpackCheckpointStateForDiagnostics(
            checkpointStatePath,
            payload.checkpointState,
          )
        : undefined),
  );
  const preservedModels = extractChunkPreservedModels(source, nextCursor);
  const kernelUsageEvents = kernelUsageStore.recordedEntries();
  const yardReads = kernelUsageStore.recordedYardReads();
  const autorecyclerOrgGeoUpdates =
    autorecyclerOrgGeoStore?.recordedUpdates() ?? [];
  const weberbrothersDetailUpdates =
    weberbrothersDetailCache?.recordedWrites() ?? {};
  const hasWeberbrothersUpdates =
    Object.keys(weberbrothersDetailUpdates).length > 0;

  return {
    source,
    status: chunk.status,
    terminal,
    cursor: packCursor(source, nextCursor),
    pagesProcessed: chunk.pagesProcessed,
    raw: Math.max(
      chunk.vehiclesProcessed,
      chunk.uniqueVehicles + chunk.rejectedVehicles,
    ),
    processed: chunk.vehiclesProcessed,
    rejected: chunk.rejectedVehicles,
    duplicateVehicles: chunk.duplicateVehicles,
    vehicles: chunk.vehicles,
    yards: chunk.yards,
    observedVins,
    errors: chunk.errors,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(yardIssues.length > 0 ? { yardIssues } : {}),
    ...(preservedModels.length > 0 ? { preservedModels } : {}),
    ...(pausedWaitDeferral !== undefined
      ? { deferral: pausedWaitDeferral }
      : {}),
    ...(checkpointStatePath !== undefined
      ? packedCheckpointState !== undefined
        ? {
            checkpointStatePath,
            checkpointState: packedCheckpointState,
          }
        : { checkpointStatePath }
      : chunk.checkpointState !== undefined && !checkpointStatePersisted
        ? { checkpointState: chunk.checkpointState }
        : {}),
    ...(kernelUsageEvents.length > 0 ? { kernelUsageEvents } : {}),
    ...(yardReads.length > 0 ? { yardReads } : {}),
    ...(autorecyclerOrgGeoUpdates.length > 0
      ? { autorecyclerOrgGeoUpdates }
      : {}),
    ...(hasWeberbrothersUpdates ? { weberbrothersDetailUpdates } : {}),
    ...(chunk.restart ? { restart: true } : {}),
    ...(chunk.failureKind ? { failureKind: chunk.failureKind } : {}),
    ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
  };
}

type ChunkResponsePayload = Awaited<ReturnType<typeof handleChunkRequest>>;

interface PendingVehicleBatch {
  readonly source: IngestionSource;
  readonly day: string;
  readonly runId: string;
  readonly createdAt: number;
  readonly preFetchCursor: unknown;
  readonly preFetchCheckpointState: unknown;
  readonly preFetchCheckpointStatePath?: string;
  readonly vehicles: readonly unknown[];
  readonly finalResponse: Readonly<Record<string, unknown>>;
}

function parseBatchContinuation(
  value: unknown,
): BatchContinuation | null | "invalid" {
  if (value === undefined) return null;
  if (typeof value !== "object" || value === null) return "invalid";
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    record.id.length === 0 ||
    typeof record.offset !== "number" ||
    !Number.isSafeInteger(record.offset) ||
    record.offset <= 0
  ) {
    return "invalid";
  }
  return { id: record.id, offset: record.offset };
}

export function createIngestionContainerHandler(options?: {
  secret?: string;
  fetcher?: typeof fetchDurableSourceChunk;
  executeEngineChunk?: ContainerEngineChunkExecutor;
  snapshotStore?: IngestionSnapshotStore;
  maxVehiclesPerResponse?: number;
  idleTracker?: Pick<IdleShutdownTracker, "onRequestStart" | "onRequestEnd">;
  disallowedSources?: ReadonlySet<string>;
  recordingSink?: ChunkRecordingSink;
  registerSigterm?: (
    handler: (timeoutMs?: number, legacyTimeoutMs?: number) => Promise<void>,
  ) => void;
  installSigterm?: boolean;
  stopServer?: () => Promise<void> | void;
  exit?: (code: number) => void;
}) {
  const secret = options?.secret ?? process.env.INGESTION_CONTAINER_SECRET;
  const fetcher = options?.fetcher;
  const overrideEngineChunkExecutor = options?.executeEngineChunk;
  const snapshotStore = options?.snapshotStore;
  const idleTracker = options?.idleTracker;
  const disallowedSources = options?.disallowedSources;
  const overrideRecordingSink = options?.recordingSink;
  const stopServer = options?.stopServer;
  const exitFn = options?.exit ?? ((code: number) => process.exit(code));
  const maxVehiclesPerResponse = Math.max(
    1,
    options?.maxVehiclesPerResponse ?? DEFAULT_MAX_VEHICLES_PER_RESPONSE,
  );
  const pendingBatches = new Map<string, PendingVehicleBatch>();
  let inFlightLegacy = 0;
  let autonomousEverStarted = false;
  let sigtermInProgress = false;
  const legacyDrainWaiters: Array<() => void> = [];

  const notifyLegacyDrainWaiters = () => {
    for (const check of [...legacyDrainWaiters]) check();
  };

  const waitForLegacyDrain = (
    timeoutMs = CONTAINER_CHUNK_TIMEOUT_MS,
  ): Promise<void> => {
    const isDrained = () => {
      prunePendingBatches(Date.now());
      return inFlightLegacy === 0 && pendingBatches.size === 0;
    };
    if (isDrained()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        const idx = legacyDrainWaiters.indexOf(check);
        if (idx >= 0) legacyDrainWaiters.splice(idx, 1);
        resolve();
      };
      const check = () => {
        if (isDrained()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      const poll = setInterval(check, 1_000);
      poll.unref?.();
      legacyDrainWaiters.push(check);
    });
  };

  function prunePendingBatches(now: number): void {
    for (const [id, batch] of pendingBatches) {
      if (now - batch.createdAt > PENDING_BATCH_TTL_MS) {
        pendingBatches.delete(id);
      }
    }
    while (pendingBatches.size >= MAX_PENDING_BATCHES) {
      const oldest = pendingBatches.keys().next().value;
      if (oldest === undefined) break;
      pendingBatches.delete(oldest);
    }
  }

  function serveBatchContinuation(
    source: IngestionSource,
    day: string,
    runId: string,
    batchContinuation: BatchContinuation,
    now: number,
  ): Response {
    prunePendingBatches(now);
    const batch = pendingBatches.get(batchContinuation.id);
    if (
      !batch ||
      batch.source !== source ||
      batch.day !== day ||
      batch.runId !== runId ||
      batchContinuation.offset >= batch.vehicles.length
    ) {
      return Response.json(
        {
          error:
            "Container batch continuation expired; retry chunk from checkpoint.",
        },
        { status: 503 },
      );
    }

    const nextOffset = batchContinuation.offset + maxVehiclesPerResponse;
    const slice = batch.vehicles.slice(batchContinuation.offset, nextOffset);

    if (nextOffset < batch.vehicles.length) {
      return Response.json({
        source,
        status: "paused" as const,
        terminal: false,
        cursor: batch.preFetchCursor,
        pagesProcessed: 0,
        raw: 0,
        processed: 0,
        rejected: 0,
        duplicateVehicles: 0,
        vehicles: slice,
        yards: [],
        observedVins: [],
        errors: [],
        ...(batch.preFetchCheckpointStatePath !== undefined
          ? { checkpointStatePath: batch.preFetchCheckpointStatePath }
          : batch.preFetchCheckpointState !== undefined
            ? { checkpointState: batch.preFetchCheckpointState }
            : {}),
        batchContinuation: {
          id: batchContinuation.id,
          offset: nextOffset,
        },
      });
    }

    pendingBatches.delete(batchContinuation.id);
    notifyLegacyDrainWaiters();
    return Response.json({
      ...batch.finalResponse,
      vehicles: slice,
    });
  }

  function sliceOrReturnChunkResponse(params: {
    readonly source: IngestionSource;
    readonly day: string;
    readonly runId: string;
    readonly now: number;
    readonly preFetchCursor: unknown;
    readonly preFetchCheckpointState?: unknown;
    readonly preFetchCheckpointStatePath?: string;
    readonly result: ChunkResponsePayload | ContainerEngineChunkResponsePayload;
  }): Response {
    const {
      source,
      day,
      runId,
      now,
      preFetchCursor,
      preFetchCheckpointState,
      preFetchCheckpointStatePath,
      result,
    } = params;

    if (result.vehicles.length <= maxVehiclesPerResponse) {
      return Response.json(result);
    }

    prunePendingBatches(now);
    const id = randomUUID();
    const restart = "restart" in result ? result.restart : undefined;
    const { vehicles, ...restResponse } = result;
    const finalResponse: Record<string, unknown> = { ...restResponse };
    if ("restart" in finalResponse) {
      delete finalResponse.restart;
    }

    pendingBatches.set(id, {
      source,
      day,
      runId,
      createdAt: now,
      preFetchCursor,
      preFetchCheckpointState,
      preFetchCheckpointStatePath,
      vehicles,
      finalResponse,
    });

    return Response.json({
      source,
      status: "paused" as const,
      terminal: false,
      cursor: preFetchCursor,
      pagesProcessed: 0,
      raw: 0,
      processed: 0,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: vehicles.slice(0, maxVehiclesPerResponse),
      yards: [],
      observedVins: [],
      errors: [],
      ...(preFetchCheckpointStatePath !== undefined
        ? { checkpointStatePath: preFetchCheckpointStatePath }
        : preFetchCheckpointState !== undefined
          ? { checkpointState: preFetchCheckpointState }
          : {}),
      ...(restart ? { restart: true } : {}),
      batchContinuation: { id, offset: maxVehiclesPerResponse },
    });
  }

  async function handleEngineChunkPayload(
    candidate: Record<string, unknown>,
    now: number,
  ): Promise<Response> {
    if (disallowedSources !== undefined) {
      return Response.json(
        { error: "Container engine chunk execution requires IngestionContainer." },
        { status: 400 },
      );
    }

    if (
      typeof candidate.source !== "string" ||
      !SOURCE_SET.has(candidate.source)
    ) {
      return Response.json(
        { error: "Unknown ingestion source." },
        { status: 400 },
      );
    }

    if (
      typeof candidate.day !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(candidate.day)
    ) {
      return Response.json(
        { error: "Invalid day format (expected YYYY-MM-DD)." },
        { status: 400 },
      );
    }

    if (typeof candidate.runId !== "string" || candidate.runId.length === 0) {
      return Response.json({ error: "Missing runId." }, { status: 400 });
    }

    if (candidate.smoke !== undefined && typeof candidate.smoke !== "boolean") {
      return Response.json(
        { error: "Invalid smoke flag (expected boolean)." },
        { status: 400 },
      );
    }

    const batchContinuation = parseBatchContinuation(
      candidate.batchContinuation,
    );
    if (batchContinuation === "invalid") {
      return Response.json(
        { error: "Invalid batchContinuation." },
        { status: 400 },
      );
    }

    const source = candidate.source as IngestionSource;
    const day = candidate.day;
    const runId = candidate.runId;

    if (batchContinuation !== null) {
      return serveBatchContinuation(source, day, runId, batchContinuation, now);
    }

    try {
      const executor =
        overrideEngineChunkExecutor ?? (await loadDefaultEngineChunkExecutor());
      const execResult = await executor(candidate);
      if (!execResult.ok) {
        return Response.json(
          { error: execResult.error },
          { status: execResult.status },
        );
      }

      return sliceOrReturnChunkResponse({
        source,
        day,
        runId,
        now,
        preFetchCursor: candidate.cursor ?? null,
        result: execResult.response,
      });
    } catch (cause) {
      return Response.json(
        { error: cause instanceof Error ? cause.message : String(cause) },
        { status: 500 },
      );
    }
  }

  const autonomous = createAutonomousRunner({
    secret,
    overrideRecordingSink,
    onRunStart: () => {
      autonomousEverStarted = true;
      idleTracker?.onRequestStart();
    },
    onRunEnd: () => idleTracker?.onRequestEnd(),
    onLeaseRevoked: () => {
      if (
        (import.meta.main || options?.installSigterm) &&
        inFlightLegacy === 0 &&
        pendingBatches.size === 0
      ) {
        void (async () => {
          await stopServer?.();
          exitFn(0);
        })();
      }
    },
    runChunk: (p) =>
      handleChunkRequest(p, fetcher, snapshotStore, Date.now()),
  });

  const handleSigterm = async (
    timeoutMs = 25_000,
    legacyTimeoutMs = Math.max(timeoutMs, CONTAINER_CHUNK_TIMEOUT_MS),
  ) => {
    // Preserve legacy PID 1 behavior: ignore SIGTERM when no autonomous run was
    // started so long legacy chunks, multi-MB flushes, and pendingBatches are
    // never cut short.
    if ((!autonomousEverStarted && !autonomous.isRunning) || sigtermInProgress) {
      return;
    }
    sigtermInProgress = true;
    try {
      await Promise.all([
        autonomous.checkpointAndStop(timeoutMs),
        waitForLegacyDrain(legacyTimeoutMs),
      ]);
      prunePendingBatches(Date.now());
      if (inFlightLegacy === 0 && pendingBatches.size === 0) {
        await stopServer?.();
        exitFn(0);
      }
    } finally {
      sigtermInProgress = false;
    }
  };

  if (options?.registerSigterm) {
    options.registerSigterm(handleSigterm);
  } else if (options?.installSigterm || import.meta.main) {
    process.on("SIGTERM", () => {
      void handleSigterm();
    });
  }

  return async function fetch(request: Request): Promise<Response> {
    // Before the body is read: the Worker is already counting.
    const requestedAt = Date.now();
    idleTracker?.onRequestStart();
    try {
      const url = new URL(request.url);

      if (
        request.method === "GET" &&
        (url.pathname === "/" || url.pathname === "/health")
      ) {
        return Response.json({
          ready: true,
          sources: INGESTION_SOURCES.length,
        });
      }

      if (
        request.method === "POST" &&
        (url.pathname === "/run/start" || url.pathname === "/run/checkpoint-and-stop")
      ) {
        if (!isAuthorized(request.headers.get("authorization"), secret))
          return new Response(null, { status: 401 });
        if (url.pathname === "/run/checkpoint-and-stop")
          return Response.json(await autonomous.checkpointAndStop());
        const body = parseAutonomousRunStartPayload(await request.json().catch(() => null));
        if (!body) return Response.json({ error: "Invalid start payload." }, { status: 400 });
        if (
          body.urgiisTenantCode !== undefined &&
          (body.source !== "urgiis" ||
            !URGIIS_TENANTS.some((t) => t.code === body.urgiisTenantCode))
        ) {
          return Response.json(
            { error: `Unknown URG IIS tenant code: ${body.urgiisTenantCode}` },
            { status: 400 },
          );
        }
        const started = autonomous.start(body);
        return Response.json(started, { status: started.status });
      }

      // The Worker destroys this container next, so a browser it still holds is
      // deleted now instead of being left to Kernel's idle limit.
      if (request.method === "POST" && url.pathname === "/browsers/release") {
        if (!isAuthorized(request.headers.get("authorization"), secret))
          return new Response(null, { status: 401 });
        // Loaded here because the HTTP Worker shares this file without browser code.
        const { KernelYardState } =
          await import("../../src/server/ingestion/kernel-yard-reader");
        return Response.json({ released: await KernelYardState.release() });
      }

      if (request.method === "POST" && url.pathname === "/engine/fetch") {
        inFlightLegacy += 1;
        try {
          if (!isAuthorized(request.headers.get("authorization"), secret)) {
            return new Response(null, { status: 401 });
          }

          let raw: unknown;
          try {
            raw = await request.json();
          } catch {
            return Response.json(
              { error: "Invalid JSON body." },
              { status: 400 },
            );
          }

          const parsed = parseEngineFetchRequest(raw);
          if (!parsed) {
            return Response.json(
              { error: "Invalid engine fetch request payload." },
              { status: 400 },
            );
          }

          if (parsed.transport === "proxy" && disallowedSources !== undefined) {
            return Response.json(
              { error: "Proxy transport requires IngestionContainer." },
              { status: 400 },
            );
          }

          const result = await executeEngineFetch(parsed);
          return Response.json(result);
        } finally {
          inFlightLegacy -= 1;
          if (inFlightLegacy === 0) {
            notifyLegacyDrainWaiters();
          }
        }
      }

      if (request.method === "POST" && url.pathname === "/engine/chunk") {
        inFlightLegacy += 1;
        try {
          if (!isAuthorized(request.headers.get("authorization"), secret)) {
            return new Response(null, { status: 401 });
          }

          let raw: unknown;
          try {
            raw = await request.json();
          } catch {
            return Response.json(
              { error: "Invalid JSON body." },
              { status: 400 },
            );
          }

          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return Response.json(
              { error: "Body must be a JSON object." },
              { status: 400 },
            );
          }

          return await handleEngineChunkPayload(
            raw as Record<string, unknown>,
            Date.now(),
          );
        } finally {
          inFlightLegacy -= 1;
          if (inFlightLegacy === 0) {
            notifyLegacyDrainWaiters();
          }
        }
      }

      if (request.method === "POST" && url.pathname === "/crawl/chunk") {
        inFlightLegacy += 1;
        try {
          if (!isAuthorized(request.headers.get("authorization"), secret)) {
            return new Response(null, { status: 401 });
          }

        let raw: unknown;
        try {
          raw = await request.json();
        } catch {
          return Response.json(
            { error: "Invalid JSON body." },
            { status: 400 },
          );
        }

        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          return Response.json(
            { error: "Body must be a JSON object." },
            { status: 400 },
          );
        }

        const candidate = raw as Record<string, unknown>;
        if (candidate.engineMode === "unified") {
          return await handleEngineChunkPayload(candidate, Date.now());
        }
        if (
          typeof candidate.source !== "string" ||
          !SOURCE_SET.has(candidate.source)
        ) {
          return Response.json(
            { error: "Unknown ingestion source." },
            { status: 400 },
          );
        }
        if (disallowedSources?.has(candidate.source)) {
          return Response.json(
            {
              error: `Source ${candidate.source} requires IngestionContainer.`,
            },
            { status: 400 },
          );
        }
        if (
          typeof candidate.day !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/u.test(candidate.day)
        ) {
          return Response.json(
            { error: "Invalid day format (expected YYYY-MM-DD)." },
            { status: 400 },
          );
        }
        if (
          typeof candidate.runId !== "string" ||
          candidate.runId.length === 0
        ) {
          return Response.json({ error: "Missing runId." }, { status: 400 });
        }

        if (candidate.smoke !== undefined && typeof candidate.smoke !== "boolean") {
          return Response.json({ error: "Invalid smoke flag (expected boolean)." }, { status: 400 });
        }
        const smoke = candidate.smoke === true;

        const batchContinuation = parseBatchContinuation(
          candidate.batchContinuation,
        );
        if (batchContinuation === "invalid") {
          return Response.json(
            { error: "Invalid batchContinuation." },
            { status: 400 },
          );
        }

        const source = candidate.source as IngestionSource;
        const day = candidate.day;
        const runId = candidate.runId;
        let urgiisTenantCode: string | undefined;
        if (candidate.urgiisTenantCode !== undefined) {
          if (
            typeof candidate.urgiisTenantCode !== "string" ||
            source !== "urgiis" ||
            !URGIIS_TENANTS.some((t) => t.code === candidate.urgiisTenantCode)
          ) {
            return Response.json(
              { error: "Unknown URG IIS tenant code." },
              { status: 400 },
            );
          }
          urgiisTenantCode = candidate.urgiisTenantCode;
        }
        const now = Date.now();

        if (batchContinuation !== null) {
          return serveBatchContinuation(
            source,
            day,
            runId,
            batchContinuation,
            now,
          );
        }

        const checkpointStatePath =
          typeof candidate.checkpointStatePath === "string" &&
          candidate.checkpointStatePath.length > 0
            ? candidate.checkpointStatePath
            : undefined;
        try {
          const result = await withRequestChunkRecorder(
            {
              source,
              day,
              runId,
              rawRecording: smoke ? undefined : candidate.recording,
              secret,
              overrideSink: overrideRecordingSink,
            },
            () =>
              handleChunkRequest(
                {
                  source,
                  ...(urgiisTenantCode !== undefined
                    ? { urgiisTenantCode }
                    : {}),
                  day,
                  runId,
                  ...(smoke ? { smoke: true } : {}),
                  cursor: candidate.cursor,
                  checkpointState: candidate.checkpointState,
                  checkpointStatePath,
                  previousCursor: candidate.previousCursor,
                  sourceContext: candidate.sourceContext,
                },
                fetcher,
                snapshotStore,
                requestedAt,
              ),
          );

          const preFetchCursor =
            candidate.cursor === undefined
              ? DURABLE_SOURCE_DEFINITIONS[source].initialCursor
              : candidate.cursor;

          return sliceOrReturnChunkResponse({
            source,
            day,
            runId,
            now,
            preFetchCursor,
            preFetchCheckpointState: candidate.checkpointState,
            preFetchCheckpointStatePath: checkpointStatePath,
            result,
          });
        } catch (cause) {
          return Response.json(
            {
              error: cause instanceof Error ? cause.message : String(cause),
              ...(cause instanceof MeteredChunkFailure
                ? { kernelUsageEvents: cause.kernelUsageEvents }
                : {}),
            },
            { status: 500 },
          );
        }
        } finally {
          inFlightLegacy -= 1;
          if (inFlightLegacy === 0) {
            notifyLegacyDrainWaiters();
          }
        }
      }

      return new Response(null, { status: 404 });
    } finally {
      idleTracker?.onRequestEnd();
    }
  };
}

export function startIngestionContainerServer(options?: {
  hostname?: string;
  port?: number;
  idleMs?: number;
  secret?: string;
  fetcher?: typeof fetchDurableSourceChunk;
  maxVehiclesPerResponse?: number;
  exit?: (code: number) => void;
}) {
  const port = options?.port ?? Number(process.env.PORT ?? "8080");
  const idleMs =
    options?.idleMs ?? parseIdleShutdownMs(process.env.CONTAINER_IDLE_SHUTDOWN_MS);
  const exitFn = options?.exit ?? ((code: number) => process.exit(code));
  let stopIdleTimer = () => {};
  let server: ReturnType<typeof Bun.serve> | null = null;
  const idleTracker = createIdleShutdownTracker({
    idleMs,
    onIdle: () => {
      console.log(`Ingestion container idle for ${idleMs}ms; exiting cleanly.`);
      stopIdleTimer();
      void (async () => {
        await server?.stop();
        exitFn(0);
      })();
    },
  });
  server = Bun.serve({
    hostname: options?.hostname ?? "0.0.0.0",
    port,
    idleTimeout: 255,
    fetch: createIngestionContainerHandler({
      secret: options?.secret,
      fetcher: options?.fetcher,
      maxVehiclesPerResponse: options?.maxVehiclesPerResponse,
      idleTracker,
      installSigterm: true,
      stopServer: async () => {
        stopIdleTimer();
        await server?.stop();
      },
      exit: exitFn,
    }),
  });
  stopIdleTimer = idleTracker.start();
  return server;
}

if (import.meta.main) {
  installPageRecorderFetchShim();
  const server = startIngestionContainerServer();
  const idleMs = parseIdleShutdownMs(process.env.CONTAINER_IDLE_SHUTDOWN_MS);
  console.log(
    `Ingestion container listening on :${server.port} (${INGESTION_SOURCES.length} sources, idleShutdownMs=${idleMs})`,
  );
}
