import { randomBytes } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { ENGINE_LIMITS, type LimitOverrideError } from "@junkyard-index/crawlers/engine/limits";
import {
  createRemoteR2PhotoMirror,
  type EnginePhotoMirror,
} from "@junkyard-index/crawlers/engine/photo-mirror";
import {
  ENGINE_PROGRESS_R2_PREFIX,
  EngineProgress,
  PartStoreError,
  type EngineCursorEnvelope,
  type EnginePartStore,
  type RunKeyScope,
  type VehiclePartRef,
} from "@junkyard-index/crawlers/engine/progress";
import type {
  AcceptedYard,
  IngestionDay as EngineIngestionDay,
  JsonValue,
  KeptYard,
  PriorRunSnapshot,
  SourceDefinition,
  TransportKind,
  YardDefinition,
} from "@junkyard-index/crawlers/engine/public";
import {
  ChunkRunOutcome,
  isAcceptedYard,
  isKeptYard,
  runEngineChunk,
  type RunEngineChunkInput,
} from "@junkyard-index/crawlers/engine/runner";
import {
  TransportFailure,
  createHttpTransportAdapter,
  type FetchLike,
  type HeaderRecord,
  type TransportAdapter,
  type TransportRawBodyStream,
  type TransportRawResponse,
  type TransportRegistry,
} from "@junkyard-index/crawlers/engine/transport";
import { AERO_SOURCE } from "@junkyard-index/crawlers/sources/aero";
import { ALLN1_SOURCE } from "@junkyard-index/crawlers/sources/alln1";
import { ALSHNED_SOURCE } from "@junkyard-index/crawlers/sources/alshned";
import { APLUS_SOURCE } from "@junkyard-index/crawlers/sources/aplus";
import { ARMY_SOURCE } from "@junkyard-index/crawlers/sources/army";
import { AVIATION_SOURCE } from "@junkyard-index/crawlers/sources/aviation";
import { AWAP_SOURCE } from "@junkyard-index/crawlers/sources/awap";
import { BIGTRUCKPAGE_SOURCE } from "@junkyard-index/crawlers/sources/bigtruckpage";
import { BUDGET_SOURCE } from "@junkyard-index/crawlers/sources/budget";
import { BYOT_SOURCE } from "@junkyard-index/crawlers/sources/byot";
import { CALTON_SOURCE } from "@junkyard-index/crawlers/sources/calton";
import { CARS4PARTS_SOURCE } from "@junkyard-index/crawlers/sources/cars4parts";
import { CARSANDPARTS_SOURCE } from "@junkyard-index/crawlers/sources/carsandparts";
import { CENTRAL_SOURCE } from "@junkyard-index/crawlers/sources/central";
import { CFPICKANDPAY_SOURCE } from "@junkyard-index/crawlers/sources/cfpickandpay";
import { CHASENCARS_SOURCE } from "@junkyard-index/crawlers/sources/chasencars";
import { COUTU_SOURCE } from "@junkyard-index/crawlers/sources/coutu";
import { CSTRUCK_SOURCE } from "@junkyard-index/crawlers/sources/cstruck";
import { DENTON_SOURCE } from "@junkyard-index/crawlers/sources/denton";
import { DUTCHERS_SOURCE } from "@junkyard-index/crawlers/sources/dutchers";
import { EWEPULLET_SOURCE } from "@junkyard-index/crawlers/sources/ewepullet";
import { FENIX_SOURCE } from "@junkyard-index/crawlers/sources/fenix";
import { GRANDPAJOHNS_SOURCE } from "@junkyard-index/crawlers/sources/grandpajohns";
import { HAGERMAN_SOURCE } from "@junkyard-index/crawlers/sources/hagerman";
import { HARRYS_SOURCE } from "@junkyard-index/crawlers/sources/harrys";
import { HAWAIIPARTS_SOURCE } from "@junkyard-index/crawlers/sources/hawaiiparts";
import { HEAVYTRUCKPARTS_SOURCE } from "@junkyard-index/crawlers/sources/heavytruckparts";
import { IDIPULL_SOURCE } from "@junkyard-index/crawlers/sources/idipull";
import { IMPORTAPART_SOURCE } from "@junkyard-index/crawlers/sources/importapart";
import { INDIANRIVER_SOURCE } from "@junkyard-index/crawlers/sources/indianriver";
import { IPULLUPULL_SOURCE } from "@junkyard-index/crawlers/sources/ipullupull";
import { IPULLUPULLCA_SOURCE } from "@junkyard-index/crawlers/sources/ipullupullca";
import { JANDJ_SOURCE } from "@junkyard-index/crawlers/sources/jandj";
import { JIMSIMPORT_SOURCE } from "@junkyard-index/crawlers/sources/jimsimport";
import { JOLIET_SOURCE } from "@junkyard-index/crawlers/sources/joliet";
import { KANDR_SOURCE } from "@junkyard-index/crawlers/sources/kandr";
import { KODAK_SOURCE } from "@junkyard-index/crawlers/sources/kodak";
import { LITTLETON_SOURCE } from "@junkyard-index/crawlers/sources/littleton";
import { LOMOCA_SOURCE } from "@junkyard-index/crawlers/sources/lomoca";
import { LONESTARIMPORTS_SOURCE } from "@junkyard-index/crawlers/sources/lonestarimports";
import { LUCKYSELFSERVE_SOURCE } from "@junkyard-index/crawlers/sources/luckyselfserve";
import { MCCAULEY_SOURCE } from "@junkyard-index/crawlers/sources/mccauley";
import { MEEKS_SOURCE } from "@junkyard-index/crawlers/sources/meeks";
import { MIDWAY_SOURCE } from "@junkyard-index/crawlers/sources/midway";
import { MILLERSTOWN_SOURCE } from "@junkyard-index/crawlers/sources/millerstown";
import { MODERNMUSCLE_SOURCE } from "@junkyard-index/crawlers/sources/modernmuscle";
import { NVPAP_SOURCE } from "@junkyard-index/crawlers/sources/nvpap";
import { OEM_SOURCE } from "@junkyard-index/crawlers/sources/oem";
import { OEMGARAGE_SOURCE } from "@junkyard-index/crawlers/sources/oemgarage";
import { PARTSGALORE_SOURCE } from "@junkyard-index/crawlers/sources/partsgalore";
import { PAULTHIN_SOURCE } from "@junkyard-index/crawlers/sources/paulthin";
import { PICKAPARTVA_SOURCE } from "@junkyard-index/crawlers/sources/pickapartva";
import { PICKERS_SOURCE } from "@junkyard-index/crawlers/sources/pickers";
import { PICKNPULLSA_SOURCE } from "@junkyard-index/crawlers/sources/picknpullsa";
import { PIPES_SOURCE } from "@junkyard-index/crawlers/sources/pipes";
import { PONTIAC_SOURCE } from "@junkyard-index/crawlers/sources/pontiac";
import { PRATT_SOURCE } from "@junkyard-index/crawlers/sources/pratt";
import { PULLSAVEWA_SOURCE } from "@junkyard-index/crawlers/sources/pullsavewa";
import { RIGHTWAY_SOURCE } from "@junkyard-index/crawlers/sources/rightway";
import { RIVERVALLEY_SOURCE } from "@junkyard-index/crawlers/sources/rivervalley";
import { RMMDTP_SOURCE } from "@junkyard-index/crawlers/sources/rmmdtp";
import { ROHNER_SOURCE } from "@junkyard-index/crawlers/sources/rohner";
import { ROUTE34_SOURCE } from "@junkyard-index/crawlers/sources/route34";
import { RTP_SOURCE } from "@junkyard-index/crawlers/sources/rtp";
import { RUSTYHOOK_SOURCE } from "@junkyard-index/crawlers/sources/rustyhook";
import { SANDW_SOURCE } from "@junkyard-index/crawlers/sources/sandw";
import { SCOTTS_SOURCE } from "@junkyard-index/crawlers/sources/scotts";
import { SPARTAN_SOURCE } from "@junkyard-index/crawlers/sources/spartan";
import { SPEEDYS_SOURCE } from "@junkyard-index/crawlers/sources/speedys";
import { STANDARDUPIC_SOURCE } from "@junkyard-index/crawlers/sources/standardupic";
import { TRITOWN_SOURCE } from "@junkyard-index/crawlers/sources/tritown";
import { UPULLITWA_SOURCE } from "@junkyard-index/crawlers/sources/upullitwa";
import { UWRENCH_SOURCE } from "@junkyard-index/crawlers/sources/uwrench";
import { WELLER_SOURCE } from "@junkyard-index/crawlers/sources/weller";
import { WHITEBRADSTREET_SOURCE } from "@junkyard-index/crawlers/sources/whitebradstreet";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Effect, Exit, Option, Predicate, Result, Schema } from "effect";
import type {
  CensusKeptVehicle,
  CensusKeptYard,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import { ChunkRunnerError, type ChunkRunner } from "./container-client.ts";
import type { ChunkResponse, ChunkYardIssue } from "./contracts.ts";
import { deleteBucketKeys, type HandoffBucket } from "./handoff-store.ts";
import {
  createEngineChunkRecorder,
  wrapTransportsWithRecorder,
  type EngineChunkRecordingOptions,
} from "./engine-recordings.ts";

const ENGINE_PARTS_R2_PREFIX = "engine-parts";
const MIRRORED_PHOTO_INTERNAL_PREFIX = "/internal/mirrored-photos/";
const MAX_IN_PASS_PHOTO_CACHE = 2_000;
const PHOTO_MIRROR_MAX_BYTES = 4_000_000;
const NULL_BODY_HTTP_STATUSES = new Set([101, 204, 205, 304]);
export const DEFAULT_PHOTO_APP_ORIGIN = "https://junkyardindex.com";
const MIN_REMOTE_TIMEOUT_MS = 1_000;
const CONTAINER_COLD_START_SLACK_MS = 2_000;
const CONTAINER_RPC_STALL_MARGIN_MS = 500;
const CONTAINER_UNAVAILABLE_DEFER_MS = 65_000;
export const CONTAINER_WARMUP_TIMEOUT_MS = 35_000;
const CONTAINER_DEFER_HTTP_STATUSES = new Set([404, 502, 503, 504]);

function isCorruptOrMissingPartStoreError(err: PartStoreError): boolean {
  return (
    err.operation === "missing" ||
    err.operation === "integrity" ||
    err.operation === "decode" ||
    err.operation === "ownership"
  );
}

/**
 * Explicit, auditable allowlist of sources routed through the unified crawler
 * engine (`@junkyard-index/crawlers`). Every other source remains on its
 * existing legacy ingestion path untouched.
 */
export const UNIFIED_ENGINE_LIVE_SOURCES = [
  // Existing live baseline (5)
  "joliet",
  "alshned",
  "rustyhook",
  "calton",
  "paulthin",

  // HTTP Worker batch: Shopify (6)
  "carsandparts",
  "hawaiiparts",
  "jandj",
  "modernmuscle",
  "oemgarage",
  "spartan",

  // HTTP Worker batch: HeavyTruckParts & TruckPartsInventory (6)
  "heavytruckparts",
  "dutchers",
  "cstruck",
  "whitebradstreet",
  "rivervalley",
  "rmmdtp",

  // HTTP Worker batch: HTML Table (11)
  "aero",
  "idipull",
  "meeks",
  "chasencars",
  "cfpickandpay",
  "route34",
  "budget",
  "harrys",
  "picknpullsa",
  "pullsavewa",
  "partsgalore",

  // HTTP Worker batch: URG Self-Service (6)
  "alln1",
  "grandpajohns",
  "midway",
  "pickapartva",
  "upullitwa",
  "ewepullet",

  // HTTP Worker batch: WordPress (12)
  "weller",
  "luckyselfserve",
  "cars4parts",
  "tritown",
  "nvpap",
  "lomoca",
  "rightway",
  "indianriver",
  "rohner",
  "hagerman",
  "army",
  "rtp",

  // HTTP Worker batch: CSV, Custom HTML, Detail-Page, and PDF (13)
  "ipullupull",
  "ipullupullca",
  "standardupic",
  "fenix",
  "mccauley",
  "awap",
  "kodak",
  "speedys",
  "kandr",
  "coutu",
  "bigtruckpage",
  "millerstown",
  "importapart",

  // HTTP Worker batch: JSON / REST (4)
  "byot",
  "pontiac",
  "sandw",
  "lonestarimports",

  // HTTP Worker batch: URG Make/Model HTTP (4)
  "aplus",
  "denton",
  "oem",
  "pratt",

  // Proxy Container batch: VinPlus Proxy (4)
  "pickers",
  "littleton",
  "pipes",
  "uwrench",

  // Proxy Container batch: URG Make/Model Proxy (4)
  "aviation",
  "central",
  "jimsimport",
  "scotts",
] as const satisfies readonly IngestionSource[];

export type UnifiedEngineLiveSource = (typeof UNIFIED_ENGINE_LIVE_SOURCES)[number];

const UNIFIED_ENGINE_LIVE_SOURCE_SET: ReadonlySet<string> = new Set(UNIFIED_ENGINE_LIVE_SOURCES);

export interface RegisteredEngineSource {
  readonly source: IngestionSource;
  readonly transport: TransportKind;
  readonly runChunk: (
    input: Omit<RunEngineChunkInput<never, undefined>, "definition">,
  ) => Effect.Effect<ChunkRunOutcome, LimitOverrideError | PartStoreError>;
}

export function registerEngineSource<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
): RegisteredEngineSource {
  return {
    source: definition.source,
    transport: definition.site.transport,
    runChunk: (input) =>
      runEngineChunk({
        ...input,
        definition,
      }),
  };
}

