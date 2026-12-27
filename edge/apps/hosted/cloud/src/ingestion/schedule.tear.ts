import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { PgliteClient } from "@effect/sql-pglite";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, ManagedRuntime, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { IngestionDay, type IngestionSourceDay } from "./contracts.ts";
import {
  listSourceDays,
  recordAttemptPublished,
  recordAttemptStart,
  recordAttemptStop,
} from "./day-store.ts";
import {
  activeLargeSources,
  CHECKPOINT_RESUME_ERROR,
  dueSources,
  formatCheckpointCooldownError,
  IN_FLIGHT_CONFLICT_WINDOW_MS,
  isCheckpointResumeError,
  isRateLimitCooldownError,
  isTransientCooldownError,
  LARGE_IN_FLIGHT_WINDOW_MS,
  MARATHON_CHECKPOINT_ATTEMPTS,
  MAX_ATTEMPTS_PER_DAY,
  MAX_CONCURRENT_LARGE_SOURCES,
  partitionPassLanes,
  RETRY_DELAY_MS,
  selectPassBatch,
  sharedOriginConcurrencyLimit,
  sharedOriginGroup,
  STALE_AFTER_MS,
} from "./schedule.ts";

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-22");
const T0 = Date.parse("2026-12-22T06:00:00Z");

const MODEL_SOURCES: readonly IngestionSource[] = [
  "calton",
  "aviation",
  "urgiis",
  "pratt",
  "joliet",
  "littleton",
  "pullnsave",
  "aero",
];

const LARGE_SOURCES: ReadonlySet<IngestionSource> = new Set(["calton", "urgiis", "pullnsave"]);

// calton & urgiis are stale (>36h); all other sources are fresh (<=24h).
const LAST_PUBLISHED_AT: ReadonlyMap<IngestionSource, number> = new Map([
  ["calton", T0 - 72 * 60 * 60_000],
  ["urgiis", T0 - 96 * 60 * 60_000],
  ["aviation", T0 - 18 * 60 * 60_000],
  ["pratt", T0 - 18 * 60 * 60_000],
  ["joliet", T0 - 18 * 60 * 60_000],
  ["littleton", T0 - 18 * 60 * 60_000],
  ["pullnsave", T0 - 18 * 60 * 60_000],
  ["aero", T0 - 18 * 60 * 60_000],
]);

const PAUSED: ReadonlySet<string> = new Set();

function isStaleAt(source: IngestionSource, nowMs: number): boolean {
  const publishedAt = LAST_PUBLISHED_AT.get(source);

  return publishedAt === undefined || nowMs - publishedAt > STALE_AFTER_MS;
}

type Act =
  | { readonly op: "cron_tick" }
  | { readonly op: "finish_soft_deadline"; readonly source: IngestionSource }
  | { readonly op: "finish_cooldown"; readonly source: IngestionSource; readonly retryMs: number }
  | {
      readonly op: "finish_transient_cooldown";
      readonly source: IngestionSource;
      readonly retryMs: number;
    }
  | { readonly op: "finish_fail"; readonly source: IngestionSource }
  | { readonly op: "finish_publish"; readonly source: IngestionSource }
  | { readonly op: "advance"; readonly deltaMs: number };

const ReplySchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("cron_tick"),
    activeLargeBefore: Schema.Number,
    due: Schema.Array(IngestionSource),
    batch: Schema.Array(IngestionSource),
    claimed: Schema.Array(IngestionSource),
    lanesExceededGroupLimit: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("finish"),
    outcome: Schema.Literals([
      "soft_deadline",
      "cooldown",
      "transient_cooldown",
      "fail",
      "publish",
    ]),
    source: IngestionSource,
    beforeFailedAttempts: Schema.Number,
    afterFailedAttempts: Schema.Number,
    applied: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("advance"),
    nowMs: Schema.Number,
  }),
]);

const decodeReply = Schema.decodeUnknownOption(ReplySchema);

interface Snap {
  readonly nowMs: number;
  readonly days: readonly IngestionSourceDay[];
  readonly due: readonly IngestionSource[];
  readonly activeLargeCount: number;
}

interface State {
  published: IngestionSource[];
  seenSoftDeadline: boolean;
  seenCooldown: boolean;
  seenTransientCooldown: boolean;
}

type Reply = typeof ReplySchema.Type;

interface SchedulerHarness {
  readonly run: <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) => Promise<A>;
  nowMs: number;
  runSeq: number;
}

let sharedRuntime: ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown> | null = null;
let schemaReady = false;

