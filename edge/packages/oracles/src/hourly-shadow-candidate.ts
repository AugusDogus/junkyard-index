import { isDeepStrictEqual } from "node:util";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Result } from "effect";
import { candidateSearch } from "./candidate-search.ts";
import {
  maxRequests,
  maxScans,
  planCandidateRequests,
  type CandidateRequest,
} from "./hourly-candidate-plan.ts";
import { measureCandidateRequests } from "./hourly-candidate-snapshot.ts";
import { CaptureFailed } from "./private-capture.ts";
import type { ArchivedLog } from "./shadow-log-page.ts";
import type { ShadowExport } from "./shadow-log-window.ts";

export function compareSealedCandidates(
  work: Effect.Success<ReturnType<typeof planCandidateRequests>>,
  hourIndex: number,
  run: (
    requests: readonly CandidateRequest[],
  ) => Effect.Effect<Effect.Success<ReturnType<typeof measureCandidateRequests>>, unknown>,
) {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(hourIndex) || hourIndex < 0 || hourIndex >= 48)
      return yield* new CaptureFailed({
        message: "Candidate comparison needs a completed hour index in [0,47].",
      });

    const common = {
      hourIndex,
      matchedPages: work.matchedPages,
      unmatchedOrPartialPages: work.unmatchedOrPartialPages,
      scanLimit: maxScans,
      workerRequestLimit: maxRequests,
      grantIdentity: "unverified",
      observedInventoryGeneration: "unverified",
      gatedDays: 0,
    };

    if (!work.requests.length)
      return {
        ...common,
        status: "no-supported-replay",
        before: null,
        after: null,
        comparisons: [],
        unavailable: work.unavailable,
      };

    const attempt = yield* Effect.result(run(work.requests).pipe(Effect.timeout("120 seconds")));

    if (Result.isFailure(attempt)) {
      const unavailable = work.requests.flatMap((req) =>
        req.references.map((r) => ({
          record: r.record,
          ordinal: r.ordinal,
          logRow: r.logRow,
          reason: "snapshot-or-budget-unavailable",
        })),
      );

      return {
        ...common,
        status: "candidate-unavailable",
        before: null,
        after: null,
        comparisons: [],
        unavailable: [...work.unavailable, ...unavailable],
      };
    }

    const value = attempt.success;

    return {
      ...common,
      status: isDeepStrictEqual(value.before, value.after)
        ? "candidate-checkpoint-stable"
        : "candidate-checkpoint-changed",
      before: value.before,
      after: value.after,
      comparisons: value.comparisons,
      unavailable: [...work.unavailable, ...value.unavailable],
    };
  });
}

export function compareHourlyCandidates(
  window: typeof ShadowExport.Type,
  logs: readonly (typeof ArchivedLog.Type)[],
  hourIndex: number,
  worker = candidateSearch,
) {
  return Effect.flatMap(planCandidateRequests(window, logs, hourIndex), (plan) =>
    compareSealedCandidates(plan, hourIndex, (requests) =>
      Effect.gen(function* () {
        const url = yield* Config.Redacted("PG_MIGRATION_URL");

        return yield* measureCandidateRequests(requests, worker).pipe(
          Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
        );
      }),
    ),
  );
}