const UNIFIED_ENGINE_SOURCE_REGISTRY: Readonly<
  Record<UnifiedEngineLiveSource, RegisteredEngineSource>
> = {
  joliet: registerEngineSource(JOLIET_SOURCE),
  alshned: registerEngineSource(ALSHNED_SOURCE),
  rustyhook: registerEngineSource(RUSTYHOOK_SOURCE),
  calton: registerEngineSource(CALTON_SOURCE),
  paulthin: registerEngineSource(PAULTHIN_SOURCE),
  carsandparts: registerEngineSource(CARSANDPARTS_SOURCE),
  hawaiiparts: registerEngineSource(HAWAIIPARTS_SOURCE),
  jandj: registerEngineSource(JANDJ_SOURCE),
  modernmuscle: registerEngineSource(MODERNMUSCLE_SOURCE),
  oemgarage: registerEngineSource(OEMGARAGE_SOURCE),
  spartan: registerEngineSource(SPARTAN_SOURCE),
  heavytruckparts: registerEngineSource(HEAVYTRUCKPARTS_SOURCE),
  dutchers: registerEngineSource(DUTCHERS_SOURCE),
  cstruck: registerEngineSource(CSTRUCK_SOURCE),
  whitebradstreet: registerEngineSource(WHITEBRADSTREET_SOURCE),
  rivervalley: registerEngineSource(RIVERVALLEY_SOURCE),
  rmmdtp: registerEngineSource(RMMDTP_SOURCE),
  aero: registerEngineSource(AERO_SOURCE),
  idipull: registerEngineSource(IDIPULL_SOURCE),
  meeks: registerEngineSource(MEEKS_SOURCE),
  chasencars: registerEngineSource(CHASENCARS_SOURCE),
  cfpickandpay: registerEngineSource(CFPICKANDPAY_SOURCE),
  route34: registerEngineSource(ROUTE34_SOURCE),
  budget: registerEngineSource(BUDGET_SOURCE),
  harrys: registerEngineSource(HARRYS_SOURCE),
  picknpullsa: registerEngineSource(PICKNPULLSA_SOURCE),
  pullsavewa: registerEngineSource(PULLSAVEWA_SOURCE),
  partsgalore: registerEngineSource(PARTSGALORE_SOURCE),
  alln1: registerEngineSource(ALLN1_SOURCE),
  grandpajohns: registerEngineSource(GRANDPAJOHNS_SOURCE),
  midway: registerEngineSource(MIDWAY_SOURCE),
  pickapartva: registerEngineSource(PICKAPARTVA_SOURCE),
  upullitwa: registerEngineSource(UPULLITWA_SOURCE),
  ewepullet: registerEngineSource(EWEPULLET_SOURCE),
  weller: registerEngineSource(WELLER_SOURCE),
  luckyselfserve: registerEngineSource(LUCKYSELFSERVE_SOURCE),
  cars4parts: registerEngineSource(CARS4PARTS_SOURCE),
  tritown: registerEngineSource(TRITOWN_SOURCE),
  nvpap: registerEngineSource(NVPAP_SOURCE),
  lomoca: registerEngineSource(LOMOCA_SOURCE),
  rightway: registerEngineSource(RIGHTWAY_SOURCE),
  indianriver: registerEngineSource(INDIANRIVER_SOURCE),
  rohner: registerEngineSource(ROHNER_SOURCE),
  hagerman: registerEngineSource(HAGERMAN_SOURCE),
  army: registerEngineSource(ARMY_SOURCE),
  rtp: registerEngineSource(RTP_SOURCE),
  ipullupull: registerEngineSource(IPULLUPULL_SOURCE),
  ipullupullca: registerEngineSource(IPULLUPULLCA_SOURCE),
  standardupic: registerEngineSource(STANDARDUPIC_SOURCE),
  fenix: registerEngineSource(FENIX_SOURCE),
  mccauley: registerEngineSource(MCCAULEY_SOURCE),
  awap: registerEngineSource(AWAP_SOURCE),
  kodak: registerEngineSource(KODAK_SOURCE),
  speedys: registerEngineSource(SPEEDYS_SOURCE),
  kandr: registerEngineSource(KANDR_SOURCE),
  coutu: registerEngineSource(COUTU_SOURCE),
  bigtruckpage: registerEngineSource(BIGTRUCKPAGE_SOURCE),
  millerstown: registerEngineSource(MILLERSTOWN_SOURCE),
  importapart: registerEngineSource(IMPORTAPART_SOURCE),
  byot: registerEngineSource(BYOT_SOURCE),
  pontiac: registerEngineSource(PONTIAC_SOURCE),
  sandw: registerEngineSource(SANDW_SOURCE),
  lonestarimports: registerEngineSource(LONESTARIMPORTS_SOURCE),
  aplus: registerEngineSource(APLUS_SOURCE),
  denton: registerEngineSource(DENTON_SOURCE),
  oem: registerEngineSource(OEM_SOURCE),
  pratt: registerEngineSource(PRATT_SOURCE),
  pickers: registerEngineSource(PICKERS_SOURCE),
  littleton: registerEngineSource(LITTLETON_SOURCE),
  pipes: registerEngineSource(PIPES_SOURCE),
  uwrench: registerEngineSource(UWRENCH_SOURCE),
  aviation: registerEngineSource(AVIATION_SOURCE),
  central: registerEngineSource(CENTRAL_SOURCE),
  jimsimport: registerEngineSource(JIMSIMPORT_SOURCE),
  scotts: registerEngineSource(SCOTTS_SOURCE),
};