async function getRuntime(): Promise<ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown>> {
  if (!sharedRuntime) {
    sharedRuntime = ManagedRuntime.make(PgliteClient.layer());
  }

  if (!schemaReady) {
    await sharedRuntime.runPromise(
      Effect.gen(function* () {
        yield* createInventory;
        yield* createIngestionSourceDay;
        yield* addIngestionSourceDayFailedAttempts;
      }),
    );
    schemaReady = true;
  }

  await sharedRuntime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TRUNCATE inventory.ingestion_source_day`;
    }),
  );

  return sharedRuntime;
}

function hasLaneConflict(lanes: readonly (readonly IngestionSource[])[]): boolean {
  const lanesByGroup = new Map<string, Set<number>>();

  for (let laneIndex = 0; laneIndex < lanes.length; laneIndex += 1) {
    const lane = lanes[laneIndex] ?? [];

    for (const source of lane) {
      const group = sharedOriginGroup(source);

      if (!group) continue;
      const set = lanesByGroup.get(group) ?? new Set<number>();
      set.add(laneIndex);
      lanesByGroup.set(group, set);

      if (set.size > sharedOriginConcurrencyLimit(group)) return true;
    }
  }

  return false;
}

function finishOutcomeOf(
  op:
    | "finish_soft_deadline"
    | "finish_cooldown"
    | "finish_transient_cooldown"
    | "finish_fail"
    | "finish_publish",
): "soft_deadline" | "cooldown" | "transient_cooldown" | "fail" | "publish" {
  switch (op) {
    case "finish_soft_deadline":
      return "soft_deadline";
    case "finish_cooldown":
      return "cooldown";
    case "finish_transient_cooldown":
      return "transient_cooldown";
    case "finish_fail":
      return "fail";
    case "finish_publish":
      return "publish";
  }
}

function stopErrorOf(
  action:
    | { readonly op: "finish_soft_deadline"; readonly source: IngestionSource }
    | { readonly op: "finish_cooldown"; readonly source: IngestionSource; readonly retryMs: number }
    | {
        readonly op: "finish_transient_cooldown";
        readonly source: IngestionSource;
        readonly retryMs: number;
      }
    | { readonly op: "finish_fail"; readonly source: IngestionSource },
): string {
  switch (action.op) {
    case "finish_soft_deadline":
      return CHECKPOINT_RESUME_ERROR;
    case "finish_cooldown":
      return formatCheckpointCooldownError(action.retryMs, "refusal");
    case "finish_transient_cooldown":
      return formatCheckpointCooldownError(action.retryMs, "transient");
    case "finish_fail":
      return "HTTP 502 upstream transient error";
  }
}

async function applyAction(harness: SchedulerHarness, action: Act): Promise<Reply> {
  if (action.op === "advance") {
    harness.nowMs += action.deltaMs;

    return { op: "advance", nowMs: harness.nowMs };
  }

  if (action.op === "cron_tick") {
    const nowMs = harness.nowMs;
    const days = await harness.run(listSourceDays(DAY));

    const activeLargeBefore = activeLargeSources({
      days,
      largeSources: LARGE_SOURCES,
      nowMs,
    }).length;

    const due = dueSources({
      days,
      enabledSources: MODEL_SOURCES,
      pausedSources: PAUSED,
      nowMs,
      lastPublishedAt: LAST_PUBLISHED_AT,
    });

    const batch = selectPassBatch({
      due,
      maxSources: 6,
      largeSources: LARGE_SOURCES,
      activeLargeCount: activeLargeBefore,
      days,
      nowMs,
    });

    const lanes = partitionPassLanes(batch, 2);
    const lanesExceededGroupLimit = hasLaneConflict(lanes);
    const claimed: IngestionSource[] = [];

    for (const source of batch) {
      harness.runSeq += 1;
      const runId = `tear-${source}-${harness.runSeq}`;

      const start = await harness.run(
        recordAttemptStart({
          source,
          day: DAY,
          runId,
          startedAt: nowMs,
        }),
      );

      if (start !== null) claimed.push(source);
    }

    return {
      op: "cron_tick",
      activeLargeBefore,
      due,
      batch,
      claimed,
      lanesExceededGroupLimit,
    };
  }

  const days = await harness.run(listSourceDays(DAY));
  const row = days.find((d) => d.source === action.source);

  if (!row || row.lastCompletedAt !== null || !row.lastRunId) {
    return {
      op: "finish",
      outcome: finishOutcomeOf(action.op),
      source: action.source,
      beforeFailedAttempts: row?.failedAttempts ?? 0,
      afterFailedAttempts: row?.failedAttempts ?? 0,
      applied: false,
    };
  }

  const beforeFailed = row.failedAttempts ?? 0;
  const completedAt = harness.nowMs + 10_000;

  if (action.op === "finish_publish") {
    await harness.run(
      recordAttemptPublished({
        source: action.source,
        day: DAY,
        runId: row.lastRunId,
        completedAt,
      }),
    );

    const afterRows = await harness.run(listSourceDays(DAY));
    const after = afterRows.find((d) => d.source === action.source);

    return {
      op: "finish",
      outcome: "publish",
      source: action.source,
      beforeFailedAttempts: beforeFailed,
      afterFailedAttempts: after?.failedAttempts ?? beforeFailed,
      applied: after?.published === true,
    };
  }

  const error = stopErrorOf(action);

  const stopped = await harness.run(
    recordAttemptStop({
      source: action.source,
      day: DAY,
      runId: row.lastRunId,
      completedAt,
      validationRejected: false,
      error,
    }),
  );

  return {
    op: "finish",
    outcome: finishOutcomeOf(action.op),
    source: action.source,
    beforeFailedAttempts: beforeFailed,
    afterFailedAttempts: stopped?.failedAttempts ?? beforeFailed,
    applied: stopped !== null,
  };
}

const schedulerHost = host<SchedulerHarness, Act, Reply, Snap>({
  async open() {
    const rt = await getRuntime();

    return {
      run: <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) => rt.runPromise(eff),
      nowMs: T0,
      runSeq: 0,
    };
  },
  act: applyAction,
  round: (app, actions) => Promise.all(actions.map((action) => applyAction(app, action))),
  async observe(app): Promise<Snap> {
    const days = await app.run(listSourceDays(DAY));

    return {
      nowMs: app.nowMs,
      days,
      due: dueSources({
        days,
        enabledSources: MODEL_SOURCES,
        pausedSources: PAUSED,
        nowMs: app.nowMs,
        lastPublishedAt: LAST_PUBLISHED_AT,
      }),
      activeLargeCount: activeLargeSources({
        days,
        largeSources: LARGE_SOURCES,
        nowMs: app.nowMs,
      }).length,
    };
  },
});

export default test<Act, State, { scheduler: typeof schedulerHost }>({
  id: "ingestion-scheduler-handoff",
  maxSteps: 18,
  concurrency: 2,
  hosts: { scheduler: schedulerHost },
  state: () => ({
    published: [],
    seenSoftDeadline: false,
    seenCooldown: false,
    seenTransientCooldown: false,
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.scheduler;

    const out: Choice<Act>[] = [
      choice<Act>({ op: "cron_tick" }, 4),
      choice<Act>({ op: "advance", deltaMs: 5 * 60_000 }, 3),
      choice<Act>({ op: "advance", deltaMs: 30 * 60_000 }, 2),
      choice<Act>({ op: "advance", deltaMs: RETRY_DELAY_MS }, 2),
    ];

    for (const day of snap.days) {
      if (day.lastStartedAt !== null && day.lastCompletedAt === null) {
        out.push(choice<Act>({ op: "finish_soft_deadline", source: day.source }, 3));
        out.push(choice<Act>({ op: "finish_cooldown", source: day.source, retryMs: 300_000 }, 3));
        out.push(
          choice<Act>({ op: "finish_transient_cooldown", source: day.source, retryMs: 300_000 }, 3),
        );
        out.push(choice<Act>({ op: "finish_fail", source: day.source }, 2));
        out.push(choice<Act>({ op: "finish_publish", source: day.source }, 2));
      }
    }

    return out;
  },
  act(w, a) {
    w.hosts.scheduler.send(a);
  },
  reply(w, _sent, rawReply) {
    const decoded = decodeReply(rawReply);

    if (Option.isNone(decoded)) return;
    const r = decoded.value;

    if (r.op === "cron_tick") {
      const admittedLarge = r.batch.filter((source) => LARGE_SOURCES.has(source)).length;

      assert(
        r.activeLargeBefore + admittedLarge <= MAX_CONCURRENT_LARGE_SOURCES,
        "large-source-respects-k2-cap",
        `active=${r.activeLargeBefore} + admitted=${admittedLarge} > ${MAX_CONCURRENT_LARGE_SOURCES}`,
      );

      assert(!r.lanesExceededGroupLimit, "conflict-group-within-concurrency-limit");
      const batchGroupCounts = new Map<string, number>();

      for (const source of r.batch) {
        const group = sharedOriginGroup(source);

        if (!group) continue;
        const count = (batchGroupCounts.get(group) ?? 0) + 1;
        assert(
          count <= sharedOriginConcurrencyLimit(group),
          "batch-respects-group-concurrency-limit",
          `batch admitted ${count} peers in ${group} (limit ${sharedOriginConcurrencyLimit(group)}): ${r.batch.join(", ")}`,
        );
        batchGroupCounts.set(group, count);
      }

      for (const source of r.claimed) {
        assert(
          !w.state.published.includes(source),
          "published-source-never-reclaimed",
          `re-claimed published source ${source}`,
        );
      }
    } else if (r.op === "finish" && r.applied) {
      if (
        r.outcome === "soft_deadline" ||
        r.outcome === "cooldown" ||
        r.outcome === "transient_cooldown"
      ) {
        expect(r.afterFailedAttempts, "checkpoint-never-increments-failed-attempts").toEqual(
          r.beforeFailedAttempts,
        );

        if (r.outcome === "soft_deadline") w.state.seenSoftDeadline = true;
        else if (r.outcome === "transient_cooldown") w.state.seenTransientCooldown = true;
        else w.state.seenCooldown = true;
      } else if (r.outcome === "fail") {
        expect(r.afterFailedAttempts, "failure-increments-failed-attempts").toEqual(
          r.beforeFailedAttempts + 1,
        );
      } else if (r.outcome === "publish") {
        if (!w.state.published.includes(r.source)) w.state.published.push(r.source);
      }
    }
  },
  check(w) {
    const snap = w.snapshots.scheduler;
    const bySource = new Map(snap.days.map((d) => [d.source, d]));

    const activeGroupCounts = new Map<string, IngestionSource[]>();

    for (const day of snap.days) {
      const inFlight =
        day.lastStartedAt !== null &&
        day.lastCompletedAt === null &&
        snap.nowMs - day.lastStartedAt < IN_FLIGHT_CONFLICT_WINDOW_MS;

      if (!inFlight) continue;
      const group = sharedOriginGroup(day.source);

      if (!group) continue;
      const list = activeGroupCounts.get(group) ?? [];
      list.push(day.source);
      activeGroupCounts.set(group, list);
      assert(
        list.length <= sharedOriginConcurrencyLimit(group),
        "no-concurrent-conflict-group-peers-over-limit",
        `group ${group} has ${list.length} active (${list.join(", ")}) > limit ${sharedOriginConcurrencyLimit(group)}`,
      );
    }

    const activeLargeDays = snap.days.filter(
      (day) =>
        !day.published &&
        !day.validationRejected &&
        LARGE_SOURCES.has(day.source) &&
        day.lastStartedAt !== null &&
        day.lastCompletedAt === null &&
        snap.nowMs - day.lastStartedAt < LARGE_IN_FLIGHT_WINDOW_MS,
    );

    assert(
      activeLargeDays.length <= MAX_CONCURRENT_LARGE_SOURCES,
      "at-most-k2-active-large-sources",
      `too many large sources active: ${activeLargeDays.map((d) => d.source).join(", ")}`,
    );

    const activeLarge = activeLargeDays[0];

    for (const source of w.state.published) {
      const day = bySource.get(source);
      assert(day?.published === true, "published-monotonic", `${source} lost published flag`);
      assert(!snap.due.includes(source), "published-never-due", `${source} appeared in dueSources`);
    }

    // Bounded failure retries are never starved behind fresh/chronic 429 cooldown loops in dueSources.
    const dueFreshRetryIndex = snap.due.findIndex((source) => {
      const day = bySource.get(source);

      return (
        !isStaleAt(source, snap.nowMs) &&
        day !== undefined &&
        !isCheckpointResumeError(day.lastError) &&
        (day.failedAttempts ?? 0) > 0 &&
        (day.failedAttempts ?? 0) < MAX_ATTEMPTS_PER_DAY
      );
    });

    const dueFreshCooldownLoopIndex = snap.due.findIndex((source) => {
      const day = bySource.get(source);

      return (
        !isStaleAt(source, snap.nowMs) &&
        day !== undefined &&
        isRateLimitCooldownError(day.lastError)
      );
    });

    if (dueFreshRetryIndex !== -1 && dueFreshCooldownLoopIndex !== -1) {
      assert(
        dueFreshRetryIndex < dueFreshCooldownLoopIndex,
        "bounded-retry-ahead-of-cooldown-loop",
        `bounded retry ${snap.due[dueFreshRetryIndex]} (idx ${dueFreshRetryIndex}) behind cooldown loop ${snap.due[dueFreshCooldownLoopIndex]} (idx ${dueFreshCooldownLoopIndex})`,
      );
      w.collect("bounded-retry-beat-cooldown");
    }

    // 5. A stale source with a due transient cooldown checkpoint never drops behind fresh sources.
    const dueStaleTransientIndex = snap.due.findIndex((source) => {
      const day = bySource.get(source);

      return (
        isStaleAt(source, snap.nowMs) &&
        day !== undefined &&
        isTransientCooldownError(day.lastError)
      );
    });

    const dueFreshIndex = snap.due.findIndex((source) => !isStaleAt(source, snap.nowMs));

    if (dueStaleTransientIndex !== -1 && dueFreshIndex !== -1) {
      assert(
        dueStaleTransientIndex < dueFreshIndex,
        "stale-transient-cooldown-ahead-of-fresh",
        `stale transient cooldown ${snap.due[dueStaleTransientIndex]} (idx ${dueStaleTransientIndex}) behind fresh ${snap.due[dueFreshIndex]} (idx ${dueFreshIndex})`,
      );
      w.collect("stale-transient-beat-fresh");
    }

    if (activeLarge) w.collect("active-large");

    if (w.state.seenSoftDeadline) w.collect("soft-deadline-resume");

    if (w.state.seenCooldown) w.collect("cooldown-429");

    if (w.state.seenTransientCooldown) w.collect("cooldown-transient");
  },
});

const ALL_11_LARGE_SOURCES: readonly IngestionSource[] = [
  "hollanderstores",
  "pyp",
  "row52",
  "pullapart",
  "urgiis",
  "autorecycler",
  "calton",
  "pullnsave",
  "wrenchapart",
  "byot",
  "weberbrothers",
];

const ALL_11_LARGE_SET: ReadonlySet<IngestionSource> = new Set(ALL_11_LARGE_SOURCES);

const FRESH_LAST_PUBLISHED_AT: ReadonlyMap<IngestionSource, number> = new Map(
  ALL_11_LARGE_SOURCES.map((source) => [source, T0 - 20 * 60 * 60_000]),
);

const ELEVEN_LARGE_REMAINING_PASSES = new Map<IngestionSource, number>([
  ["urgiis", 2],
  ["calton", 4],
  ["pullapart", 5],
  ["byot", 8],
  ["hollanderstores", 8],
  ["pyp", 6],
  ["row52", 3],
  ["autorecycler", 5],
  ["pullnsave", 3],
  ["wrenchapart", 2],
  ["weberbrothers", 7],
]);

type FairnessAct =
  | { readonly op: "tick_5m"; readonly passDurationMs: number }
  | { readonly op: "run_to_completion"; readonly passDurationMs: number };

const FairnessReplySchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("tick_5m"),
    nowMs: Schema.Number,
    admitted: Schema.Array(IngestionSource),
    admittedMarathons: Schema.Array(IngestionSource),
    admittedNonMarathons: Schema.Array(IngestionSource),
    activeCount: Schema.Number,
    maxCheckpointWaitMs: Schema.Number,
    untouchedStartedCount: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("run_to_completion"),
    nowMs: Schema.Number,
    allPublished: Schema.Boolean,
    maxCheckpointWaitMs: Schema.Number,
    untouchedStartedCount: Schema.Number,
    urgiisFinishedMinutes: Schema.NullOr(Schema.Number),
    caltonFinishedMinutes: Schema.NullOr(Schema.Number),
  }),
]);

const decodeFairnessReply = Schema.decodeUnknownOption(FairnessReplySchema);

interface FairnessHarness {
  nowMs: number;
  daysBySource: Map<IngestionSource, IngestionSourceDay>;
  remainingPasses: Map<IngestionSource, number>;
  runningEndsAt: Map<IngestionSource, number>;
  finishedAt: Map<IngestionSource, number>;
  firstStartAt: Map<IngestionSource, number>;
  maxCheckpointWaitMs: number;
  checkpointStarts: Map<IngestionSource, number[]>;
}

interface FairnessSnap {
  readonly nowMs: number;
  readonly activeCount: number;
  readonly publishedCount: number;
  readonly maxCheckpointWaitMs: number;
  readonly untouchedStartedCount: number;
  readonly urgiisRuns: number;
  readonly caltonRuns: number;
}

interface FairnessState {
  coScheduledMarathonAndUntouched: boolean;
  allElevenFinished: boolean;
}

function createInitialFairnessHarness(): FairnessHarness {
  const daysBySource = new Map<IngestionSource, IngestionSourceDay>([
    [
      "urgiis",
      {
        source: "urgiis",
        day: DAY,
        attempts: 27,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: T0 - 10 * 60_000,
        lastCompletedAt: T0 - 3 * 60_000,
        lastRunId: "fair-urgiis-27",
        lastError: CHECKPOINT_RESUME_ERROR,
      },
    ],
    [
      "calton",
      {
        source: "calton",
        day: DAY,
        attempts: 11,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: T0 - 9 * 60_000,
        lastCompletedAt: T0 - 2 * 60_000,
        lastRunId: "fair-calton-11",
        lastError: CHECKPOINT_RESUME_ERROR,
      },
    ],
  ]);

  return {
    nowMs: T0,
    daysBySource,
    remainingPasses: new Map(
      ALL_11_LARGE_SOURCES.map((source) => [
        source,
        ELEVEN_LARGE_REMAINING_PASSES.get(source) ?? 1,
      ]),
    ),
    runningEndsAt: new Map(),
    finishedAt: new Map(),
    firstStartAt: new Map(),
    maxCheckpointWaitMs: 0,
    checkpointStarts: new Map(),
  };
}

function stepFairnessTick(harness: FairnessHarness, passDurationMs: number) {
  const nowMs = harness.nowMs;

  for (const [source, endsAt] of [...harness.runningEndsAt.entries()]) {
    if (endsAt > nowMs) continue;
    harness.runningEndsAt.delete(source);
    const row = harness.daysBySource.get(source);

    if (!row) continue;

    const left = (harness.remainingPasses.get(source) ?? 1) - 1;
    harness.remainingPasses.set(source, left);

    if (left <= 0) {
      harness.daysBySource.set(source, {
        ...row,
        published: true,
        lastCompletedAt: endsAt,
        lastError: null,
      });
      harness.finishedAt.set(source, endsAt);
    } else {
      harness.daysBySource.set(source, {
        ...row,
        lastCompletedAt: endsAt,
        lastError: CHECKPOINT_RESUME_ERROR,
      });
    }
  }

  const days = [...harness.daysBySource.values()];
  const activeLarge = activeLargeSources({ days, largeSources: ALL_11_LARGE_SET, nowMs });

  const due = dueSources({
    days,
    enabledSources: ALL_11_LARGE_SOURCES,
    pausedSources: PAUSED,
    nowMs,
    lastPublishedAt: FRESH_LAST_PUBLISHED_AT,
  });

  const batch = selectPassBatch({
    due,
    maxSources: 24,
    largeSources: ALL_11_LARGE_SET,
    activeLargeCount: activeLarge.length,
    days,
    nowMs,
  });

  const admittedMarathons: IngestionSource[] = [];
  const admittedNonMarathons: IngestionSource[] = [];

  for (const source of batch) {
    const existing = harness.daysBySource.get(source);

    const wasMarathon =
      existing !== undefined &&
      existing.attempts >= MARATHON_CHECKPOINT_ATTEMPTS &&
      existing.lastError === CHECKPOINT_RESUME_ERROR;

    if (wasMarathon) admittedMarathons.push(source);
    else admittedNonMarathons.push(source);

    if (
      existing &&
      existing.lastError === CHECKPOINT_RESUME_ERROR &&
      existing.lastCompletedAt !== null
    ) {
      const waitMs = nowMs - Math.max(T0, existing.lastCompletedAt);

      if (waitMs > harness.maxCheckpointWaitMs) harness.maxCheckpointWaitMs = waitMs;

      const starts = harness.checkpointStarts.get(source) ?? [];
      starts.push(nowMs);
      harness.checkpointStarts.set(source, starts);
    }

    if (!harness.firstStartAt.has(source)) harness.firstStartAt.set(source, nowMs);

    const attempts = (existing?.attempts ?? 0) + 1;

    harness.daysBySource.set(source, {
      source,
      day: DAY,
      attempts,
      failedAttempts: existing?.failedAttempts ?? 0,
      published: false,
      validationRejected: false,
      lastStartedAt: nowMs,
      lastCompletedAt: null,
      lastRunId: `fair-${source}-${attempts}`,
      lastError: null,
    });
    harness.runningEndsAt.set(source, nowMs + passDurationMs);
  }

  // Record wait for any checkpointed large source still waiting when a large slot was available.
  if (activeLarge.length < MAX_CONCURRENT_LARGE_SOURCES) {
    for (const source of due) {
      if (batch.includes(source)) continue;
      const row = harness.daysBySource.get(source);

      if (row && row.lastError === CHECKPOINT_RESUME_ERROR && row.lastCompletedAt !== null) {
        const waitMs = nowMs - Math.max(T0, row.lastCompletedAt);

        if (waitMs > harness.maxCheckpointWaitMs) harness.maxCheckpointWaitMs = waitMs;
      }
    }
  }

  harness.nowMs += 5 * 60_000;

  return {
    nowMs,
    admitted: batch,
    admittedMarathons,
    admittedNonMarathons,
    activeCount: harness.runningEndsAt.size,
  };
}

const fairnessHost = host<
  FairnessHarness,
  FairnessAct,
  typeof FairnessReplySchema.Type,
  FairnessSnap
>({
  open() {
    return createInitialFairnessHarness();
  },
  act(app, action) {
    if (action.op === "tick_5m") {
      const tick = stepFairnessTick(app, action.passDurationMs);

      const untouchedStartedCount = [...app.firstStartAt.keys()].filter(
        (source) => source !== "urgiis" && source !== "calton",
      ).length;

      return {
        op: "tick_5m",
        nowMs: tick.nowMs,
        admitted: [...tick.admitted],
        admittedMarathons: tick.admittedMarathons,
        admittedNonMarathons: tick.admittedNonMarathons,
        activeCount: tick.activeCount,
        maxCheckpointWaitMs: app.maxCheckpointWaitMs,
        untouchedStartedCount,
      };
    }

    for (let i = 0; i < 120 && app.finishedAt.size < ALL_11_LARGE_SOURCES.length; i += 1) {
      stepFairnessTick(app, action.passDurationMs);
    }

    const untouchedStartedCount = [...app.firstStartAt.keys()].filter(
      (source) => source !== "urgiis" && source !== "calton",
    ).length;

    const urgiisDone = app.finishedAt.get("urgiis");
    const caltonDone = app.finishedAt.get("calton");

    return {
      op: "run_to_completion",
      nowMs: app.nowMs,
      allPublished: app.finishedAt.size === ALL_11_LARGE_SOURCES.length,
      maxCheckpointWaitMs: app.maxCheckpointWaitMs,
      untouchedStartedCount,
      urgiisFinishedMinutes: urgiisDone !== undefined ? (urgiisDone - T0) / 60_000 : null,
      caltonFinishedMinutes: caltonDone !== undefined ? (caltonDone - T0) / 60_000 : null,
    };
  },
  observe(app): FairnessSnap {
    const untouchedStartedCount = [...app.firstStartAt.keys()].filter(
      (source) => source !== "urgiis" && source !== "calton",
    ).length;

    return {
      nowMs: app.nowMs,
      activeCount: app.runningEndsAt.size,
      publishedCount: app.finishedAt.size,
      maxCheckpointWaitMs: app.maxCheckpointWaitMs,
      untouchedStartedCount,
      urgiisRuns: app.checkpointStarts.get("urgiis")?.length ?? 0,
      caltonRuns: app.checkpointStarts.get("calton")?.length ?? 0,
    };
  },
});

export const largeSlotMarathonFairness = test<
  FairnessAct,
  FairnessState,
  { fairness: typeof fairnessHost }
>({
  id: "large-slot-marathon-fairness-11-sources",
  maxSteps: 14,
  hosts: { fairness: fairnessHost },
  state: () => ({
    coScheduledMarathonAndUntouched: false,
    allElevenFinished: false,
  }),
  choices(w): Choice<FairnessAct>[] {
    const snap = w.snapshots.fairness;

    if (snap.publishedCount >= ALL_11_LARGE_SOURCES.length) {
      return [choice<FairnessAct>({ op: "tick_5m", passDurationMs: 7 * 60_000 }, 1)];
    }

    const out: Choice<FairnessAct>[] = [
      choice<FairnessAct>({ op: "tick_5m", passDurationMs: 6 * 60_000 }, 4),
      choice<FairnessAct>({ op: "tick_5m", passDurationMs: 7 * 60_000 }, 4),
    ];

    if (w.step >= 6) {
      out.push(choice<FairnessAct>({ op: "run_to_completion", passDurationMs: 7 * 60_000 }, 3));
    }

    return out;
  },
  act(w, a) {
    w.hosts.fairness.send(a);
  },
  reply(w, _sent, rawReply) {
    const decoded = decodeFairnessReply(rawReply);

    if (Option.isNone(decoded)) return;
    const r = decoded.value;

    if (r.op === "tick_5m") {
      if (r.admittedMarathons.length > 0 && r.admittedNonMarathons.length > 0) {
        w.state.coScheduledMarathonAndUntouched = true;
      }
    } else if (r.op === "run_to_completion") {
      assert(r.allPublished, "all-11-large-sources-finish", "not all 11 large sources published");
      assert(
        r.untouchedStartedCount === ALL_11_LARGE_SOURCES.length - 2,
        "all-untouched-large-sources-advance",
        `only ${r.untouchedStartedCount} untouched large sources started`,
      );
      w.state.allElevenFinished = true;
    }
  },
  check(w) {
    const snap = w.snapshots.fairness;

    assert(
      snap.activeCount <= MAX_CONCURRENT_LARGE_SOURCES,
      "fairness-k2-large-cap",
      `active large sources ${snap.activeCount} exceeded ${MAX_CONCURRENT_LARGE_SOURCES}`,
    );

    assert(
      snap.maxCheckpointWaitMs <= 20 * 60_000,
      "checkpoint-zero-starvation-20m",
      `checkpointed large source waited ${snap.maxCheckpointWaitMs / 60_000}m (> 20m)`,
    );

    if (snap.nowMs > T0) {
      assert(
        snap.untouchedStartedCount >= 1,
        "untouched-large-never-starved",
        "zero untouched large sources started on the non-marathon slot",
      );
    }

    if (snap.urgiisRuns > 0 && snap.caltonRuns > 0) {
      w.collect("marathons-rotated-fairly");
    }

    if (w.state.coScheduledMarathonAndUntouched) w.collect("marathon-plus-untouched-co-scheduled");

    if (w.state.allElevenFinished) w.collect("all-11-large-finished");
  },
});

type SingleTimeoutAct =
  | {
      readonly op: "simulate";
      readonly targetSource: IngestionSource;
      readonly timeoutAtOffsetMs: number;
      readonly waitMs: number;
      readonly passDurationMs: number;
    }
  | { readonly op: "tick_5m" };

const SingleTimeoutReplySchema = Schema.Struct({
  op: Schema.Literal("result"),
  targetSource: IngestionSource,
  retryAt: Schema.Number,
  firstEligibleSlotTick: Schema.NullOr(Schema.Number),
  resumedAt: Schema.NullOr(Schema.Number),
  delayBeyondEligibleTickMs: Schema.NullOr(Schema.Number),
  delayBeyondWaitMs: Schema.NullOr(Schema.Number),
  restartedBeforeUntouched: Schema.Boolean,
});

const decodeSingleTimeoutReply = Schema.decodeUnknownOption(SingleTimeoutReplySchema);

interface SingleTimeoutHarness {
  lastResult: typeof SingleTimeoutReplySchema.Type | null;
}

interface SingleTimeoutSnap {
  readonly completed: boolean;
  readonly lastResult: typeof SingleTimeoutReplySchema.Type | null;
}

interface SingleTimeoutState {
  checkedCount: number;
}

function runSingleTimeoutScenario(params: {
  readonly targetSource: IngestionSource;
  readonly timeoutAtOffsetMs: number;
  readonly waitMs: number;
  readonly passDurationMs: number;
}): typeof SingleTimeoutReplySchema.Type {
  const tickMs = 5 * 60_000;

  // Place targetSource first so it starts on tick 0 alongside sibling large source
  // while all 9 other large sources sit untouched in tier 5.
  const orderedSources: readonly IngestionSource[] = [
    params.targetSource,
    ...ALL_11_LARGE_SOURCES.filter((source) => source !== params.targetSource),
  ];

  const daysBySource = new Map<IngestionSource, IngestionSourceDay>();
  const runningEndsAt = new Map<IngestionSource, number>();

  const remainingPasses = new Map<IngestionSource, number>(
    orderedSources.map((source) => [source, 4]),
  );

  let targetTimedOut = false;
  let retryAt = 0;
  let firstEligibleSlotTick: number | null = null;
  let resumedAt: number | null = null;
  let untouchedAdmittedAfterRetryAt = 0;

  for (let tick = 0; tick < 48; tick += 1) {
    const nowMs = T0 + tick * tickMs;

    for (const [source, endsAt] of [...runningEndsAt.entries()]) {
      if (endsAt > nowMs) continue;
      runningEndsAt.delete(source);
      const row = daysBySource.get(source);

      if (!row) continue;

      if (source === params.targetSource && !targetTimedOut) {
        targetTimedOut = true;
        retryAt = endsAt + params.waitMs;
        daysBySource.set(source, {
          ...row,
          lastCompletedAt: endsAt,
          lastError: formatCheckpointCooldownError(params.waitMs, "transient"),
        });
        continue;
      }

      const left = (remainingPasses.get(source) ?? 1) - 1;
      remainingPasses.set(source, left);
      daysBySource.set(source, {
        ...row,
        published: left <= 0,
        lastCompletedAt: endsAt,
        lastError: left <= 0 ? null : CHECKPOINT_RESUME_ERROR,
      });
    }

    const days = [...daysBySource.values()];
    const activeLarge = activeLargeSources({ days, largeSources: ALL_11_LARGE_SET, nowMs });

    const due = dueSources({
      days,
      enabledSources: orderedSources,
      pausedSources: PAUSED,
      nowMs,
      lastPublishedAt: FRESH_LAST_PUBLISHED_AT,
      largeSources: ALL_11_LARGE_SET,
    });

    if (
      targetTimedOut &&
      resumedAt === null &&
      nowMs >= retryAt &&
      activeLarge.length < MAX_CONCURRENT_LARGE_SOURCES &&
      due.includes(params.targetSource) &&
      firstEligibleSlotTick === null
    ) {
      firstEligibleSlotTick = nowMs;
    }

    const batch = selectPassBatch({
      due,
      maxSources: 24,
      largeSources: ALL_11_LARGE_SET,
      activeLargeCount: activeLarge.length,
      days,
      nowMs,
    });

    for (const source of batch) {
      const existing = daysBySource.get(source);

      if (targetTimedOut && resumedAt === null && nowMs >= retryAt) {
        if (source === params.targetSource) {
          resumedAt = nowMs;
        } else if (existing === undefined) {
          untouchedAdmittedAfterRetryAt += 1;
        }
      }

      const attempts = (existing?.attempts ?? 0) + 1;
      const isTargetFirstPass = source === params.targetSource && !targetTimedOut;

      daysBySource.set(source, {
        source,
        day: DAY,
        attempts,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: nowMs,
        lastCompletedAt: null,
        lastRunId: `timeout-${source}-${attempts}`,
        lastError: null,
      });

      runningEndsAt.set(
        source,
        nowMs + (isTargetFirstPass ? params.timeoutAtOffsetMs : params.passDurationMs),
      );
    }

    if (resumedAt !== null) break;
  }

  return {
    op: "result",
    targetSource: params.targetSource,
    retryAt,
    firstEligibleSlotTick,
    resumedAt,
    delayBeyondEligibleTickMs:
      resumedAt !== null && firstEligibleSlotTick !== null
        ? resumedAt - firstEligibleSlotTick
        : null,
    delayBeyondWaitMs: resumedAt !== null ? resumedAt - retryAt : null,
    restartedBeforeUntouched: untouchedAdmittedAfterRetryAt === 0,
  };
}

const singleTimeoutHost = host<
  SingleTimeoutHarness,
  SingleTimeoutAct,
  typeof SingleTimeoutReplySchema.Type,
  SingleTimeoutSnap
>({
  open() {
    return { lastResult: null };
  },
  act(app, action) {
    if (action.op === "simulate") {
      const result = runSingleTimeoutScenario(action);
      app.lastResult = result;

      return result;
    }

    return (
      app.lastResult ??
      runSingleTimeoutScenario({
        targetSource: "weberbrothers",
        timeoutAtOffsetMs: 4 * 60_000,
        waitMs: 60_000,
        passDurationMs: 7 * 60_000,
      })
    );
  },
  observe(app): SingleTimeoutSnap {
    return {
      completed: app.lastResult !== null,
      lastResult: app.lastResult,
    };
  },
});

export const largeSourceSingleTimeoutBound = test<
  SingleTimeoutAct,
  SingleTimeoutState,
  { timeoutModel: typeof singleTimeoutHost }
>({
  id: "large-source-single-timeout-at-most-one-tick",
  maxSteps: 6,
  hosts: { timeoutModel: singleTimeoutHost },
  state: () => ({ checkedCount: 0 }),
  choices(): Choice<SingleTimeoutAct>[] {
    const targets: readonly IngestionSource[] = [
      "weberbrothers",
      "hollanderstores",
      "calton",
      "pullapart",
    ];

    const waits = [60_000, 180_000, 300_000] as const;
    const timeoutOffsets = [2 * 60_000, 4 * 60_000] as const;
    const passDurations = [6 * 60_000, 7 * 60_000] as const;
    const out: Choice<SingleTimeoutAct>[] = [];

    for (const targetSource of targets) {
      for (const waitMs of waits) {
        for (const timeoutAtOffsetMs of timeoutOffsets) {
          for (const passDurationMs of passDurations) {
            out.push(
              choice<SingleTimeoutAct>(
                { op: "simulate", targetSource, timeoutAtOffsetMs, waitMs, passDurationMs },
                1,
              ),
            );
          }
        }
      }
    }

    return out;
  },
  act(w, a) {
    w.hosts.timeoutModel.send(a);
  },
  reply(w, _sent, rawReply) {
    const decoded = decodeSingleTimeoutReply(rawReply);

    if (Option.isNone(decoded)) return;
    const r = decoded.value;

    assert(
      r.resumedAt !== null,
      "timed-out-large-source-resumes",
      `${r.targetSource} never resumed`,
    );
    assert(
      r.firstEligibleSlotTick !== null,
      "eligible-slot-observed",
      `${r.targetSource} never saw an eligible slot`,
    );
    assert(
      r.delayBeyondEligibleTickMs !== null && r.delayBeyondEligibleTickMs <= 5 * 60_000,
      "single-timeout-costs-at-most-one-tick-beyond-wait",
      `${r.targetSource} waited ${(r.delayBeyondEligibleTickMs ?? -1) / 60_000}m (> 5m / 1 tick) after wait+slot`,
    );
    assert(
      r.restartedBeforeUntouched,
      "timed-out-large-source-beats-untouched-sources",
      `untouched large sources jumped ahead of ${r.targetSource} after its transient wait elapsed`,
    );

    w.state.checkedCount += 1;
  },
  check(w) {
    const snap = w.snapshots.timeoutModel;

    if (snap.lastResult) {
      assert(
        snap.lastResult.delayBeyondEligibleTickMs !== null &&
          snap.lastResult.delayBeyondEligibleTickMs <= 5 * 60_000,
        "single-timeout-invariant",
        `delay ${(snap.lastResult.delayBeyondEligibleTickMs ?? -1) / 60_000}m > 5m`,
      );
      w.collect("single-timeout-within-one-tick");
    }
  },
});
