import { IngestionSource } from "@junkyard-index/inventory/source";
import { RuntimeContext } from "alchemy";
import { Cause, Clock, Effect, Option, Result, Schema, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import {
  canStartAutonomousRunner,
  createCoordinator,
  isSafeR2Key,
  parseAutonomousSources,
  projectSourceDayRollup,
  sanitizeAutonomousSegment,
  sourceOfRunnerKey,
  tenantOfRunnerKey,
  tenantYardCodes,
  WATCHDOG_INTERVAL_MS,
  type ActiveRunLease,
  type AutonomousRunnerKey,
  type AutonomousRunnerState,
  type ContainerCallback,
  type CoordinatorEffect,
  type CoordinatorSnapshot,
  type PublishOutcome,
  type PublishPermit,
  type ScopedStorageGrant,
} from "./autonomous-coordinator.ts";
import type { ProviderReportState } from "./better-stack-providers.ts";
import {
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type TerminalSourceFailure,
} from "./census-driver.ts";
import { ChunkRunnerError, type ChunkRunner } from "./container-client.ts";
import {
  ChunkResponse,
  IngestionDay,
  KernelUsageEvent,
  type IngestionSourceDay,
} from "./contracts.ts";
import { CensusVehicle } from "../publication/contracts.ts";
import {
  kernelUsageMonth,
  readAutorecyclerOrgGeos,
  readCheckpointState,
  readKernelUsageEntries,
  readTerminalCursor,
  readUrgiisCensusSeeds,
  readWeberbrothersDetailCache,
  type HandoffBucket,
  type StreamedPartReadResult,
  type TerminalCursorRecord,
} from "./handoff-store.ts";
import { createRunDiagnosticCollector, type RunDiagnostics } from "./run-diagnostics.ts";
import { METERED_KERNEL_SOURCES, packContextData } from "./source-context.ts";
import { resolveUrgiisKeptYards, wrapUrgiisChunkRunner } from "./urgiis-kept-yards.ts";
import { extractTenantTerminalState, tenantTerminalCursorKey } from "./urgiis-terminal-bridge.ts";

export const DO_META_KEY = "meta:v1";
export const DO_RUNNER_PREFIX = "runner:";
export const MAX_EFFECT_CONCURRENCY = 10;
export const LAUNCH_RETRY_WINDOW_MS = 60_000;
export const DEFAULT_LAUNCH_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 5_000];
const MAX_STORAGE_PUT_BYTES = 32 * 1024 * 1024;
const OCTET = "application/octet-stream";
const TERMINAL = new Set(["IDLE", "PUBLISHED", "HELD_FAILED", "REJECTED"]);

export const onPh = <A, E>(e: Effect.Effect<A, E, RuntimeContext>) =>
  e.pipe(Effect.provide(RuntimeContext.phantom));

export class AutonomousConfigurationError extends Error {
  readonly _tag = "AutonomousConfigurationError";
}

const fallback = <A>(v: A) => Effect.catchCause(() => Effect.succeed(v));

const jsonOpt = <S extends Schema.Top & { readonly DecodingServices: never }>(s: S) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(s));

const decodeVehiclePart = jsonOpt(Schema.Array(CensusVehicle));

export interface PersistedDoMeta extends Omit<CoordinatorSnapshot, "runners"> {
  readonly pendingEffects: readonly CoordinatorEffect[];
  readonly reportedProviders?: ReadonlyArray<readonly [string, ProviderReportState]>;
}

export type PersistedDoValue = PersistedDoMeta | AutonomousRunnerState;

export interface AutonomousDoStorage {
  readonly getMeta: () => Effect.Effect<PersistedDoMeta | undefined>;
  readonly listRunners: () => Effect.Effect<ReadonlyMap<string, AutonomousRunnerState>>;
  readonly putBatch: (entries: Readonly<Record<string, PersistedDoValue>>) => Effect.Effect<void>;
  readonly getAlarm: () => Effect.Effect<number | null>;
  readonly setAlarm: (scheduledTime: number) => Effect.Effect<void>;
}

type BucketObj = {
  readonly body: Stream.Stream<Uint8Array, unknown>;
  readonly text: () => Effect.Effect<string, unknown>;
  readonly httpMetadata?: { readonly contentType?: string };
};

