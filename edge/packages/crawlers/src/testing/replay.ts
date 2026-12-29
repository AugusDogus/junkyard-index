import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { LimitOverrideError } from "../engine/limits.ts";
import type { EnginePhotoMirror } from "../engine/photo-mirror.ts";
import {
  EngineProgress,
  type EngineCounts,
  type EngineCursorEnvelope,
  type EnginePartStore,
  type PartStoreError,
  type StagedVehicleEntry,
} from "../engine/progress.ts";
import {
  CensusVehicle,
  IngestionSource,
  type IngestionDay,
  type JsonValue,
  type KeptYardReason,
  type SourceDefinition,
  type TransportKind,
  type YardOutcome,
} from "../engine/public.ts";
import {
  ChunkRunOutcome,
  runEngineChunk,
  type PriorRunSnapshot,
  type RejectedVehicleDiagnostic,
} from "../engine/runner.ts";
import {
  createHttpTransportAdapter,
  type FetchLike,
  type TransportAdapter,
  type TransportRegistry,
} from "../engine/transport.ts";

export interface InMemoryPartStore extends EnginePartStore {
  readonly keys: () => readonly string[];
  readonly size: () => number;
}

export function createInMemoryPartStore(): InMemoryPartStore {
  const objects = new Map<string, Uint8Array>();

  return {
    putBytes: (key, bytes) => Effect.sync(() => void objects.set(key, new Uint8Array(bytes))),
    getBytes: (key) =>
      Effect.sync(() => {
        const found = objects.get(key);

        return found === undefined ? null : new Uint8Array(found);
      }),
    keys: () => [...objects.keys()].sort(),
    size: () => objects.size,
  };
}

export interface RecordedPageEnvelope {
  readonly version: 1;
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly request: {
    readonly method: string;
    readonly url: string;
    readonly requestBody?: string | null | undefined;
    readonly bodyPreview?: string | null | undefined;
  };
  readonly response: {
    readonly status: number;
    readonly finalUrl: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly truncated?: boolean | undefined;
  };
}

export interface RecordedPageEntry {
  readonly envelope: RecordedPageEnvelope;
  readonly bodyText: string;
  readonly bodyBytes?: Uint8Array | undefined;
}

export interface RecordedRun {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly pages: readonly RecordedPageEntry[];
}

export interface ReplayResult {
  readonly chunksExecuted: number;
  readonly totalRestartsFromExpiry: number;
  readonly cursorExceededSoftLimit: boolean;
  readonly deferCount: number;
  readonly retryLaterCount: number;
  readonly finalOutcome: ChunkRunOutcome;
  readonly vehicles: readonly StagedVehicleEntry[];
  readonly rejectedDetails: readonly RejectedVehicleDiagnostic[];
  readonly warnings: readonly string[];
  readonly partStore: InMemoryPartStore;
  readonly requestsServed: number;
}

const RecordedHeaderSchema = Schema.Struct({
  version: Schema.Literal(1),
  seq: Schema.Int,
  source: IngestionSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: Schema.NonEmptyString,
  chunkSeq: Schema.Int,
  transport: Schema.Literals(["http", "browser", "curl"]),
  method: Schema.String,
  url: Schema.String,
  finalUrl: Schema.String,
  status: Schema.Int,
  fetchedAt: Schema.Int,
  cfCacheStatus: Schema.NullOr(Schema.String),
  ageSeconds: Schema.NullOr(Schema.Int),
  contentType: Schema.NullOr(Schema.String),
  headers: Schema.Record(Schema.String, Schema.String),
  requestContentType: Schema.NullOr(Schema.String),
  requestBody: Schema.NullOr(Schema.String),
  requestBodyTruncated: Schema.Boolean,
  requestBodySha256: Schema.NullOr(Schema.String),
  rawBytes: Schema.Int,
  sha256: Schema.String,
  truncated: Schema.Boolean,
});

export type RecordedPageHeader = typeof RecordedHeaderSchema.Type;