export function isUnifiedEngineLiveSource(
  source: IngestionSource,
): source is UnifiedEngineLiveSource {
  return UNIFIED_ENGINE_LIVE_SOURCE_SET.has(source);
}

export function getUnifiedEngineSource(source: IngestionSource): RegisteredEngineSource | null {
  if (!isUnifiedEngineLiveSource(source)) return null;

  return UNIFIED_ENGINE_SOURCE_REGISTRY[source];
}

function enginePartsPrefixForRun(scope: RunKeyScope): string {
  return `${ENGINE_PARTS_R2_PREFIX}/${scope.day}/${scope.source}/${scope.runId}/`;
}

function toEnginePartR2Key(scope: RunKeyScope, logicalKey: string): string {
  const progressPrefix = `${ENGINE_PROGRESS_R2_PREFIX}/`;

  if (logicalKey.startsWith(progressPrefix)) {
    return `${ENGINE_PARTS_R2_PREFIX}/${logicalKey.slice(progressPrefix.length)}`;
  }

  if (logicalKey.startsWith(`${ENGINE_PARTS_R2_PREFIX}/`)) {
    return logicalKey;
  }

  return `${enginePartsPrefixForRun(scope)}${logicalKey.replace(/^\/+/u, "")}`;
}

export interface R2EnginePartStore extends EnginePartStore {
  readonly writtenKeys: () => readonly string[];
  readonly cleanup: () => Effect.Effect<void>;
}

function cleanupEnginePartsByPrefix(
  bucket: HandoffBucket,
  prefix: string,
  extraKeys: readonly string[] = [],
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const keys = new Set<string>(extraKeys);

    if (bucket.list) {
      let listCursor: string | undefined = undefined;

      while (true) {
        const listing: {
          readonly objects: readonly { readonly key: string }[];
          readonly truncated: boolean;
          readonly cursor?: string;
        } | null = yield* bucket
          .list(listCursor !== undefined ? { prefix, cursor: listCursor } : { prefix })
          .pipe(Effect.catchCause(() => Effect.succeed(null)));

        if (listing === null) break;

        for (const obj of listing.objects) keys.add(obj.key);

        if (!listing.truncated || listing.cursor === undefined) break;

        listCursor = listing.cursor;
      }
    }

    if (keys.size > 0) {
      yield* deleteBucketKeys(bucket, [...keys]);
    }
  }).pipe(Effect.provide(RuntimeContext.phantom), Effect.ignore);
}

export function createR2EnginePartStore(
  bucket: HandoffBucket,
  scope: RunKeyScope,
): R2EnginePartStore {
  const written = new Set<string>();

  return {
    putBytes: (key, bytes) => {
      const r2Key = toEnginePartR2Key(scope, key);

      return bucket
        .put(r2Key, bytes, {
          httpMetadata: { contentType: "application/gzip" },
        })
        .pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.tap(() =>
            Effect.sync(() => {
              written.add(r2Key);
            }),
          ),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.fail(
                  new PartStoreError({
                    key,
                    operation: "put",
                    message: `Failed to store engine part ${r2Key} in R2: ${Cause.pretty(cause).slice(0, 500)}`,
                  }),
                ),
          ),
        );
    },

    getBytes: (key) => {
      const r2Key = toEnginePartR2Key(scope, key);

      return Effect.gen(function* () {
        const object = yield* bucket.get(r2Key).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.fail(
                  new PartStoreError({
                    key,
                    operation: "get",
                    message: `Failed to read engine part ${r2Key} from R2: ${Cause.pretty(cause).slice(0, 500)}`,
                  }),
                ),
          ),
        );

        if (object === null) return null;

        if (!object.arrayBuffer) {
          return yield* Effect.fail(
            new PartStoreError({
              key,
              operation: "get",
              message: `R2 object ${r2Key} does not expose arrayBuffer().`,
            }),
          );
        }

        const buffer = yield* object.arrayBuffer().pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.fail(
                  new PartStoreError({
                    key,
                    operation: "get",
                    message: `Failed to read engine part bytes ${r2Key} from R2: ${Cause.pretty(cause).slice(0, 500)}`,
                  }),
                ),
          ),
        );

        return new Uint8Array(buffer);
      }).pipe(Effect.provide(RuntimeContext.phantom));
    },

    writtenKeys: () => [...written],

    cleanup: () => cleanupEnginePartsByPrefix(bucket, enginePartsPrefixForRun(scope), [...written]),
  };
}