export interface StreamingAutonomousBucket {
  readonly put: <Err = never>(
    key: string,
    value: Stream.Stream<Uint8Array, Err>,
    opts: { contentLength: number; httpMetadata?: { contentType?: string } },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
  readonly get: (key: string) => Effect.Effect<BucketObj | null, unknown, RuntimeContext>;
  readonly delete: (key: string) => Effect.Effect<unknown, unknown, RuntimeContext>;
}

export type AutonomousCreds = Pick<ActiveRunLease, "runnerKey" | "runId" | "leaseToken">;

const opt = Schema.optionalKey;
const decodeChunkPart = jsonOpt(ChunkResponse);

const decodeHttpStatus = Schema.decodeUnknownOption(
  Schema.Struct({ status: Schema.Number, text: opt(Schema.String) }),
);

const decodeCallbackJson = jsonOpt(
  Schema.Struct({
    runnerKey: Schema.NonEmptyString,
    runId: Schema.NonEmptyString,
    leaseToken: Schema.NonEmptyString,
    prog: opt(Schema.Number),
    cp: opt(Schema.NullOr(Schema.String)),
    manifest: opt(Schema.NonEmptyString),
    error: opt(Schema.String),
    retryMs: opt(Schema.Number),
    mode: opt(Schema.Literals(["refusal", "transient"])),
    kernelUsageEvents: opt(Schema.Array(KernelUsageEvent)),
  }),
);

const decodeCheckpointKernelJson = jsonOpt(
  Schema.Struct({
    kernelUsageEvents: opt(Schema.Array(KernelUsageEvent)),
  }),
);

const decodeManifestJson = jsonOpt(
  Schema.Struct({
    version: Schema.Literal(1),
    runnerKey: Schema.NonEmptyString,
    source: IngestionSource,
    day: IngestionDay,
    runId: Schema.NonEmptyString,
    parts: Schema.Array(Schema.NonEmptyString),
    cursor: opt(Schema.Unknown),
    cursorKey: opt(Schema.NonEmptyString),
    checkpointStatePath: opt(Schema.NonEmptyString),
    peakRssBytes: opt(Schema.Natural),
    peakRssMiB: opt(Schema.Finite),
  }),
);

export function decodeAutonomousCallback(
  kind: ContainerCallback["kind"],
  rawJson: string,
): { readonly creds: AutonomousCreds; readonly cb: ContainerCallback } | null {
  const parsed = decodeCallbackJson(rawJson);

  if (Option.isNone(parsed)) return null;

  const b = parsed.value;
  const rk = parseAutonomousSources(b.runnerKey)[0];

  if (!rk) return null;

  const creds: AutonomousCreds = { runnerKey: rk, runId: b.runId, leaseToken: b.leaseToken };
  const cp = b.cp ?? null;

  const usage =
    b.kernelUsageEvents && b.kernelUsageEvents.length > 0
      ? { kernelUsageEvents: b.kernelUsageEvents }
      : {};

  switch (kind) {
    case "heartbeat":
      return { creds, cb: { kind, prog: b.prog ?? 0, cp } };
    case "complete":
      return b.manifest ? { creds, cb: { kind, manifest: b.manifest } } : null;
    case "failed":
      return { creds, cb: { kind, error: b.error ?? "failed", cp, ...usage } };
    case "cooldown":
      return {
        creds,
        cb: { kind, retryMs: b.retryMs ?? 60_000, mode: b.mode ?? "refusal", cp, ...usage },
      };
    case "interrupted_deploy":
      return { creds, cb: { kind, cp, ...usage } };
  }
}

export function buildPerRunnerDoEntries(
  { runners, ...rest }: CoordinatorSnapshot,
  pendingEffects: readonly CoordinatorEffect[],
  previous?: ReadonlyMap<AutonomousRunnerKey, AutonomousRunnerState>,
  reportedProviders?: ReadonlyArray<readonly [string, ProviderReportState]>,
): Readonly<Record<string, PersistedDoValue>> {
  const pairs: Array<readonly [string, PersistedDoValue]> = [
    [
      DO_META_KEY,
      {
        ...rest,
        pendingTriggers: rest.pendingTriggers ?? [],
        pendingEffects,
        ...(reportedProviders && reportedProviders.length > 0 ? { reportedProviders } : undefined),
      },
    ],
  ];

  for (const [k, st] of runners)
    if (previous?.get(k) !== st) pairs.push([`${DO_RUNNER_PREFIX}${k}`, st]);

  return Object.fromEntries(pairs);
}

export const queryAutonomousCommittedRunIds = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    run_id: string;
  }>`SELECT run_id FROM inventory.source_census WHERE receipt IS NOT NULL AND day >= CURRENT_DATE - 2`;

  return new Set(rows.map((r) => r.run_id));
});

const readBucketText = (bucket: StreamingAutonomousBucket, key: string) =>
  onPh(bucket.get(key).pipe(Effect.flatMap((o) => (o ? o.text() : Effect.succeed(null))))).pipe(
    fallback(null),
  );

type Day = typeof IngestionDay.Type;

type Coord = ReturnType<typeof createCoordinator>;

const effectKey = (e: CoordinatorEffect) => {
  if (e.tag === "StartContainer") return `SC:${e.lease.runId}`;

  if (e.tag === "StartPublish") return `SP:${e.permit.runId}`;

  if (e.tag === "NotifyFailureThreshold") return `NFT:${e.key}:${e.day}`;

  return `${e.tag}:${e.runId}`;
};

const dedupEffects = (list: readonly CoordinatorEffect[]) => [
  ...new Map(list.map((e) => [effectKey(e), e])).values(),
];

function nextAutonomousAlarmAt(
  snap: CoordinatorSnapshot,
  pendingEffects: readonly CoordinatorEffect[],
  nowMs: number,
  deferImmediate = false,
): number | null {
  if (pendingEffects.length > 0) return deferImmediate ? nowMs + WATCHDOG_INTERVAL_MS : nowMs;

  const drainUntil = snap.drainUntil !== null && nowMs < snap.drainUntil ? snap.drainUntil : null;
  const due = drainUntil !== null ? [drainUntil] : [];

  for (const [, r] of snap.runners) {
    if (r.tag === "COOLDOWN")
      due.push(
        r.retryAt <= nowMs
          ? nowMs + WATCHDOG_INTERVAL_MS
          : Math.max(drainUntil ?? nowMs, r.retryAt),
      );
    else if (r.tag === "PUBLISH_QUEUED" && r.retryAt !== undefined)
      due.push(r.retryAt > nowMs ? r.retryAt : nowMs + WATCHDOG_INTERVAL_MS);
    else if (!TERMINAL.has(r.tag)) due.push(nowMs + WATCHDOG_INTERVAL_MS);
  }

  return due.length === 0 ? null : Math.min(...due);
}

export const triggerDueAutonomousRunners = Effect.fnUntraced(function* (
  autoRunners: readonly AutonomousRunnerKey[],
  day: Day,
  listSourceDays: (d: Day) => Effect.Effect<readonly IngestionSourceDay[], unknown>,
  trigger: (keys: readonly AutonomousRunnerKey[], d: Day) => Effect.Effect<unknown, unknown>,
  readPausedSources?: (nowMs: number) => Effect.Effect<ReadonlySet<string>, unknown>,
) {
  if (autoRunners.length === 0) return { skipped: false as const, due: 0 };

  const days = yield* listSourceDays(day).pipe(Effect.result);

  if (Result.isFailure(days)) {
    yield* Effect.logError("Skipping autonomous trigger tick: listSourceDays failed", {
      day,
      error: String(days.failure),
    });

    return { skipped: true as const, due: 0 };
  }

  let paused: ReadonlySet<string> = new Set();

  if (readPausedSources) {
    const nowMs = yield* Clock.currentTimeMillis;
    const pausedRes = yield* readPausedSources(nowMs).pipe(Effect.result);

    if (Result.isFailure(pausedRes)) {
      yield* Effect.logError("Skipping autonomous trigger tick: readPausedSources failed", {
        day,
        error: String(pausedRes.failure),
      });

      return { skipped: true as const, due: 0 };
    }

    paused = pausedRes.success;
  }

  const due = autoRunners.filter(
    (k) =>
      !paused.has(sourceOfRunnerKey(k)) &&
      canStartAutonomousRunner(k, day, autoRunners, days.success).allowed,
  );

  if (due.length > 0) yield* trigger(due, day).pipe(Effect.ignore);

  return { skipped: false as const, due: due.length };
});

