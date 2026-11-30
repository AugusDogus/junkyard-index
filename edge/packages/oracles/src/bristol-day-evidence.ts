import { Schema } from "effect";

const nat = Schema.Natural;
const text = Schema.NonEmptyString;

export const BristolRun = Schema.Struct({
  runId: text,
  sourceRunId: text,
  workflow: Schema.NullOr(text),
  startedAt: nat,
  completedAt: Schema.NullOr(nat),
  publishedAt: Schema.NullOr(nat),
  status: text,
  acceptance: text,
  pages: nat,
  vehicles: nat,
});

export const WorkflowEvent = Schema.Struct({
  runId: text,
  eventId: text,
  eventType: text,
  correlationId: Schema.NullOr(text),
  deploymentId: Schema.NullOr(text),
  stepName: Schema.NullOr(text),
  createdAt: text,
});

export const chunkName = "step//./src/workflows/vehicle-steps//runDurableSourceChunkStep";
export const dayMs = 86_400_000;

// The ordinary Vercel step has maxDuration "max" (800 seconds). It awaits R2 delivery
// inside its own finally block, before writing the checkpoint and returning.
export const deliveryHorizonMs = 800_000;

export function utcStart(day: string) {
  const start = Date.parse(day + "T00:00:00Z");

  return Number.isFinite(start) && new Date(start).toISOString().slice(0, 10) === day
    ? start
    : null;
}

export const BristolDayEvidence = Schema.Struct({
  day: text,
  logUntil: nat,
  capturedAt: nat,
  failedReportIds: Schema.Array(text),
  runs: Schema.Array(Schema.Struct({ run: BristolRun, events: Schema.Array(WorkflowEvent) })),
});
