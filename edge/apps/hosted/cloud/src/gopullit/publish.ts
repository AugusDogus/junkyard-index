import { Effect, Schema } from "effect";
import type { prepareGopullitDay } from "./day.ts";
import { CensusPlan } from "../publication/contracts.ts";
import { conflict } from "../publication/source-policy.ts";
import {
  censusPartDigest,
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";

export const publishGopullitDay = Effect.fnUntraced(function* (
  prepared: Effect.Success<ReturnType<typeof prepareGopullitDay>>,
) {
  const { acceptance: a, closureSha256, parts } = prepared;
  const { source, day, runId, startedAt, commitStartedAt, publishedAt, priorClosureSha256 } = a;
  const id = { source, day, runId, closureSha256 };
  const previousPlan = yield* readSourceCensusPlan(id);
  const prior = yield* previousSourceCensus(source);

  if (!previousPlan && (prior.digest !== priorClosureSha256 || prior.runId !== a.priorRunId))
    return yield* conflict(
      "Go Pull-It publication requires its exact accepted predecessor. Reconcile the private baseline.",
    );

  const plan = yield* Schema.decodeUnknownEffect(CensusPlan)({
    ...id,
    startedAt,
    ordinaryClock: { commitStartedAt, publishedAt },
    priorClosureSha256,
    priorAccepted: previousPlan?.priorAccepted ?? prior.accepted,
    parts: parts.map(censusPartDigest),
    yards: a.yards.map(({ code }) => ({ code, disposition: "accepted" })),
    expected: {
      raw: a.recordsProcessed,
      processed: a.vehiclesProcessed,
      unique: a.unique,
      rejected: a.rejected,
      reportedDuplicates: a.duplicates,
    },
  });

  yield* openSourceCensus(plan);

  for (const part of parts) yield* stageSourceCensusPart(id, part);

  return yield* publishSourceCensus(id);
});