const toAck = (r: ReturnType<Coord["publishResult"]>) =>
  [
    r.ok
      ? ({ ok: true, status: 200 } as const)
      : ({ ok: false, status: r.status, reason: r.reason } as const),
    r.ok ? r.effects : [],
  ] as const;

export function createAutonomousDoRuntime(deps: {
  readonly storage: AutonomousDoStorage;
  readonly bucket?: StreamingAutonomousBucket;
  readonly kernelUsageStore?: {
    readonly merge: (
      source: IngestionSource,
      month: string,
      events: readonly KernelUsageEvent[],
    ) => Effect.Effect<void, unknown>;
  };
  readonly leaseFactory?: Parameters<typeof createCoordinator>[1];
  readonly now: () => Effect.Effect<number>;
  readonly utcDay: (ms: number) => Day;
  readonly enabledRunners: () => readonly AutonomousRunnerKey[];
  readonly listLegacyDays?: (day: Day) => Effect.Effect<readonly IngestionSourceDay[], unknown>;
  readonly readPausedSources?: (nowMs: number) => Effect.Effect<ReadonlySet<string>, unknown>;
  readonly queryCommittedRunIds: () => Effect.Effect<ReadonlySet<string>, unknown>;
  readonly dispatchEffect: (effect: CoordinatorEffect) => Effect.Effect<unknown, unknown>;
  readonly reportProvider: (
    source: IngestionSource,
    state: ProviderReportState,
  ) => Effect.Effect<void>;
  readonly onFailureThreshold?: (failure: TerminalSourceFailure) => Effect.Effect<void, unknown>;
  readonly launchRetryWindowMs?: number;
  readonly launchRetryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Effect.Effect<void>;
}) {
  const lock = Semaphore.makeUnsafe(1);
  let coord: Coord | null = null;
  let lastSaved = new Map<AutonomousRunnerKey, AutonomousRunnerState>();
  let pendingFx: CoordinatorEffect[] = [];
  const inFlightFx = new Set<string>();
  let localPublishing = false;
  const reported = new Map<string, ProviderReportState>();
  const pendingDays = new Map<Day, readonly IngestionSourceDay[]>();
  let pausedSources: ReadonlySet<string> = new Set();
  let pauseReadFailed = false;

  const refreshPaused = (ms: number) => {
    if (!deps.readPausedSources) {
      pausedSources = new Set();
      pauseReadFailed = false;

      return Effect.void;
    }

    return deps.readPausedSources(ms).pipe(
      Effect.result,
      Effect.tap((res) => {
        if (Result.isSuccess(res)) {
          pausedSources = res.success;
          pauseReadFailed = false;

          return Effect.void;
        }

        pauseReadFailed = true;

        return Effect.logError("Failing closed on autonomous launches: readPausedSources failed", {
          error: String(res.failure),
        });
      }),
      Effect.asVoid,
    );
  };

  const refreshPending = (entries?: ReadonlyArray<readonly [AutonomousRunnerKey, Day]>) => {
    pendingDays.clear();

    return Effect.forEach(new Set((entries ?? []).map(([, d]) => d)), (d) =>
      (deps.listLegacyDays?.(d) ?? Effect.succeed([])).pipe(
        Effect.tap((ds) => Effect.sync(() => pendingDays.set(d, ds))),
        Effect.ignore,
      ),
    );
  };

  const hydrate = (ms: number) =>
    Effect.gen(function* () {
      if (coord !== null) return coord;

      const [meta, raw] = yield* Effect.all([deps.storage.getMeta(), deps.storage.listRunners()]);

      const runners = [...raw.entries()].flatMap(([k, st]) => {
        const rk = parseAutonomousSources(k.replace(/^runner:/u, ""))[0];

        return rk ? ([[rk, st]] as const) : [];
      });

      const c = (coord = createCoordinator(
        meta?.day ?? deps.utcDay(ms),
        deps.leaseFactory,
        meta ? { ...meta, runners } : undefined,
        (k, d) => {
          const ds = pendingDays.get(d);

          return Boolean(ds && canStartAutonomousRunner(k, d, deps.enabledRunners(), ds).allowed);
        },
        (k) => deps.enabledRunners().includes(k),
        (k) => pausedSources.has(sourceOfRunnerKey(k)),
        () => pauseReadFailed,
      ));

      lastSaved = new Map(runners);
      reported.clear();

      for (const [k, st] of meta?.reportedProviders ?? []) reported.set(k, st);

      if (meta?.activePublish) yield* refreshPending(meta.pendingTriggers);

      const rec = meta?.activePublish
        ? c.recoverAfterRestart(
            ms,
            yield* deps.queryCommittedRunIds().pipe(fallback(new Set<string>())),
          ).effects
        : [];

      const live = (meta?.pendingEffects ?? []).filter((p) => {
        if (p.tag === "StartPublish") return c.state().activePublish?.runId === p.permit.runId;

        if (p.tag !== "StartContainer") return true;

        const r = c.runners.get(p.lease.runnerKey);

        return (
          deps.enabledRunners().includes(p.lease.runnerKey) &&
          !pausedSources.has(sourceOfRunnerKey(p.lease.runnerKey)) &&
          r?.tag === "RUNNING" &&
          r.lease.runId === p.lease.runId
        );
      });

      pendingFx = dedupEffects([...rec, ...live]);

      return c;
    });

  const collectReports = (c: Coord) => {
    const expected = deps.enabledRunners();
    const out: Array<readonly [IngestionSource, ProviderReportState]> = [];
    const activeDays = new Set<string>([c.day]);

    for (const [, r] of c.runners) {
      if (r.tag !== "IDLE") activeDays.add(r.day);
    }

    for (const src of new Set(expected.map(sourceOfRunnerKey))) {
      const days = new Set<Day>([c.day]);

      for (const rk of expected) {
        if (sourceOfRunnerKey(rk) !== src) continue;

        const r = c.runners.get(rk);

        if (r && r.tag !== "IDLE") days.add(r.day);
      }

      for (const d of days) {
        const { betterStackState: bs } = projectSourceDayRollup(src, expected, c.runners, d);
        const key = `${src}:${d}`;

        if (bs === "pending" || reported.get(key) === bs) continue;

        reported.set(key, bs);
        out.push([src, bs] as const);
      }
    }

    if (reported.size > 200) {
      for (const key of reported.keys()) {
        const dayPart = key.slice(key.lastIndexOf(":") + 1);

        if (!activeDays.has(dayPart)) reported.delete(key);
      }
    }

    return out;
  };

  const commitState = (
    c: Coord,
    ms: number,
    alarmMode: "skip" | "guard" | "replace",
    alarmFx: readonly CoordinatorEffect[] = pendingFx,
  ) =>
    Effect.gen(function* () {
      const snap = c.snapshot();

      const pairs = Object.entries(
        buildPerRunnerDoEntries(snap, pendingFx, lastSaved, [...reported.entries()]),
      );

      for (let i = 0; i < pairs.length; i += 128)
        yield* deps.storage.putBatch(Object.fromEntries(pairs.slice(i, i + 128)));

      lastSaved = new Map(snap.runners);

      if (alarmMode === "skip") return;

      const target = nextAutonomousAlarmAt(snap, alarmFx, ms, pauseReadFailed);

      if (target === null) return;

      const existing = alarmMode === "replace" ? null : yield* deps.storage.getAlarm();

      if (existing === null || target < existing) yield* deps.storage.setAlarm(target);
    });

  const pickNonPub = (
    mode: "read" | "defer" | "inline" | "alarm",
    combined: readonly CoordinatorEffect[],
    fx: readonly CoordinatorEffect[],
  ) => {
    if (mode === "defer" || mode === "read") return [];

    const pool =
      mode === "alarm"
        ? combined
        : [
            ...pendingFx.filter(
              (e) => e.tag === "DestroyContainer" || e.tag === "MergeKernelUsage",
            ),
            ...fx,
          ];

    return dedupEffects(pool).filter(
      (e) =>
        e.tag !== "StartPublish" &&
        !inFlightFx.has(effectKey(e)) &&
        (e.tag !== "StartContainer" ||
          (!pauseReadFailed &&
            !pausedSources.has(sourceOfRunnerKey(e.lease.runnerKey)) &&
            !pendingFx.some(
              (p) =>
                p.tag === "DestroyContainer" &&
                p.key === e.lease.runnerKey &&
                inFlightFx.has(effectKey(p)),
            ))),
    );
  };

  const dispatchStart = (eff: Extract<CoordinatorEffect, { tag: "StartContainer" }>) =>
    Effect.gen(function* () {
      const startedAt = yield* deps.now();
      const delays = deps.launchRetryDelaysMs ?? DEFAULT_LAUNCH_RETRY_DELAYS_MS;

      for (let attempt = 1; ; attempt += 1) {
        const cur = coord?.runners.get(eff.lease.runnerKey);

        if (
          cur?.tag !== "RUNNING" ||
          cur.lease.runId !== eff.lease.runId ||
          pauseReadFailed ||
          pausedSources.has(sourceOfRunnerKey(eff.lease.runnerKey))
        )
          return;

        const err = yield* deps.dispatchEffect(eff).pipe(
          Effect.matchCause({
            onFailure: (c) => {
              const sq = Cause.squash(c);

              return {
                status: undefined,
                reason: Cause.pretty(c).slice(0, 300),
                permanent: sq instanceof AutonomousConfigurationError,
              };
            },
            onSuccess: (v) => {
              const h = decodeHttpStatus(v);

              return Option.isSome(h) && (h.value.status < 200 || h.value.status >= 300)
                ? {
                    status: h.value.status,
                    reason: (h.value.text ?? "").slice(0, 300),
                    permanent: false,
                  }
                : null;
            },
          }),
        );

        if (err === null) return;

        const elapsedMs = Math.max(0, (yield* deps.now()) - startedAt);
        const remainingMs = (deps.launchRetryWindowMs ?? LAUNCH_RETRY_WINDOW_MS) - elapsedMs;
        const retrying = !err.permanent && remainingMs > 0 && attempt < 20;

        yield* Effect.logWarning("Autonomous container startRun failed", {
          runnerKey: eff.lease.runnerKey,
          runId: eff.lease.runId,
          attempt,
          status: err.status,
          reason: err.reason,
          elapsedMs,
          retrying,
        });

        if (!retrying) return;

        const waitMs = Math.min(
          Math.max(1, delays[Math.min(attempt - 1, delays.length - 1)] ?? 5_000),
          remainingMs,
        );

        yield* deps.sleep ? deps.sleep(waitMs) : Effect.sleep(waitMs);
      }
    });

  const dispatchMergeKernelUsage = (
    eff: Extract<CoordinatorEffect, { readonly tag: "MergeKernelUsage" }>,
  ) =>
    Effect.gen(function* () {
      const store = deps.kernelUsageStore;
      const source = sourceOfRunnerKey(eff.key);

      if (!store || !METERED_KERNEL_SOURCES.has(source)) return;

      const byId = new Map<string, KernelUsageEvent>();

      const addEvents = (events: readonly KernelUsageEvent[] | undefined) => {
        for (const event of events ?? []) {
          if (event.source !== source) continue;

          const prior = byId.get(event.id);
          byId.set(
            event.id,
            prior ? { ...prior, ...event, endedAt: event.endedAt ?? prior.endedAt } : event,
          );
        }
      };

      if (deps.bucket) {
        const rawCp = yield* readBucketText(
          deps.bucket,
          `progress/v2/${eff.day}/${eff.key}/checkpoint.json`,
        );

        const parsedCp = rawCp ? decodeCheckpointKernelJson(rawCp) : Option.none();

        if (Option.isSome(parsedCp)) addEvents(parsedCp.value.kernelUsageEvents);
      }

      addEvents(eff.events);

      if (byId.size === 0) return;

      const byMonth = new Map<string, KernelUsageEvent[]>();

      for (const event of byId.values()) {
        const month = kernelUsageMonth(event.startedAt);
        const list = byMonth.get(month) ?? [];
        list.push(event);
        byMonth.set(month, list);
      }

      for (const [month, events] of byMonth) {
        yield* store.merge(source, month, events).pipe(
          Effect.tapCause((c) =>
            Effect.logWarning("Failed to merge autonomous Kernel usage ledger", {
              runnerKey: eff.key,
              runId: eff.runId,
              source,
              month,
              cause: Cause.pretty(c).slice(0, 300),
            }),
          ),
          Effect.ignore,
        );
      }
    });

  const dispatchLive = (eff: CoordinatorEffect) => {
    if (eff.tag === "StartContainer") return dispatchStart(eff);

    if (eff.tag === "MergeKernelUsage") return dispatchMergeKernelUsage(eff);

    if (eff.tag === "NotifyFailureThreshold") {
      return deps.onFailureThreshold
        ? deps
            .onFailureThreshold({
              source: sourceOfRunnerKey(eff.key),
              day: eff.day,
              status: "held",
              failedAttempts: eff.failedAttempts,
              error: eff.error.slice(0, 500),
            })
            .pipe(
              Effect.tapCause((c) =>
                Effect.logWarning("Autonomous failure threshold webhook failed", {
                  runnerKey: eff.key,
                  day: eff.day,
                  cause: Cause.pretty(c).slice(0, 300),
                }),
              ),
              Effect.ignore,
            )
        : Effect.void;
    }

    return deps.dispatchEffect(eff).pipe(
      Effect.tapCause((c) =>
        Effect.logWarning("Autonomous coordinator effect failed", {
          tag: eff.tag,
          key: effectKey(eff),
          cause: Cause.pretty(c).slice(0, 300),
        }),
      ),
      Effect.ignore,
    );
  };

  const execute = <A>(
    mode: "read" | "defer" | "inline" | "alarm",
    fn: (c: Coord, ms: number) => Effect.Effect<readonly [A, readonly CoordinatorEffect[]]>,
    needPauseRefresh = mode === "inline" || mode === "alarm",
  ) =>
    Effect.gen(function* () {
      const out = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const ms = yield* deps.now();

          if (needPauseRefresh) yield* refreshPaused(ms);

          const c = yield* hydrate(ms);
          yield* refreshPending(c.state().pendingTriggers);
          const [value, fx] = yield* fn(c, ms);

          if (mode === "read" && pendingFx.length === 0) return { skip: true as const, value };

          const combined = dedupEffects([...pendingFx, ...fx]).filter(
            (e) =>
              e.tag !== "StartContainer" ||
              !pausedSources.has(sourceOfRunnerKey(e.lease.runnerKey)),
          );

          const nonPub = pickNonPub(mode, combined, fx);

          for (const e of nonPub) inFlightFx.add(effectKey(e));

          const onePub =
            mode === "alarm" && !localPublishing
              ? (combined.find((e) => e.tag === "StartPublish") ?? null)
              : null;

          if (onePub !== null) localPublishing = true;

          pendingFx = combined.filter((e) => e !== onePub);

          const reports = nonPub.length > 0 || mode === "alarm" ? [] : collectReports(c);

          yield* commitState(
            c,
            ms,
            mode === "alarm" ? "skip" : "guard",
            pendingFx.filter((e) => !inFlightFx.has(effectKey(e))),
          );

          return {
            skip: false as const,
            value,
            nonPub,
            onePub,
            reports,
          };
        }),
      );

      if (out.skip) return out.value;

      yield* Effect.ensuring(
        Effect.gen(function* () {
          for (const beforeStart of [true, false])
            yield* Effect.forEach(
              out.nonPub.filter(
                (e) =>
                  (e.tag === "DestroyContainer" || e.tag === "MergeKernelUsage") === beforeStart,
              ),
              dispatchLive,
              { concurrency: MAX_EFFECT_CONCURRENCY },
            );

          if (out.onePub !== null) yield* dispatchLive(out.onePub);
        }),
        Effect.sync(() => {
          for (const e of out.nonPub) inFlightFx.delete(effectKey(e));

          if (out.onePub !== null) localPublishing = false;
        }),
      );

      const reports =
        out.nonPub.length > 0 || mode === "alarm"
          ? yield* lock.withPermits(1)(
              Effect.gen(function* () {
                if (coord === null) return [];

                const done = new Set(out.nonPub.map(effectKey));
                pendingFx = pendingFx.filter((e) => !done.has(effectKey(e)));
                const collected = collectReports(coord);
                yield* commitState(
                  coord,
                  yield* deps.now(),
                  mode === "alarm" ? "replace" : "guard",
                );

                return collected;
              }),
            )
          : out.reports;

      for (const [s, st] of reports) yield* deps.reportProvider(s, st).pipe(Effect.ignore);

      return out.value;
    });

  const run = <A>(
    mode: "read" | "defer" | "inline",
    fn: (c: Coord, ms: number) => readonly [A, readonly CoordinatorEffect[]],
    needPauseRefresh?: boolean,
  ) => execute(mode, (c, ms) => Effect.succeed(fn(c, ms)), needPauseRefresh);

  const drainRes = <T>(r: { drainUntil: T; effects: readonly CoordinatorEffect[] }) =>
    [{ drainUntil: r.drainUntil }, r.effects] as const;

  return {
    trigger: (keys: readonly AutonomousRunnerKey[], day?: Day, republish = false) =>
      execute("inline", (c, ms) =>
        Effect.gen(function* () {
          const d = day ?? deps.utcDay(ms);
          const enabled = deps.enabledRunners();
          let allowedKeys = keys;

          if (deps.listLegacyDays) {
            const legacyDays = yield* deps.listLegacyDays(d).pipe(Effect.result);

            if (Result.isFailure(legacyDays)) {
              yield* Effect.logError(
                "Failing closed on autonomous trigger: listLegacyDays failed",
                { day: d, error: String(legacyDays.failure) },
              );

              const noneStarted: AutonomousRunnerKey[] = [];

              return [{ day: c.day, started: noneStarted }, []] as const;
            }

            allowedKeys = keys.filter(
              (k) => canStartAutonomousRunner(k, d, enabled, legacyDays.success).allowed,
            );
          }

          const fx: CoordinatorEffect[] = [];

          const started = allowedKeys.filter((k) => {
            const r = c.trigger(k, ms, d, republish);

            if (r.ok) fx.push(...r.effects);

            return r.ok;
          });

          return [{ day: c.day, started }, fx] as const;
        }),
      ),
    callback: (creds: AutonomousCreds, cb: ContainerCallback) =>
      run("defer", (c, ms) => toAck(c.handleCallback(creds, cb, ms)), cb.kind !== "heartbeat"),
    publishResult: (permit: PublishPermit, outcome: PublishOutcome) =>
      run("defer", (c, ms) => toAck(c.publishResult(permit, outcome, ms)), true),
    setDrain: (ttlMs?: number) => run("inline", (c, ms) => drainRes(c.setDrain(ms, ttlMs))),
    clearDrain: () => run("inline", (c, ms) => drainRes(c.clearDrain(ms))),
    authorizeR2: (...args: Parameters<Coord["authorizeR2"]>) =>
      run("read", (c) => [c.authorizeR2(...args), []]),
    alarm: () =>
      execute("alarm", (c, ms) =>
        Effect.gen(function* () {
          c.advanceDay(deps.utcDay(ms));
          const manifests = new Map<AutonomousRunnerKey, { runId: string; manifest: string }>();

          for (const [k, r] of c.runners) {
            if (!deps.bucket || r.tag !== "RUNNING") continue;

            const key = `progress/v2/${r.lease.day}/${k}/complete-${sanitizeAutonomousSegment(r.lease.runId)}.json`;

            if ((yield* onPh(deps.bucket.get(key)).pipe(fallback(null))) !== null)
              manifests.set(k, { runId: r.lease.runId, manifest: key });
          }

          const committed =
            c.state().activePublish && !localPublishing
              ? yield* deps.queryCommittedRunIds().pipe(fallback(new Set<string>()))
              : undefined;

          return [undefined, c.watchdogTick(ms, manifests, committed).effects] as const;
        }),
      ),
    status: () => run("read", (c) => [c.snapshot(), []]),
  };
}