const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(RecordedHeaderSchema));

/** Decodes a binary `.rec` page-recorder bundle (`[u32 hLen][JSON][u32 bLen][gzip]`). */
export function decodeRecordingBundle(
  bytes: Uint8Array,
): readonly { readonly header: RecordedPageHeader; readonly body: Uint8Array }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  const out: { readonly header: RecordedPageHeader; readonly body: Uint8Array }[] = [];

  for (let off = 0; off < bytes.byteLength;) {
    if (off + 4 > bytes.byteLength) throw new Error("Truncated recording frame header length.");
    const hLen = view.getUint32(off, false);
    off += 4;

    if (off + hLen + 4 > bytes.byteLength) throw new Error("Truncated recording frame header.");
    const header = decodeHeader(dec.decode(bytes.subarray(off, off + hLen)));
    off += hLen;

    const bLen = view.getUint32(off, false);
    off += 4;

    if (off + bLen > bytes.byteLength) throw new Error("Truncated recording frame body.");

    out.push({
      header,
      body:
        bLen === 0
          ? new Uint8Array(0)
          : new Uint8Array(gunzipSync(bytes.subarray(off, off + bLen))),
    });
    off += bLen;
  }

  return out;
}

/** Converts one or more raw `.rec` chunk bundles into a replayable `RecordedRun`. Rejects truncated frames. */
export function recordedRunFromBundles(bundles: readonly Uint8Array[]): RecordedRun {
  const frames = bundles.flatMap((b) => decodeRecordingBundle(b));
  const first = frames[0];

  if (first === undefined) throw new Error("Cannot build RecordedRun from empty bundles.");

  const dec = new TextDecoder();

  return {
    source: first.header.source,
    // SAFETY: RecordedHeaderSchema validated exact YYYY-MM-DD day format.
    day: first.header.day as IngestionDay,
    runId: first.header.runId,
    pages: frames.map(({ header: h, body }) => {
      if (h.truncated || h.requestBodyTruncated) {
        throw new Error(
          `Truncated recording bundle frame for ${h.method} ${h.url} cannot be replayed.`,
        );
      }

      const headers = { ...h.headers };

      if (h.contentType !== null && !("content-type" in headers))
        headers["content-type"] = h.contentType;

      if (h.cfCacheStatus !== null && !("cf-cache-status" in headers))
        headers["cf-cache-status"] = h.cfCacheStatus;

      if (h.ageSeconds !== null && !("age" in headers)) headers.age = String(h.ageSeconds);

      const ctLower = (h.contentType ?? headers["content-type"] ?? "").toLowerCase();

      const isBinary =
        ctLower.startsWith("application/pdf") ||
        ctLower.startsWith("application/octet-stream") ||
        ctLower.startsWith("image/");

      return {
        envelope: {
          version: 1,
          source: h.source,
          // SAFETY: RecordedHeaderSchema validated exact YYYY-MM-DD day format.
          day: h.day as IngestionDay,
          runId: h.runId,
          request: { method: h.method, url: h.url, requestBody: h.requestBody },
          response: { status: h.status, finalUrl: h.finalUrl, headers, truncated: false },
        },
        bodyText: isBinary ? "" : dec.decode(body),
        bodyBytes: isBinary ? body : undefined,
      };
    }),
  };
}

const reqKey = (m: string, u: string, b: string) => `${m.toUpperCase()}::${u}::${b}`;