function createTextBodyStream(body: string, bytes: number): TransportRawBodyStream {
  let consumed = false;

  return {
    readTextChunks: async (onChunk) => {
      if (consumed) return 0;

      consumed = true;

      if (body.length > 0) onChunk(body);

      return bytes;
    },
    cancel: async () => undefined,
  };
}

function generateProxySessionId(): string {
  return randomBytes(8).toString("hex").slice(0, 12);
}

export interface RemoteEngineFetchSendResult {
  readonly status: number;
  readonly text: string;
}

export type RemoteEngineFetchSender = (body: string) => Effect.Effect<RemoteEngineFetchSendResult>;

const EngineFetchSuccessSchema = Schema.Struct({
  ok: Schema.Literal(true),
  status: Schema.Int,
  finalUrl: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  setCookies: Schema.optionalKey(Schema.Array(Schema.String)),
  body: Schema.String,
  bodyEncoding: Schema.optionalKey(Schema.Literals(["utf8", "base64"])),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  truncated: Schema.optionalKey(Schema.Boolean),
});

const EngineFetchFailureSchema = Schema.Struct({
  ok: Schema.Literal(false),
  failureKind: Schema.Literals(["http", "timeout", "truncated", "network"]),
  status: Schema.optionalKey(Schema.Int),
  url: Schema.String,
  detail: Schema.String,
});

const EngineFetchWireResponseSchema = Schema.Union([
  EngineFetchSuccessSchema,
  EngineFetchFailureSchema,
]);

const decodeEngineFetchWireResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(EngineFetchWireResponseSchema),
);

interface DecodedWireBody {
  readonly text: string;
  readonly rawBytes?: Uint8Array | undefined;
}

function decodeWireBody(
  body: string,
  encoding: "utf8" | "base64" | undefined,
  binaryBody: boolean | undefined,
): DecodedWireBody {
  if (encoding !== "base64") return { text: body };

  const buf = Buffer.from(body, "base64");
  const rawBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

  return {
    text: binaryBody === true ? "" : buf.toString("latin1"),
    rawBytes,
  };
}

/**
 * Remote `TransportAdapter` for Cloudflare Workers (`DailyIngestion`) that
 * delegates HTTP or residential-proxy page fetches to `/engine/fetch` on
 * `IngestionContainerRunner` (Bun with `INGESTION_PROXY_URL`) or
 * `IngestionHttpRunner` (US-East Worker).
 */
export function createRemoteEngineFetchAdapter(
  kind: "http" | "proxy",
  send: RemoteEngineFetchSender,
  options?: { readonly sessionId?: string | undefined },
): TransportAdapter {
  const sessionId = kind === "proxy" ? (options?.sessionId ?? generateProxySessionId()) : undefined;

  return {
    kind,
    name: `remote-${kind}`,
    send: (req) =>
      Effect.gen(function* () {
        if (req.signal.aborted) {
          return yield* Effect.fail(
            TransportFailure.Timeout({
              url: req.url,
              detail: `Timed out after ${req.timeoutMs} ms.`,
            }),
          );
        }

        if (req.timeoutMs < MIN_REMOTE_TIMEOUT_MS) {
          return yield* Effect.fail(
            TransportFailure.ChunkWallBudgetExceeded({
              url: req.url,
              detail: `Remaining chunk wall budget (${req.timeoutMs} ms) is below ${MIN_REMOTE_TIMEOUT_MS} ms minimum request timeout.`,
            }),
          );
        }

        const wireTimeoutMs =
          kind === "proxy" && req.timeoutMs >= 5_000
            ? req.timeoutMs - CONTAINER_COLD_START_SLACK_MS
            : req.timeoutMs;

        const wireRequest = JSON.stringify({
          transport: kind,
          url: req.url,
          method: req.method,
          headers: req.headers,
          ...(req.body !== undefined ? { body: req.body } : undefined),
          timeoutMs: wireTimeoutMs,
          maxBodyBytes: req.maxBodyBytes,
          ...(req.followRedirects !== undefined
            ? { followRedirects: req.followRedirects }
            : undefined),
          ...(req.allowCrossHostRedirect !== undefined
            ? { allowCrossHostRedirect: req.allowCrossHostRedirect }
            : undefined),
          ...(req.allowedStatuses !== undefined
            ? { allowedStatuses: [...req.allowedStatuses] }
            : undefined),
          ...(req.binaryBody === true ? { binaryBody: true } : undefined),
          ...(sessionId !== undefined ? { sessionId } : undefined),
        });

        const responseOpt =
          kind === "proxy" && req.timeoutMs >= 5_000
            ? yield* send(wireRequest).pipe(
                Effect.timeoutOption(
                  Math.max(MIN_REMOTE_TIMEOUT_MS, req.timeoutMs - CONTAINER_RPC_STALL_MARGIN_MS),
                ),
              )
            : Option.some(yield* send(wireRequest));

        if (Option.isNone(responseOpt)) {
          return yield* Effect.fail(
            TransportFailure.RateLimited({
              url: req.url,
              retryAfterMs: CONTAINER_UNAVAILABLE_DEFER_MS,
              detail: `Remote ${kind} engine fetch stalled before container answered /engine/fetch (startup/RPC timeout after ${req.timeoutMs - CONTAINER_RPC_STALL_MARGIN_MS} ms).`,
            }),
          );
        }

        const response = responseOpt.value;

        if (CONTAINER_DEFER_HTTP_STATUSES.has(response.status)) {
          return yield* Effect.fail(
            TransportFailure.RateLimited({
              url: req.url,
              retryAfterMs: CONTAINER_UNAVAILABLE_DEFER_MS,
              detail: `Remote ${kind} engine fetch temporarily unavailable (HTTP ${response.status}): ${response.text.slice(0, 300)}`,
            }),
          );
        }

        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            TransportFailure.NetworkError({
              url: req.url,
              detail: `Remote ${kind} engine fetch returned HTTP ${response.status}: ${response.text.slice(0, 300)}`,
            }),
          );
        }

        const decoded = decodeEngineFetchWireResponse(response.text);

        if (Option.isNone(decoded)) {
          return yield* Effect.fail(
            TransportFailure.NetworkError({
              url: req.url,
              detail: `Invalid response from remote ${kind} engine fetch.`,
            }),
          );
        }

        const payload = decoded.value;

        if (!payload.ok) {
          switch (payload.failureKind) {
            case "http":
              return yield* Effect.fail(
                TransportFailure.HttpError({
                  status: payload.status ?? 502,
                  url: payload.url,
                  detail: payload.detail,
                }),
              );
            case "timeout":
              return yield* Effect.fail(
                TransportFailure.Timeout({
                  url: payload.url,
                  detail: payload.detail,
                }),
              );
            case "truncated":
              return yield* Effect.fail(
                TransportFailure.TruncatedBody({
                  url: payload.url,
                  detail: payload.detail,
                }),
              );
            case "network":
              return yield* Effect.fail(
                TransportFailure.NetworkError({
                  url: payload.url,
                  detail: payload.detail,
                }),
              );
          }
        }

        const decodedBody = decodeWireBody(payload.body, payload.bodyEncoding, req.binaryBody);

        if (req.streamBody === true) {
          return {
            status: payload.status,
            finalUrl: payload.finalUrl,
            headers: payload.headers,
            ...(payload.setCookies !== undefined ? { setCookies: payload.setCookies } : undefined),
            body: "",
            bytes: 0,
            ...(payload.truncated !== undefined ? { truncated: payload.truncated } : undefined),
            bodyStream: createTextBodyStream(decodedBody.text, payload.bytes),
          } satisfies TransportRawResponse;
        }

        return {
          status: payload.status,
          finalUrl: payload.finalUrl,
          headers: payload.headers,
          ...(payload.setCookies !== undefined ? { setCookies: payload.setCookies } : undefined),
          body: decodedBody.text,
          ...(decodedBody.rawBytes !== undefined ? { rawBytes: decodedBody.rawBytes } : undefined),
          bytes: payload.bytes,
          ...(payload.truncated !== undefined ? { truncated: payload.truncated } : undefined),
        } satisfies TransportRawResponse;
      }),
  };
}