const catchNonInterrupt = <A>(onCause: (c: Cause.Cause<unknown>) => A) =>
  Effect.catchCause((c: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(c) ? Effect.interrupt : Effect.succeed(onCause(c)),
  );

function createAutonomousPublishPartStore(
  bucket: StreamingAutonomousBucket,
): ProgressCheckpointStore {
  return {
    load: () => Effect.succeed({ status: "missing" }),
    save: () => Effect.succeed(true),
    clear: (_day, _source, options) =>
      Effect.forEach(options?.extraPartKeys ?? [], (k) =>
        onPh(bucket.delete(k)).pipe(Effect.ignore),
      ).pipe(Effect.asVoid),
    writePart: (key, vehicles) => {
      const bytes = new TextEncoder().encode(JSON.stringify(vehicles));

      return onPh(
        bucket.put(key, Stream.make(bytes), {
          contentLength: bytes.byteLength,
          httpMetadata: { contentType: "application/json" },
        }),
      ).pipe(Effect.asVoid);
    },
    readPart: (key) =>
      onPh(bucket.get(key).pipe(Effect.flatMap((o) => (o ? o.text() : Effect.succeed(null))))).pipe(
        Effect.map((text): StreamedPartReadResult => {
          if (text === null) return { status: "missing" };

          const decoded = decodeVehiclePart(text);

          return Option.isSome(decoded)
            ? { status: "found", vehicles: decoded.value }
            : { status: "corrupt", reason: `Invalid streamed vehicle part ${key}.` };
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed<StreamedPartReadResult>({
                status: "read_error",
                message: Cause.pretty(cause).slice(0, 500),
              }),
        ),
      ),
    deleteParts: (keys) =>
      Effect.forEach(keys, (k) => onPh(bucket.delete(k)).pipe(Effect.ignore)).pipe(Effect.asVoid),
  };
}

export const publishAutonomousManifest = (
  params: Omit<
    Parameters<typeof runSourceDailyIngestion>[0],
    | "source"
    | "day"
    | "runId"
    | "runner"
    | "maxChunks"
    | "republish"
    | "progressStore"
    | "publishDayGraceDays"
    | "planStartedAt"
    | "deferLargePublish"
    | "scopedYardCodes"
    | "autonomousClaim"
  > & { readonly permit: PublishPermit; readonly bucket: StreamingAutonomousBucket },
): Effect.Effect<PublishOutcome, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const { permit, bucket, ...driverHooks } = params;
    const { runnerKey, runId, manifest: manifestKey } = permit;

    if ((yield* queryAutonomousCommittedRunIds().pipe(fallback(new Set<string>()))).has(runId))
      return { kind: "published" as const, accepted: 0 };

    const raw = yield* readBucketText(bucket, manifestKey);

    if (raw === null)
      return { kind: "held_failed" as const, error: `Manifest ${manifestKey} not found.` };

    const parsed = decodeManifestJson(raw);
    const source = sourceOfRunnerKey(runnerKey);
    const safeRun = sanitizeAutonomousSegment(runId);

    const manifestValid =
      Option.isSome(parsed) &&
      parsed.value.runnerKey === runnerKey &&
      parsed.value.runId === runId &&
      parsed.value.source === source &&
      (permit.day === undefined || parsed.value.day === permit.day) &&
      parsed.value.parts.length > 0 &&
      isSafeR2Key(manifestKey) &&
      manifestKey === `progress/v2/${parsed.value.day}/${runnerKey}/complete-${safeRun}.json` &&
      parsed.value.parts.every(
        (pk) =>
          isSafeR2Key(pk) && pk.startsWith(`progress/v2/${parsed.value.day}/${runnerKey}/parts/`),
      ) &&
      (parsed.value.cursorKey === undefined ||
        (isSafeR2Key(parsed.value.cursorKey) &&
          parsed.value.cursorKey.startsWith(
            `progress/v2/${parsed.value.day}/${runnerKey}/parts/${safeRun}-`,
          ))) &&
      (parsed.value.checkpointStatePath === undefined ||
        (isSafeR2Key(parsed.value.checkpointStatePath) &&
          (parsed.value.checkpointStatePath.startsWith(
            `terminal-checkpoint-state/v1/${runnerKey}/`,
          ) ||
            parsed.value.checkpointStatePath.startsWith(
              `checkpoint-state/v1/${parsed.value.day}/${runnerKey}/`,
            ))));

    if (!manifestValid)
      return { kind: "rejected" as const, error: `Invalid manifest ${manifestKey}.` };

    const manifest = parsed.value;
    const rawCur = manifest.cursorKey ? yield* readBucketText(bucket, manifest.cursorKey) : null;

    const terminalCursor = Option.getOrElse(
      rawCur ? jsonOpt(Schema.Unknown)(rawCur) : Option.none(),
      () => manifest.cursor ?? null,
    );

    let partIndex = 0;

    const failPart = (message: string, transient: boolean) =>
      new ChunkRunnerError({ message, transient });

    const baseRunner: ChunkRunner = {
      runChunk: () =>
        Effect.gen(function* () {
          const idx = partIndex++;
          const partKey = manifest.parts[idx];
          const rawPart = partKey ? yield* readBucketText(bucket, partKey) : null;

          if (!partKey || rawPart === null)
            return yield* failPart(`Missing R2 part ${partKey ?? String(idx)}.`, true);

          const decoded = decodeChunkPart(rawPart);

          if (Option.isNone(decoded)) return yield* failPart(`Corrupt R2 part ${partKey}.`, false);

          const isLast = idx === manifest.parts.length - 1;

          return {
            ...decoded.value,
            source,
            status: isLast ? "complete" : "paused",
            terminal: isLast,
            cursor: isLast ? terminalCursor : { part: idx },
            ...(isLast && manifest.checkpointStatePath
              ? { checkpointStatePath: manifest.checkpointStatePath }
              : undefined),
          };
        }),
    };

    const sql = yield* SqlClient.SqlClient;

    const runner =
      source === "urgiis"
        ? wrapUrgiisChunkRunner(baseRunner, (specs) =>
            resolveUrgiisKeptYards(specs).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
          )
        : baseRunner;

    const tenant = tenantOfRunnerKey(runnerKey);
    const emitDiag = driverHooks.onDiagnostics;

    const b = manifest.peakRssBytes;

    const rss =
      b === undefined
        ? undefined
        : {
            peakRssBytes: b,
            peakRssMiB: manifest.peakRssMiB ?? Math.round((b / 1_048_576) * 10) / 10,
          };

    let wroteDiag = false;

    const out = yield* runSourceDailyIngestion({
      ...driverHooks,
      ...(emitDiag
        ? {
            onDiagnostics: (d: RunDiagnostics) => {
              wroteDiag = true;

              return emitDiag(rss ? { ...d, ...rss } : d);
            },
          }
        : undefined),
      ...(tenant
        ? {
            onTerminalCursor: (rec: TerminalCursorRecord) => {
              const b = new TextEncoder().encode(JSON.stringify(rec));

              return onPh(
                bucket.put(tenantTerminalCursorKey(tenant), Stream.make(b), {
                  contentLength: b.byteLength,
                  httpMetadata: { contentType: "application/json" },
                }),
              ).pipe(Effect.as(true), fallback(false));
            },
          }
        : undefined),
      source,
      day: manifest.day,
      runId,
      runner,
      maxChunks: manifest.parts.length + 1,
      republish: Boolean(permit.republish) || tenant !== null,
      progressStore: createAutonomousPublishPartStore(bucket),
      deferLargePublish: false,
      ...(permit.planStartedAt !== undefined ? { planStartedAt: permit.planStartedAt } : undefined),
      ...(tenant !== null ? { scopedYardCodes: tenantYardCodes(tenant) } : undefined),
      publishDayGraceDays: Math.max(1, driverHooks.resumeDays ?? (source === "urgiis" ? 2 : 1)),
      autonomousClaim: {
        kind: tenant !== null ? "tenant" : "single",
        isRetry: (permit.attempt ?? 1) > 1,
      },
    });

    if (!wroteDiag && emitDiag && rss)
      yield* emitDiag({
        ...createRunDiagnosticCollector().finalize({
          source,
          day: manifest.day,
          runId,
          recordedAt: yield* Clock.currentTimeMillis,
          outcome: out.status === "rejected" || out.status === "held" ? out.status : "published",
        }),
        ...rss,
      }).pipe(Effect.ignore);

    if (out.status === "published") return { kind: "published" as const, accepted: out.accepted };

    if (out.status === "already_published") return { kind: "published" as const, accepted: 0 };

    if (out.status === "paused_source")
      return { kind: "paused" as const, error: `Source ${source} is paused.` };

    return out.status === "rejected"
      ? { kind: "rejected" as const, error: out.error }
      : {
          kind: "held_failed" as const,
          error: out.status === "held" ? out.error : `Publish ended as ${out.status}.`,
        };
  }).pipe(
    catchNonInterrupt((c): PublishOutcome => ({
      kind: "held_failed",
      error: Cause.pretty(c).slice(0, 500),
    })),
  );

