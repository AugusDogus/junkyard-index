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
  CHECKPOINT_RESUME_ERROR,
  dueSources,
  formatCheckpointCooldownError,
  hasActiveLargeSource,
  IN_FLIGHT_CONFLICT_WINDOW_MS,
  isCheckpointResumeError,
  LARGE_IN_FLIGHT_WINDOW_MS,
  MAX_ATTEMPTS_PER_DAY,
  partitionPassLanes,
  RETRY_DELAY_MS,
  selectPassBatch,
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

const STALE_SOURCES: ReadonlySet<IngestionSource> = new Set(["calton", "urgiis"]);

const CONFLICT_GROUPS: Readonly<Partial<Record<IngestionSource, string>>> = {
  calton: "urg:aws",
  aviation: "urg:aws",
  urgiis: "urg:66.42.115.19",
  pratt: "urg:66.42.115.19",
  joliet: "vinplus",
  littleton: "vinplus",
};

const PAUSED: ReadonlySet<string> = new Set();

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
    activeLargeBefore: Schema.Boolean,
    due: Schema.Array(IngestionSource),
    batch: Schema.Array(IngestionSource),
    claimed: Schema.Array(IngestionSource),
    lanesSplitConflictGroup: Schema.Boolean,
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
  readonly activeLarge: boolean;
}

interface State {
  published: IngestionSource[];
  seenSoftDeadline: boolean;
  seenCooldown: boolean;
  seenTransientCooldown: boolean;
  seenBoundedRetryAheadOfCooldown: boolean;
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
  const seenGroupToLane = new Map<string, number>();

  for (let laneIndex = 0; laneIndex < lanes.length; laneIndex += 1) {
    const lane = lanes[laneIndex] ?? [];

    for (const source of lane) {
      const group = CONFLICT_GROUPS[source];

      if (!group) continue;
      const prior = seenGroupToLane.get(group);

      if (prior !== undefined && prior !== laneIndex) return true;
      seenGroupToLane.set(group, laneIndex);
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

    const activeLargeBefore = hasActiveLargeSource({
      days,
      largeSources: LARGE_SOURCES,
      nowMs,
    });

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
      activeLargeInFlight: activeLargeBefore,
      days,
      nowMs,
    });

    const lanes = partitionPassLanes(batch, 2);
    const lanesSplitConflictGroup = hasLaneConflict(lanes);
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
      lanesSplitConflictGroup,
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
      activeLarge: hasActiveLargeSource({
        days,
        largeSources: LARGE_SOURCES,
        nowMs: app.nowMs,
      }),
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
    seenBoundedRetryAheadOfCooldown: false,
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
      if (r.activeLargeBefore) {
        expect(r.batch, "large-source-blocks-overlapping-tick").toEqual([]);
        expect(r.claimed, "large-source-claims-nothing").toEqual([]);
      }

      assert(!r.lanesSplitConflictGroup, "conflict-group-single-lane");
      const batchGroups = new Set<string>();

      for (const source of r.batch) {
        const group = CONFLICT_GROUPS[source];

        if (!group) continue;
        assert(
          !batchGroups.has(group),
          "batch-no-duplicate-conflict-group",
          `batch admitted two peers in ${group}: ${r.batch.join(", ")}`,
        );
        batchGroups.add(group);
      }

      if (r.batch.some((source) => LARGE_SOURCES.has(source))) {
        expect(r.batch.length, "large-source-runs-solo").toEqual(1);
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

    // 1. No two sources in the same shared-origin conflict group may run concurrently.
    const activeGroups = new Map<string, IngestionSource>();

    for (const day of snap.days) {
      const inFlight =
        day.lastStartedAt !== null &&
        day.lastCompletedAt === null &&
        snap.nowMs - day.lastStartedAt < IN_FLIGHT_CONFLICT_WINDOW_MS;

      if (!inFlight) continue;
      const group = CONFLICT_GROUPS[day.source];

      if (!group) continue;
      const existing = activeGroups.get(group);
      assert(
        existing === undefined,
        "no-concurrent-conflict-group-peers",
        `group ${group} has both ${existing} and ${day.source} active`,
      );
      activeGroups.set(group, day.source);
    }

    // 2. While a LARGE_SOURCE is actively running within LARGE_IN_FLIGHT_WINDOW_MS,
    // no other source started strictly after it can be running concurrently.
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
      activeLargeDays.length <= 1,
      "at-most-one-active-large-source",
      `multiple large sources active: ${activeLargeDays.map((d) => d.source).join(", ")}`,
    );

    const activeLarge = activeLargeDays[0];

    if (activeLarge && activeLarge.lastStartedAt !== null) {
      for (const other of snap.days) {
        if (other.source === activeLarge.source) continue;

        if (other.lastStartedAt !== null && other.lastCompletedAt === null) {
          assert(
            other.lastStartedAt <= activeLarge.lastStartedAt,
            "no-source-started-while-large-active",
            `${other.source} started at ${other.lastStartedAt} while large ${activeLarge.source} was active since ${activeLarge.lastStartedAt}`,
          );
        }
      }
    }

    // 3. Published sources stay published and never appear in dueSources.
    for (const source of w.state.published) {
      const day = bySource.get(source);
      assert(day?.published === true, "published-monotonic", `${source} lost published flag`);
      assert(!snap.due.includes(source), "published-never-due", `${source} appeared in dueSources`);
    }

    // 4. Bounded failure retries are never starved behind fresh/chronic 429 cooldown loops in dueSources.
    const dueFreshRetryIndex = snap.due.findIndex((source) => {
      const day = bySource.get(source);

      return (
        !STALE_SOURCES.has(source) &&
        day !== undefined &&
        !isCheckpointResumeError(day.lastError) &&
        (day.failedAttempts ?? 0) > 0 &&
        (day.failedAttempts ?? 0) < MAX_ATTEMPTS_PER_DAY
      );
    });

    const dueFreshCooldownLoopIndex = snap.due.findIndex((source) => {
      const day = bySource.get(source);

      return (
        !STALE_SOURCES.has(source) &&
        day !== undefined &&
        day.lastError !== null &&
        day.lastError !== CHECKPOINT_RESUME_ERROR &&
        isCheckpointResumeError(day.lastError)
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
        STALE_SOURCES.has(source) &&
        day !== undefined &&
        day.lastError !== null &&
        day.lastError.includes("(transient)")
      );
    });

    const dueFreshIndex = snap.due.findIndex((source) => !STALE_SOURCES.has(source));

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