function createStrictRecordedFetch(recording: RecordedRun, onServe: () => void): FetchLike {
  const queues = new Map<string, RecordedPageEntry[]>();

  for (const e of recording.pages) {
    if (e.envelope.response.truncated === true) {
      throw new Error(
        `Truncated recorded response for ${e.envelope.request.method} ${e.envelope.request.url} cannot be replayed.`,
      );
    }

    const k = reqKey(
      e.envelope.request.method,
      e.envelope.request.url,
      e.envelope.request.requestBody ?? e.envelope.request.bodyPreview ?? "",
    );

    const q = queues.get(k);

    if (q === undefined) queues.set(k, [e]);
    else q.push(e);
  }

  return async (input, init) => {
    onServe();
    const url = input instanceof URL ? input.href : input;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body !== undefined && init.body !== null ? String(init.body) : "";
    const next = queues.get(reqKey(method, url, body))?.shift();

    if (next === undefined) {
      throw new Error(`Strict replay miss: no remaining recorded response for ${method} ${url}.`);
    }

    const res = new Response(
      next.bodyBytes !== undefined ? new Uint8Array(next.bodyBytes) : next.bodyText,
      {
        status: next.envelope.response.status,
        headers: new Headers(next.envelope.response.headers),
      },
    );

    if (next.envelope.response.finalUrl !== url) {
      Object.defineProperty(res, "url", { value: next.envelope.response.finalUrl });
    }

    return res;
  };
}

export function replayRecordedRun<TRow, TState extends JsonValue | undefined>(input: {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly recording: RecordedRun;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly photoMirror?: EnginePhotoMirror | undefined;
  readonly baseTimeMs?: number | undefined;
  readonly maxChunks?: number | undefined;
  readonly maxTransientAdvances?: number | undefined;
  readonly wrapFetch?: ((baseFetch: FetchLike) => FetchLike) | undefined;
  readonly onBeforeChunk?: ((chunkIdx: number, clockMs: number) => number) | undefined;
  readonly cursorWarnBytes?: number | undefined;
  readonly cursorSoftLimitBytes?: number | undefined;
}): Effect.Effect<ReplayResult, LimitOverrideError | PartStoreError> {
  return Effect.gen(function* () {
    const partStore = createInMemoryPartStore();
    let clockMs = input.baseTimeMs ?? Date.parse(`${input.recording.day}T06:00:00.000Z`);
    let requestsServed = 0;

    const baseFetch = createStrictRecordedFetch(input.recording, () => {
      requestsServed += 1;
    });

    const http = createHttpTransportAdapter(
      input.wrapFetch ? input.wrapFetch(baseFetch) : baseFetch,
    );

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([
        ["http", http],
        ["curl", { ...http, kind: "curl", name: "replay-curl" }],
        ["proxy", { ...http, kind: "proxy", name: "replay-proxy" }],
        ["browser", { ...http, kind: "browser", name: "replay-browser" }],
      ]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    const warnings: string[] = [];
    const rejectedDetails: RejectedVehicleDiagnostic[] = [];
    const maxChunks = input.maxChunks ?? 200;
    const maxTransientAdvances = input.maxTransientAdvances ?? 4;
    let transientAdvances = 0;
    let finalOutcome: ChunkRunOutcome | null = null;
    let chunksExecuted = 0;
    let totalRestartsFromExpiry = 0;
    let cursorExceededSoftLimit = false;
    let deferCount = 0;
    let retryLaterCount = 0;

    while (chunksExecuted < maxChunks) {
      if (input.onBeforeChunk !== undefined) clockMs = input.onBeforeChunk(chunksExecuted, clockMs);

      const outcome: ChunkRunOutcome = yield* runEngineChunk({
        definition: input.definition,
        day: input.recording.day,
        runId: input.recording.runId,
        cursor: cursor === null ? null : structuredClone(cursor),
        partStore,
        transports,
        priorState: input.priorState,
        photoMirror: input.photoMirror,
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        onWarning: (w) => void warnings.push(w),
        cursorWarnBytes: input.cursorWarnBytes,
        cursorSoftLimitBytes: input.cursorSoftLimitBytes,
      });

      chunksExecuted += 1;

      if (outcome.diagnostics.restartedFromExpiry) totalRestartsFromExpiry += 1;

      if (outcome.diagnostics.cursorExceededSoftLimit) cursorExceededSoftLimit = true;
      rejectedDetails.push(...outcome.diagnostics.rejectedDetails);

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome) || ChunkRunOutcome.$is("RetryLater")(outcome)) {
        const waitMs = ChunkRunOutcome.$is("Defer")(outcome)
          ? ((deferCount += 1), outcome.deferMs)
          : ((retryLaterCount += 1), outcome.retryAfterMs);

        if (transientAdvances < maxTransientAdvances) {
          transientAdvances += 1;
          clockMs += waitMs;
          cursor = outcome.cursor;
          continue;
        }
      }

      finalOutcome = outcome;
      break;
    }

    if (finalOutcome === null) {
      finalOutcome = ChunkRunOutcome.Failed({
        cursor,
        reason: `Replay exceeded maxChunks (${maxChunks}).`,
        outcomes: [],
        diagnostics: {
          warnings,
          restartedFromExpiry: totalRestartsFromExpiry > 0,
          rejectedDetails,
          cursorExceededSoftLimit,
        },
      });
    }

    const vehicles: StagedVehicleEntry[] = [];

    if (ChunkRunOutcome.$is("Complete")(finalOutcome)) {
      for (const ref of finalOutcome.vehicleParts) {
        vehicles.push(...(yield* EngineProgress.readVehiclePart(partStore, ref)));
      }
    }

    return {
      chunksExecuted,
      totalRestartsFromExpiry,
      cursorExceededSoftLimit,
      deferCount,
      retryLaterCount,
      finalOutcome,
      vehicles,
      rejectedDetails,
      warnings,
      partStore,
      requestsServed,
    };
  });
}