const CB_ROUTES = new Map<string, ContainerCallback["kind"]>([
  ["/internal/run/heartbeat", "heartbeat"],
  ["/internal/run/complete", "complete"],
  ["/internal/run/failed", "failed"],
  ["/internal/run/cooldown", "cooldown"],
  ["/internal/run/interrupted", "interrupted_deploy"],
]);

export const parseAutonomousCallbackPath = (pathname: string) => CB_ROUTES.get(pathname) ?? null;

export const handleAutonomousStorageProxy = <Err>(p: {
  readonly grant: ScopedStorageGrant;
  readonly contentLengthHeader: string | undefined;
  readonly contentTypeHeader: string | undefined;
  readonly stream: Stream.Stream<Uint8Array, Err>;
  readonly bucket: StreamingAutonomousBucket;
}) =>
  Effect.gen(function* () {
    const { grant, bucket } = p;

    if (grant.op === "GET") {
      const o = yield* onPh(bucket.get(grant.key));

      return o
        ? { status: 200 as const, body: o.body, contentType: o.httpMetadata?.contentType ?? OCTET }
        : { status: 404 as const };
    }

    if (grant.op === "DELETE")
      return yield* onPh(bucket.delete(grant.key)).pipe(Effect.as({ status: 204 as const }));

    const rawLen = p.contentLengthHeader?.trim();
    const bytes = rawLen && /^\d+$/u.test(rawLen) ? Number(rawLen) : 0;

    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_STORAGE_PUT_BYTES)
      return { status: bytes > MAX_STORAGE_PUT_BYTES ? (413 as const) : (411 as const) };

    return yield* onPh(
      bucket.put(grant.key, p.stream, {
        contentLength: bytes,
        httpMetadata: { contentType: p.contentTypeHeader ?? OCTET },
      }),
    ).pipe(Effect.as({ status: 204 as const }));
  }).pipe(catchNonInterrupt(() => ({ status: 500 as const })));