export function createEngineTransportRegistry(options?: {
  readonly httpAdapter?: TransportAdapter | undefined;
  readonly proxyAdapter?: TransportAdapter | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}): TransportRegistry {
  const adapters = new Map<TransportKind, TransportAdapter>();

  adapters.set("http", options?.httpAdapter ?? createHttpTransportAdapter(options?.fetchImpl));

  if (options?.proxyAdapter !== undefined) {
    adapters.set("proxy", options.proxyAdapter);
  }

  return { adapters };
}

const nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const EngineCursorEnvelopeSchema = Schema.Struct({
  version: Schema.Literal(1),
  cursorKey: Schema.NonEmptyString,
  sha256,
  compressedBytes: nat,
  source: IngestionSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: Schema.NonEmptyString,
  counts: Schema.Struct({
    raw: nat,
    accepted: nat,
    rejected: nat,
    duplicates: nat,
    pagesDone: nat,
    totalBytes: nat,
  }),
});

const EngineHostCursorSchema = Schema.Struct({
  __unifiedEngine: Schema.Literal(1),
  envelope: EngineCursorEnvelopeSchema,
});

type EngineHostCursor = typeof EngineHostCursorSchema.Type;

const decodeEngineHostCursor = Schema.decodeUnknownOption(EngineHostCursorSchema);

export const isUnifiedEngineHostCursor = Schema.is(EngineHostCursorSchema);

function encodeEngineHostCursor(envelope: EngineCursorEnvelope): EngineHostCursor {
  return {
    __unifiedEngine: 1,
    envelope,
  };
}

function toEngineCursorEnvelope(raw: typeof EngineCursorEnvelopeSchema.Type): EngineCursorEnvelope {
  return {
    ...raw,
    // SAFETY: EngineCursorEnvelopeSchema validated exact YYYY-MM-DD day format.
    day: raw.day as EngineIngestionDay,
  };
}

function toCensusYard(source: IngestionSource, yard: YardDefinition): CensusYard {
  return {
    source,
    code: yard.code,
    name: yard.name,
    operator: yard.operator,
    address: yard.address,
    city: yard.city,
    state: yard.state,
    postalCode: yard.postalCode,
    lat: yard.lat,
    lng: yard.lng,
    websiteUrl: yard.websiteUrl,
    phone: yard.phone,
    email: yard.email,
  };
}

function toKeptYardIssues(keptYards: readonly KeptYard[]): ChunkYardIssue[] {
  return keptYards.map((kept) => ({
    code: kept.code,
    disposition: "preserved" as const,
    reason: `${kept.reason}: ${kept.detail}`,
  }));
}

function toCensusKeptYards(acceptedYards: readonly AcceptedYard[]): CensusKeptYard[] {
  const result: CensusKeptYard[] = [];

  for (const outcome of acceptedYards) {
    const vehicles: CensusKeptVehicle[] = outcome.keptVehicles.map((entry) => ({
      vin: entry.vin,
      reason: entry.reason,
    }));

    const [first, ...rest] = vehicles;

    if (first !== undefined) {
      result.push({
        code: outcome.yard.code,
        vehicles: [first, ...rest],
      });
    }
  }

  return result;
}

function readAcceptedVehicles(
  partStore: EnginePartStore,
  vehicleParts: readonly VehiclePartRef[],
  acceptedYardCodes: ReadonlySet<string>,
): Effect.Effect<readonly CensusVehicle[], PartStoreError> {
  return Effect.forEach(vehicleParts, (ref) => EngineProgress.readVehiclePart(partStore, ref)).pipe(
    Effect.map((lists) => {
      const seenVins = new Set<string>();
      const vehicles: CensusVehicle[] = [];

      for (const list of lists) {
        for (const entry of list) {
          if (!acceptedYardCodes.has(entry.vehicle.locationCode)) continue;

          if (seenVins.has(entry.vehicle.vin)) continue;

          seenVins.add(entry.vehicle.vin);
          const { sourceMake, sourceModel, ...baseVehicle } = entry.vehicle;
          vehicles.push({
            ...baseVehicle,
            ...(sourceMake !== undefined ? { sourceMake } : undefined),
            ...(sourceModel !== undefined ? { sourceModel } : undefined),
          });
        }
      }

      return vehicles;
    }),
  );
}

export interface HostEnginePhotoMirrorConfig {
  readonly mirrorUrl: string;
  readonly mirrorToken: string;
  readonly appOrigin?: string | undefined;
  /** Optional source transport adapter (HTTP runner or proxy container) used for image downloads. */
  readonly downloadTransport?: TransportAdapter | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly delayFn?: ((ms: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ValidatedHostEnginePhotoMirrorConfig {
  readonly mirrorUrl: string;
  readonly mirrorToken: string;
  readonly appOrigin: string;
}

export type HostEnginePhotoMirrorValidation =
  | { readonly status: "unconfigured" }
  | { readonly status: "configured"; readonly config: ValidatedHostEnginePhotoMirrorConfig }
  | { readonly status: "invalid"; readonly message: string };

function parseBareHttpsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }

  return parsed.origin;
}

function normalizeMirrorApiOrigin(raw: string): string {
  const origin = parseBareHttpsOrigin(raw);

  if (origin === null) {
    throw new Error(
      "Invalid DONOR_PHOTO_MIRROR_URL: must be a bare https:// origin without path, credentials, query, or hash.",
    );
  }

  return origin;
}

/**
 * Validates photo mirror configuration without throwing so a malformed
 * `DONOR_PHOTO_MIRROR_URL` or `NEXT_PUBLIC_APP_URL` degrades cleanly instead
 * of aborting an ingestion pass.
 */
export function validateHostEnginePhotoMirrorConfig(input: {
  readonly mirrorUrl?: string | undefined;
  readonly mirrorToken?: string | undefined;
  readonly appOrigin?: string | undefined;
}): HostEnginePhotoMirrorValidation {
  const rawMirrorUrl = input.mirrorUrl?.trim();
  const mirrorToken = input.mirrorToken?.trim();

  if (
    rawMirrorUrl === undefined ||
    rawMirrorUrl.length === 0 ||
    mirrorToken === undefined ||
    mirrorToken.length === 0
  ) {
    return { status: "unconfigured" };
  }

  const mirrorUrl = parseBareHttpsOrigin(rawMirrorUrl);

  if (mirrorUrl === null) {
    return {
      status: "invalid",
      message:
        "Invalid DONOR_PHOTO_MIRROR_URL: must be a bare https:// origin without path, credentials, query, or hash.",
    };
  }

  const rawAppOrigin = input.appOrigin?.trim();

  const appOrigin =
    rawAppOrigin !== undefined && rawAppOrigin.length > 0
      ? parseBareHttpsOrigin(rawAppOrigin)
      : DEFAULT_PHOTO_APP_ORIGIN;

  if (appOrigin === null) {
    return {
      status: "invalid",
      message:
        "Invalid NEXT_PUBLIC_APP_URL: must be a bare https:// origin without path, credentials, query, or hash.",
    };
  }

  return {
    status: "configured",
    config: {
      mirrorUrl,
      mirrorToken,
      appOrigin,
    },
  };
}

function toHeaderRecord(headersInit: HeadersInit | undefined): HeaderRecord {
  if (headersInit === undefined) return {};
  const headers = new Headers(headersInit);

  return Object.fromEntries(headers.entries());
}

function buildDownloadResponseHeaders(rawHeaders: Readonly<Record<string, string>>): Headers {
  const headers = new Headers();

  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();

    // Remote/local transports already return decoded payload bytes.
    if (lower === "content-encoding" || lower === "transfer-encoding") continue;

    headers.set(key, value);
  }