export interface ParityYardOutcomeSummary {
  readonly status: "AcceptedYard" | "KeptYard";
  readonly keptReason?: KeptYardReason | undefined;
  readonly keptVehicleVins?: readonly string[] | undefined;
}

export interface ParityRunSnapshot {
  readonly vehicles: readonly CensusVehicle[];
  readonly yardOutcomes: ReadonlyMap<string, ParityYardOutcomeSummary>;
  readonly rejectedVins?: readonly string[] | undefined;
  readonly counts: Pick<EngineCounts, "raw" | "accepted" | "rejected" | "duplicates">;
}

const VEHICLE_FIELDS: readonly (keyof CensusVehicle)[] = [
  "source",
  "vin",
  "year",
  "make",
  "model",
  "color",
  "stockNumber",
  "imageUrl",
  "availableDate",
  "locationCode",
  "locationName",
  "locationCity",
  "state",
  "stateAbbr",
  "lat",
  "lng",
  "section",
  "row",
  "space",
  "detailsUrl",
  "partsUrl",
  "pricesUrl",
  "engine",
  "trim",
  "transmission",
];

export function yardSummariesFromOutcomes(
  outcomes: readonly YardOutcome[],
): ReadonlyMap<string, ParityYardOutcomeSummary> {
  const map = new Map<string, ParityYardOutcomeSummary>();

  for (const outcome of outcomes) {
    VerifiedYardOutcomes.$match(outcome, {
      AcceptedYard: ({ yard, keptVehicles }) =>
        map.set(yard.code, {
          status: "AcceptedYard",
          keptVehicleVins: keptVehicles.map((k) => k.vin).sort(),
        }),
      KeptYard: ({ code, reason }) => map.set(code, { status: "KeptYard", keptReason: reason }),
    });
  }

  return map;
}

const yardKey = (s: ParityYardOutcomeSummary | undefined) =>
  s === undefined
    ? "MISSING"
    : s.status === "KeptYard"
      ? `KeptYard:${s.keptReason ?? "unknown"}`
      : `AcceptedYard:kept=[${[...(s.keptVehicleVins ?? [])].sort().join(",")}]`;

function groupByYardVin(vehicles: readonly CensusVehicle[]) {
  const map = new Map<string, CensusVehicle[]>();

  for (const v of vehicles) {
    const k = `${v.locationCode}::${v.vin}`;
    const list = map.get(k);

    if (list === undefined) map.set(k, [v]);
    else list.push(v);
  }

  return map;
}