const decodeTenantCursorJson = jsonOpt(
  Schema.Struct({
    terminalCursor: Schema.Unknown,
    checkpointStatePath: opt(Schema.NonEmptyString),
  }),
);

export const loadAutonomousStartContext = Effect.fnUntraced(function* (p: {
  readonly runnerKey: AutonomousRunnerKey;
  readonly day: Day;
  readonly runId: string;
  readonly nowMs: number;
  readonly bucket: HandoffBucket & StreamingAutonomousBucket;
  readonly incrementalSources: ReadonlySet<IngestionSource>;
  readonly recordingSources: ReadonlySet<IngestionSource>;
  readonly loadSourceContext: (source: IngestionSource) => Effect.Effect<unknown, unknown>;
}) {
  const { bucket, runnerKey, day, runId, nowMs } = p;
  const source = sourceOfRunnerKey(runnerKey);
  const tenant = tenantOfRunnerKey(runnerKey);

  const cursorInfo = yield* Effect.gen(function* () {
    if (!p.incrementalSources.has(source)) return { previousCursor: null };

    const rawT = tenant ? yield* readBucketText(bucket, tenantTerminalCursorKey(tenant)) : null;
    const tCur = rawT ? decodeTenantCursorJson(rawT) : Option.none();
    const mono = Option.isNone(tCur) ? yield* readTerminalCursor(bucket, source) : null;

    const rec = Option.isSome(tCur)
      ? { ...tCur.value, fromMono: false }
      : mono?.status === "found"
        ? { ...mono.record, fromMono: true }
        : null;

    if (!rec) return { previousCursor: null };

    const st = rec.checkpointStatePath
      ? yield* readCheckpointState(bucket, rec.checkpointStatePath)
      : null;

    if (st?.status !== "found" || !rec.checkpointStatePath)
      return { previousCursor: rec.terminalCursor };

    const bridged =
      rec.fromMono && tenant
        ? extractTenantTerminalState(tenant, day, runId, { packedState: st.packed }, null)
        : null;

    return {
      previousCursor: bridged?.terminalCursor ?? rec.terminalCursor,
      previousCheckpointStatePath: bridged?.statePath ?? rec.checkpointStatePath,
      previousCheckpointState: bridged?.packedState ?? st.packed,
    };
  });

  const data = yield* Effect.gen(function* () {
    if (source === "urgiis") {
      const s = yield* readUrgiisCensusSeeds(bucket, tenant ?? undefined).pipe(fallback(undefined));

      return s && Object.keys(s).length > 0 ? { kind: "urgiis", censusSeeds: s } : undefined;
    }

    if (source === "autorecycler")
      return {
        kind: "autorecycler",
        orgs: [...(yield* readAutorecyclerOrgGeos(bucket).pipe(fallback([])))],
      };

    if (source === "weberbrothers") {
      const w = yield* readWeberbrothersDetailCache(bucket, nowMs);

      return w.status === "found"
        ? packContextData({ kind: "weberbrothers", entries: w.entries })
        : undefined;
    }

    return yield* p.loadSourceContext(source).pipe(fallback(undefined));
  });

  const k = METERED_KERNEL_SOURCES.has(source)
    ? yield* readKernelUsageEntries(bucket, source, new Date(nowMs).toISOString().slice(0, 7))
    : null;

  const sourceContext =
    data !== undefined || k !== null
      ? {
          ...(data !== undefined ? { data } : undefined),
          ...(k?.status === "found" || k?.status === "missing"
            ? { kernelUsage: k.status === "found" ? k.entries : [] }
            : k
              ? { kernelUsageError: k.status === "read_error" ? k.message : k.reason }
              : undefined),
        }
      : undefined;

  return {
    ...cursorInfo,
    ...(sourceContext !== undefined ? { sourceContext } : undefined),
    ...(p.recordingSources.has(source) ? { recordingEnabled: true } : undefined),
  };
});