  return headers;
}

function createTransportPhotoDownloadFetch(
  transport: TransportAdapter,
  timeoutMs: number,
): FetchLike {
  const clampedTimeoutMs = Math.max(MIN_REMOTE_TIMEOUT_MS, timeoutMs);

  return async (input, init) => {
    const url = input instanceof URL ? input.href : input;
    const signal = init?.signal ?? new AbortController().signal;

    const result = await Effect.runPromise(
      Effect.result(
        transport.send({
          url,
          method: "GET",
          headers: toHeaderRecord(init?.headers),
          timeoutMs: clampedTimeoutMs,
          maxBodyBytes: PHOTO_MIRROR_MAX_BYTES,
          signal,
          followRedirects: true,
          allowCrossHostRedirect: true,
          binaryBody: true,
        }),
      ),
      { signal },
    );

    if (Result.isFailure(result)) {
      const failure = result.failure;

      if (Predicate.isTagged("TruncatedBody")(failure)) {
        // Surface > 4 MB payloads as oversized without tripping the per-yard
        // transport circuit breaker inside runner-photos.ts.
        return new Response(null, {
          status: 200,
          headers: { "content-length": String(PHOTO_MIRROR_MAX_BYTES + 1) },
        });
      }

      throw new Error(failure.detail);
    }

    const raw = result.success;
    const headers = buildDownloadResponseHeaders(raw.headers);

    const bodyBytes =
      raw.rawBytes !== undefined
        ? new Uint8Array(raw.rawBytes)
        : raw.body.length > 0
          ? new TextEncoder().encode(raw.body)
          : null;

    if (NULL_BODY_HTTP_STATUSES.has(raw.status) || bodyBytes === null) {
      return new Response(null, { status: raw.status, headers });
    }

    return new Response(bodyBytes, { status: raw.status, headers });
  };
}

function rememberBoundedSetEntry(set: Set<string>, key: string, maxEntries: number): void {
  if (set.has(key)) return;

  if (set.size >= maxEntries) {
    const oldest = set.values().next();

    if (!oldest.done) set.delete(oldest.value);
  }

  set.add(key);
}

function rememberBoundedMapEntry(
  map: Map<string, string>,
  key: string,
  value: string,
  maxEntries: number,
): void {
  if (map.has(key)) return;

  if (map.size >= maxEntries) {
    const oldest = map.keys().next();

    if (!oldest.done) map.delete(oldest.value);
  }

  map.set(key, value);
}

/**
 * Builds the production `EnginePhotoMirror` host adapter for `DailyIngestion`.
 *
 * Delegates download validation (100 B..4 MB bounded streaming, JPEG/PNG magic
 * bytes, redirect limits), SHA-256 content addressing, and authenticated
 * `/internal/mirrored-photos/:YYYY-MM/:hash` uploads (R2 `DonorPhotos` key
 * `mirrored-photos/YYYY-MM/<hash>`, 150-day lifecycle expiry, public URL
 * `<appOrigin>/api/inventory-photos/m/YYYY-MM/<hash>`) to
 * `createRemoteR2PhotoMirror`, adding bounded in-pass deduplication by
 * `(month, sourceUrl)` and `(month, sha256)` so repeated URLs or identical
 * image bytes within a crawl never waste Worker subrequests or R2 writes.
 *
 * When `downloadTransport` is supplied, upstream image GETs execute through
 * that source's bound transport (US-East HTTP runner for `http` sources,
 * Evomi-proxied container for `proxy` sources) with `binaryBody: true`, while
 * R2 PUT uploads always go directly via `fetchImpl` to `mirrorUrl`.
 */
export function createHostEnginePhotoMirror(
  config: HostEnginePhotoMirrorConfig,
): EnginePhotoMirror {
  const apiOrigin = normalizeMirrorApiOrigin(config.mirrorUrl);
  const internalToken = config.mirrorToken.trim();

  if (internalToken.length === 0) {
    throw new Error("DONOR_PHOTO_MIRROR_TOKEN must be a non-empty string.");
  }

  const trimmedAppOrigin = config.appOrigin?.trim();

  const appOrigin =
    trimmedAppOrigin !== undefined && trimmedAppOrigin.length > 0
      ? trimmedAppOrigin
      : DEFAULT_PHOTO_APP_ORIGIN;

  const uploadFetch: FetchLike = config.fetchImpl ?? globalThis.fetch;

  const downloadFetch: FetchLike =
    config.downloadTransport !== undefined
      ? createTransportPhotoDownloadFetch(
          config.downloadTransport,
          config.timeoutMs ?? ENGINE_LIMITS.photoMirrorTimeoutMs,
        )
      : uploadFetch;

  const uploadPrefix = `${apiOrigin}${MIRRORED_PHOTO_INTERNAL_PREFIX}`;
  const uploadedTargetKeys = new Set<string>();
  const preservedBySourceKey = new Map<string, string>();

  const dedupingFetch: FetchLike = async (input, init) => {
    const url = input instanceof URL ? input.href : input;
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "PUT" && url.startsWith(uploadPrefix)) {
      const targetKey = url.slice(uploadPrefix.length);

      if (uploadedTargetKeys.has(targetKey)) {
        return new Response(null, { status: 204 });
      }

      const response = await uploadFetch(input, init);

      if (response.ok) {
        rememberBoundedSetEntry(uploadedTargetKeys, targetKey, MAX_IN_PASS_PHOTO_CACHE);
      }

      return response;
    }

    return downloadFetch(input, init);
  };

  const remoteMirror = createRemoteR2PhotoMirror({
    apiOrigin,
    internalToken,
    appOrigin,
    fetchImpl: dedupingFetch,
    ...(config.delayFn !== undefined ? { delayFn: config.delayFn } : undefined),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : undefined),
  });

  return {
    preserve: (request, month, options) => {
      const sourceKey = `${month}\0${request.sourceUrl}`;
      const cachedUrl = preservedBySourceKey.get(sourceKey);

      if (cachedUrl !== undefined) {
        return Effect.succeed({
          kind: "preserved" as const,
          imageUrl: cachedUrl,
        });
      }

      return remoteMirror.preserve(request, month, options).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result.kind === "preserved") {
              rememberBoundedMapEntry(
                preservedBySourceKey,
                sourceKey,
                result.imageUrl,
                MAX_IN_PASS_PHOTO_CACHE,
              );
            }
          }),
        ),
      );
    },
  };
}

/**
 * Resolves a host `EnginePhotoMirror` from Worker config, returning `undefined`
 * when photo mirroring is intentionally unconfigured (for example on `pr-*`
 * preview stages where stage isolation strips production R2 credentials).
 */