export function compareParity(input: {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly legacy: ParityRunSnapshot;
  readonly engine: ParityRunSnapshot;
}) {
  const lLists = groupByYardVin(input.legacy.vehicles);
  const eLists = groupByYardVin(input.engine.vehicles);
  const missingVehicles: { readonly vin: string; readonly yardCode: string }[] = [];
  const extraVehicles: { readonly vin: string; readonly yardCode: string }[] = [];

  const duplicateCountMismatches: {
    readonly vin: string;
    readonly yardCode: string;
    readonly legacyCount: number;
    readonly engineCount: number;
  }[] = [];

  const fieldMismatches: {
    readonly vin: string;
    readonly field: keyof CensusVehicle;
    readonly legacyValue: string | number | null | undefined;
    readonly engineValue: string | number | null | undefined;
  }[] = [];

  for (const [k, lGroup] of lLists) {
    const lf = lGroup[0];

    if (lf === undefined) continue;
    const eGroup = eLists.get(k);

    if (eGroup === undefined || eGroup[0] === undefined) {
      missingVehicles.push({ vin: lf.vin, yardCode: lf.locationCode });
      continue;
    }

    if (lGroup.length !== eGroup.length) {
      duplicateCountMismatches.push({
        vin: lf.vin,
        yardCode: lf.locationCode,
        legacyCount: lGroup.length,
        engineCount: eGroup.length,
      });
    }

    for (const field of VEHICLE_FIELDS) {
      if (lf[field] !== eGroup[0][field]) {
        fieldMismatches.push({
          vin: lf.vin,
          field,
          legacyValue: lf[field],
          engineValue: eGroup[0][field],
        });
      }
    }
  }

  for (const [k, eGroup] of eLists) {
    if (!lLists.has(k) && eGroup[0] !== undefined)
      extraVehicles.push({ vin: eGroup[0].vin, yardCode: eGroup[0].locationCode });
  }

  const yardOutcomeMismatches: {
    readonly code: string;
    readonly legacy: string;
    readonly engine: string;
  }[] = [];

  for (const code of new Set([
    ...input.legacy.yardOutcomes.keys(),
    ...input.engine.yardOutcomes.keys(),
  ])) {
    const legacy = yardKey(input.legacy.yardOutcomes.get(code));
    const engine = yardKey(input.engine.yardOutcomes.get(code));

    if (legacy !== engine) yardOutcomeMismatches.push({ code, legacy, engine });
  }

  const lRej = new Set(input.legacy.rejectedVins ?? []);
  const eRej = new Set(input.engine.rejectedVins ?? []);
  const missingRej = [...lRej].filter((v) => !eRej.has(v)).sort();
  const extraRej = [...eRej].filter((v) => !lRej.has(v)).sort();
  const countDiffs: Record<string, { readonly legacy: number; readonly engine: number }> = {};

  for (const f of ["raw", "accepted", "rejected", "duplicates"] as const) {
    if (input.legacy.counts[f] !== input.engine.counts[f]) {
      countDiffs[f] = { legacy: input.legacy.counts[f], engine: input.engine.counts[f] };
    }
  }

  return {
    source: input.source,
    day: input.day,
    runId: input.runId,
    exactMatch:
      missingVehicles.length === 0 &&
      extraVehicles.length === 0 &&
      duplicateCountMismatches.length === 0 &&
      fieldMismatches.length === 0 &&
      yardOutcomeMismatches.length === 0 &&
      missingRej.length === 0 &&
      extraRej.length === 0 &&
      Object.keys(countDiffs).length === 0,
    diff: {
      missingVehicles,
      extraVehicles,
      duplicateCountMismatches,
      fieldMismatches,
      yardOutcomeMismatches,
      rejectedVinDiffs: { missing: missingRej, extra: extraRej },
      countDiffs,
    },
    legacyCounts: input.legacy.counts,
    engineCounts: input.engine.counts,
  };
}
