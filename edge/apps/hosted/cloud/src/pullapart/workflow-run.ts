import { Effect, Schema } from "effect";
import { pullapartYardIds } from "./workflow-roster.ts";

class PullapartWorkflowError extends Schema.TaggedError<PullapartWorkflowError>()(
  "PullapartWorkflowError",
  { message: Schema.String },
) {}

export const workflowError = (message: string) => new PullapartWorkflowError({ message });

const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const PullapartDay = Schema.Struct({
  day,
  mode: Schema.Literals(["live", "archive"]),
});

export type PullapartDay = typeof PullapartDay.Type;

export const PullapartRun = Schema.Struct({
  ...PullapartDay.fields,
  workerRunId: Schema.optionalKey(Schema.String.check(Schema.isUUID(4))),
  runId: Schema.NonEmptyString,
  startedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000)),
  rosterDigest: digest,
});

export type PullapartRun = typeof PullapartRun.Type;

export const PullapartYardRun = Schema.Struct({
  ...PullapartRun.fields,
  locationId: Schema.Int,
});

export type PullapartYardRun = typeof PullapartYardRun.Type;

export const dayId = (input: PullapartDay) => `pullapart-${input.mode}-${input.day}`;

export const yardId = (run: PullapartRun, locationId: number) => `${run.runId}-yard-${locationId}`;

export function verifyDay(input: PullapartDay, live: boolean, timestamp: Date) {
  const start = Date.parse(input.day + "T00:00:00Z");

  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== input.day)
    return Effect.fail(workflowError("Pull-A-Part requires a valid UTC inventory day."));

  if (input.mode === "live" && (!live || timestamp.toISOString().slice(0, 10) !== input.day))
    return Effect.fail(
      workflowError("Live Pull-A-Part dispatch is disabled or outside its UTC day."),
    );

  return Effect.void;
}

export function verifyYard(input: PullapartYardRun, instanceId: string) {
  if (
    input.runId !== dayId(input) ||
    instanceId !== yardId(input, input.locationId) ||
    !pullapartYardIds.includes(input.locationId) ||
    (input.mode === "live" && new Date(input.startedAt).toISOString().slice(0, 10) !== input.day)
  )
    return Effect.fail(
      workflowError(
        "Pull-A-Part yard, day or native Workflow instance differs from its source run.",
      ),
    );

  return Effect.void;
}