export function resolveHostEnginePhotoMirror(input: {
  readonly mirrorUrl?: string | undefined;
  readonly mirrorToken?: string | undefined;
  readonly appOrigin?: string | undefined;
  readonly downloadTransport?: TransportAdapter | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly delayFn?: ((ms: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
}): EnginePhotoMirror | undefined {
  const mirrorUrl = input.mirrorUrl?.trim();
  const mirrorToken = input.mirrorToken?.trim();

  if (
    mirrorUrl === undefined ||
    mirrorUrl.length === 0 ||
    mirrorToken === undefined ||
    mirrorToken.length === 0
  ) {
    return undefined;
  }

  return createHostEnginePhotoMirror({
    mirrorUrl,
    mirrorToken,
    appOrigin: input.appOrigin,
    downloadTransport: input.downloadTransport,
    fetchImpl: input.fetchImpl,
    delayFn: input.delayFn,
    timeoutMs: input.timeoutMs,
  });
}

export interface UnifiedEngineChunkRunnerOptions {
  readonly registered: RegisteredEngineSource;
  readonly bucket: HandoffBucket;
  readonly transports: TransportRegistry;
  readonly loadPriorRun: () => Effect.Effect<
    PriorRunSnapshot,
    { readonly message: string; readonly transient?: boolean | undefined }
  >;
  readonly photoMirror?: EnginePhotoMirror | undefined;
  readonly warmContainer?: (() => Effect.Effect<RemoteEngineFetchSendResult>) | undefined;
  readonly containerWarmupTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void>) | undefined;
  readonly recording?: EngineChunkRecordingOptions | undefined;
}

/**
 * Adapts a unified-engine `RegisteredEngineSource` (or any `SourceDefinition`
 * wrapped via `registerEngineSource`) into `DailyIngestion`'s `ChunkRunner`
 * interface so `runSourceDailyIngestion` drives chunk execution, R2 cursor and
 * part persistence, transient cooldowns, per-yard drop guards, and Postgres
 * publication through the existing production pipeline.
 */
export function createUnifiedEngineChunkRunner(
  options: UnifiedEngineChunkRunnerOptions,
): ChunkRunner {
  let cachedPriorRun: PriorRunSnapshot | null = null;

  return {
    runChunk: (request) =>
      Effect.gen(function* () {
        if (request.source !== options.registered.source) {
          return yield* Effect.fail(
            new ChunkRunnerError({
              message: `Unified engine runner for ${options.registered.source} received request for ${request.source}.`,
              transient: false,
            }),
          );
        }

        if (cachedPriorRun === null) {
          cachedPriorRun = yield* options.loadPriorRun().pipe(
            Effect.mapError((err) => {
              const transient = err.transient ?? true;

              return new ChunkRunnerError({
                message: err.message,
                transient,
                ...(transient ? { status: 503 } : undefined),
              });
            }),
          );
        }

        const priorRun = cachedPriorRun;

        const startedAtMs = yield* Clock.currentTimeMillis;

        // Warm the container BEFORE starting runEngineChunk's chunk/page clock so
        // a 20-30s Cloudflare Container cold start never eats the 30s per-page
        // fetch timeout and never holds the yard.
        if (options.warmContainer !== undefined) {
          const warmupTimeoutMs = options.containerWarmupTimeoutMs ?? CONTAINER_WARMUP_TIMEOUT_MS;

          const warmResult = yield* options
            .warmContainer()
            .pipe(Effect.timeoutOption(warmupTimeoutMs));

          const warmupError = Option.isNone(warmResult)
            ? `Ingestion container warmup (/health) timed out after ${warmupTimeoutMs} ms; deferring chunk cleanly.`
            : warmResult.value.status < 200 || warmResult.value.status >= 300
              ? `Ingestion container warmup (/health) returned HTTP ${warmResult.value.status}: ${warmResult.value.text.slice(0, 300)}`
              : null;

          if (warmupError !== null) {
            const warmFinishedAtMs = yield* Clock.currentTimeMillis;
            const warmElapsedMs = Math.max(0, warmFinishedAtMs - startedAtMs);

            return {
              source: request.source,
              status: "paused" as const,
              terminal: false,
              cursor: request.cursor ?? null,
              pagesProcessed: 0,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
              warnings: [warmupError],
              deferral: {
                status: 503,
                retryAfter: String(Math.ceil(CONTAINER_UNAVAILABLE_DEFER_MS / 1_000)),
                elapsedMs: warmElapsedMs,
                kind: "transient" as const,
                message: warmupError,
              },
              retryAfterMs: CONTAINER_UNAVAILABLE_DEFER_MS,
            } satisfies ChunkResponse;
          }
        }

        const hasExistingCursor = request.cursor !== undefined && request.cursor !== null;
        const decodedCursor = decodeEngineHostCursor(request.cursor);

        const priorEnvelope =
          Option.isSome(decodedCursor) &&
          decodedCursor.value.envelope.source === request.source &&
          decodedCursor.value.envelope.day === request.day
            ? toEngineCursorEnvelope(decodedCursor.value.envelope)
            : null;

        // If a same-day legacy checkpoint was resumed after cutting over to the
        // unified engine, tell census-driver.ts to discard legacy staged cars,
        // counters, and diagnostics before absorbing the fresh engine run.
        let restartFlag = hasExistingCursor && priorEnvelope === null;

        let engineRunId = priorEnvelope?.runId ?? request.runId;
        let prevPagesDone = priorEnvelope?.counts.pagesDone ?? 0;

        // SAFETY: ChunkRequest.day is schema-validated as YYYY-MM-DD.
        const engineDay = request.day as EngineIngestionDay;

        let scope: RunKeyScope = {
          source: request.source,
          day: engineDay,
          runId: engineRunId,
        };

        let partStore = createR2EnginePartStore(options.bucket, scope);

        const chunkRecorder =
          request.recording?.enabled === true && request.smoke !== true
            ? createEngineChunkRecorder({
                source: request.source,
                day: request.day,
                runId: request.runId,
                chunkSeq: request.recording.chunkSeq,
                ...(options.recording !== undefined ? options.recording : undefined),
              })
            : null;

        const effectiveTransports =
          chunkRecorder !== null
            ? wrapTransportsWithRecorder(
                options.transports,
                chunkRecorder,
                options.now ?? (() => Date.now()),
              )
            : options.transports;

        const mapEngineError = (err: LimitOverrideError | PartStoreError) => {
          const isTransientPartStore =
            err instanceof PartStoreError && (err.operation === "get" || err.operation === "put");

          return new ChunkRunnerError({
            message: `Unified engine chunk error for ${request.source}: ${err.message}`,
            transient: isTransientPartStore,
            ...(isTransientPartStore ? { status: 503 } : undefined),
          });
        };

        const runAttempt = (
          cursorToResume: EngineCursorEnvelope | null,
          runIdToUse: string,
          storeToUse: R2EnginePartStore,
        ) =>
          options.registered.runChunk({
            day: engineDay,
            runId: runIdToUse,
            cursor: cursorToResume,
            partStore: storeToUse,
            transports: effectiveTransports,
            priorState: priorRun,
            ...(options.photoMirror !== undefined
              ? { photoMirror: options.photoMirror }
              : undefined),
            now: options.now,
            sleep: options.sleep,
          });

        const rawAttempt = runAttempt(priorEnvelope, engineRunId, partStore).pipe(
          Effect.catchIf(
            (err): err is PartStoreError =>
              priorEnvelope !== null &&
              err instanceof PartStoreError &&
              isCorruptOrMissingPartStoreError(err),
            () =>
              Effect.gen(function* () {
                // Saved engine cursor or R2 vehicle part is missing or corrupt
                // (not a transient R2 outage). Clean up the broken run and
                // restart fresh with restart: true instead of looping 503 or
                // losing the day.
                yield* partStore.cleanup();
                restartFlag = true;
                engineRunId = request.runId;
                prevPagesDone = 0;
                scope = {
                  source: request.source,
                  day: engineDay,
                  runId: engineRunId,
                };
                partStore = createR2EnginePartStore(options.bucket, scope);

                return yield* runAttempt(null, engineRunId, partStore);
              }),
          ),
          Effect.mapError(mapEngineError),
        );

        const outcome = yield* chunkRecorder !== null
          ? rawAttempt.pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                  ? Effect.sync(() => {
                      chunkRecorder.release();
                    })
                  : chunkRecorder.flush(options.bucket).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning(
                          "Unexpected unified engine page recording flush failure",
                          {
                            source: request.source,
                            day: request.day,
                            runId: request.runId,
                            chunkSeq: request.recording?.chunkSeq ?? 1,
                            cause: Cause.pretty(cause).slice(0, 300),
                          },
                        ),
                      ),
                      Effect.ensuring(
                        Effect.sync(() => {
                          chunkRecorder.release();
                        }),
                      ),
                      Effect.asVoid,
                    ),
              ),
            )
          : rawAttempt;

        const finishedAtMs = yield* Clock.currentTimeMillis;
        const elapsedMs = Math.max(0, finishedAtMs - startedAtMs);

        return yield* ChunkRunOutcome.$match(outcome, {
          Continue: ({ cursor, diagnostics }): Effect.Effect<ChunkResponse, ChunkRunnerError> =>
            Effect.succeed({
              source: request.source,
              status: "paused" as const,
              terminal: false,
              cursor: encodeEngineHostCursor(cursor),
              pagesProcessed: Math.max(0, cursor.counts.pagesDone - prevPagesDone),
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
              ...(restartFlag ? { restart: true } : undefined),
              ...(diagnostics.warnings.length > 0
                ? { warnings: [...diagnostics.warnings] }
                : undefined),
            }),

          Defer: ({
            cursor,
            deferMs,
            reason,
            httpStatus,
            diagnostics,
          }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
            const boundedDeferMs = Math.max(1, Math.ceil(deferMs));
            const warnings = [...diagnostics.warnings, reason];
            const isRefusal = httpStatus === 403 || httpStatus === 429;

            return Effect.succeed({
              source: request.source,
              status: "paused" as const,
              terminal: false,
              cursor: encodeEngineHostCursor(cursor),
              pagesProcessed: Math.max(0, cursor.counts.pagesDone - prevPagesDone),
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
              warnings,
              ...(restartFlag ? { restart: true } : undefined),
              deferral: {
                status: httpStatus ?? 503,
                retryAfter: String(Math.ceil(boundedDeferMs / 1_000)),
                elapsedMs,
                kind: isRefusal ? ("refusal" as const) : ("transient" as const),
                message: reason,
              },
              retryAfterMs: boundedDeferMs,
            });
          },

          RetryLater: ({
            cursor,
            retryAfterMs,
            reason,
            diagnostics,
          }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
            const boundedRetryMs = Math.max(1, Math.ceil(retryAfterMs));
            const warnings = [...diagnostics.warnings, reason];

            // Intentionally omit `yardIssues` on RetryLater: census-driver.ts
            // carries recorded `disposition: "preserved"` yard issues forward
            // in checkpoint diagnostics and would strip the yard on the next
            // healthy retry pass.
            return Effect.succeed({
              source: request.source,
              status: "paused" as const,
              terminal: false,
              cursor: encodeEngineHostCursor(cursor),
              pagesProcessed: Math.max(0, cursor.counts.pagesDone - prevPagesDone),
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
              warnings,
              ...(restartFlag ? { restart: true } : undefined),
              deferral: {
                status: 503,
                retryAfter: String(Math.ceil(boundedRetryMs / 1_000)),
                elapsedMs,
                kind: "transient" as const,
                message: reason,
              },
              retryAfterMs: boundedRetryMs,
            });
          },

          Failed: ({
            reason,
            outcomes: yardOutcomes,
            diagnostics,
          }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
            const keptOutcomes = yardOutcomes.filter(isKeptYard);
            const yardIssues = toKeptYardIssues(keptOutcomes);

            return partStore.cleanup().pipe(
              Effect.as({
                source: request.source,
                status: "failed" as const,
                terminal: false,
                cursor: null,
                pagesProcessed: 0,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [reason],
                ...(diagnostics.warnings.length > 0
                  ? { warnings: [...diagnostics.warnings] }
                  : undefined),
                ...(yardIssues.length > 0 ? { yardIssues } : undefined),
                failureKind: "transient" as const,
              }),
            );
          },

          Complete: ({
            cursor,
            outcomes: yardOutcomes,
            vehicleParts,
            counts,
            diagnostics,
          }): Effect.Effect<ChunkResponse, ChunkRunnerError> =>
            Effect.gen(function* () {
              const acceptedOutcomes = yardOutcomes.filter(isAcceptedYard);
              const keptOutcomes = yardOutcomes.filter(isKeptYard);
              const yardIssues = toKeptYardIssues(keptOutcomes);

              if (acceptedOutcomes.length === 0) {
                yield* partStore.cleanup();

                return {
                  source: request.source,
                  status: "failed" as const,
                  terminal: false,
                  cursor: null,
                  pagesProcessed: Math.max(0, counts.pagesDone - prevPagesDone),
                  raw: counts.raw,
                  processed: counts.accepted + counts.rejected + counts.duplicates,
                  rejected: counts.rejected,
                  duplicateVehicles: counts.duplicates,
                  vehicles: [],
                  yards: [],
                  observedVins: [],
                  errors: [
                    `Unified engine completed with zero accepted yards for ${request.source}.`,
                  ],
                  ...(diagnostics.warnings.length > 0
                    ? { warnings: [...diagnostics.warnings] }
                    : undefined),
                  ...(yardIssues.length > 0 ? { yardIssues } : undefined),
                  failureKind: "transient" as const,
                } satisfies ChunkResponse;
              }

              const acceptedYardCodes = new Set(acceptedOutcomes.map((o) => o.yard.code));

              const readResult = yield* readAcceptedVehicles(
                partStore,
                vehicleParts,
                acceptedYardCodes,
              ).pipe(
                Effect.map((vehicles) => ({ kind: "ok" as const, vehicles })),
                Effect.catchIf(isCorruptOrMissingPartStoreError, (err) =>
                  partStore.cleanup().pipe(
                    Effect.as({
                      kind: "restart" as const,
                      reason: `Finalized engine vehicle part was missing or corrupt for ${request.source} (${err.message}); restarting cleanly.`,
                    }),
                  ),
                ),
                Effect.mapError((err) => {
                  const isTransientRead = err.operation === "get";

                  return new ChunkRunnerError({
                    message: `Failed to read finalized unified engine vehicle parts for ${request.source}: ${err.message}`,
                    transient: isTransientRead,
                    ...(isTransientRead ? { status: 503 } : undefined),
                  });
                }),
              );

              if (readResult.kind === "restart") {
                return {
                  source: request.source,
                  status: "paused" as const,
                  terminal: false,
                  cursor: null,
                  restart: true,
                  pagesProcessed: 0,
                  raw: 0,
                  processed: 0,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: [],
                  yards: [],
                  observedVins: [],
                  errors: [],
                  warnings: [readResult.reason],
                  deferral: {
                    status: 503,
                    retryAfter: "1",
                    elapsedMs,
                    kind: "transient" as const,
                    message: readResult.reason,
                  },
                  retryAfterMs: 1_000,
                } satisfies ChunkResponse;
              }

              const vehicles = readResult.vehicles;
              const yards = acceptedOutcomes.map((o) => toCensusYard(request.source, o.yard));
              const keptYards = toCensusKeptYards(acceptedOutcomes);

              const observedVins = vehicles.map((v) => ({
                vin: v.vin,
                locationCode: v.locationCode,
              }));

              // Scope duplicate and rejection counters to AcceptedYard outcomes
              // only so a held (KeptYard) yard's duplicates or rows never trip
              // the source-wide 25% duplicate cap for healthy yards.
              const rejected = acceptedOutcomes.reduce((sum, o) => sum + o.rejectedCount, 0);

              const duplicateVehicles = acceptedOutcomes.reduce(
                (sum, o) => sum + o.duplicateCount,
                0,
              );

              const processed = vehicles.length + rejected + duplicateVehicles;
              const raw = keptOutcomes.length === 0 ? Math.max(counts.raw, processed) : processed;

              return {
                source: request.source,
                status: "complete" as const,
                terminal: true,
                cursor: encodeEngineHostCursor(cursor),
                pagesProcessed: Math.max(0, counts.pagesDone - prevPagesDone),
                raw,
                processed,
                rejected,
                duplicateVehicles,
                vehicles: [...vehicles],
                yards,
                observedVins,
                errors: [],
                ...(restartFlag ? { restart: true } : undefined),
                ...(diagnostics.warnings.length > 0
                  ? { warnings: [...diagnostics.warnings] }
                  : undefined),
                ...(yardIssues.length > 0 ? { yardIssues } : undefined),
                ...(keptYards.length > 0 ? { keptYards } : undefined),
              } satisfies ChunkResponse;
            }),
        });
      }),
  };
}
