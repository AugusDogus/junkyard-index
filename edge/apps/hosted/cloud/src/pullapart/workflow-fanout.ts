import { Cause, Effect, Schema } from "effect";
import { pullapartYardIds } from "./workflow-roster.ts";
import { workflowError, yardId, type PullapartRun } from "./workflow-run.ts";

export const YardResult = Schema.Struct({
  runId: Schema.NonEmptyString,
  rosterDigest: Schema.String,
  locationId: Schema.Int,
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  vehicles: Schema.Natural,
});

export type YardResult = typeof YardResult.Type;

type InstanceState = { status: string; output?: unknown };

type ReadStatus = (id: string) => Effect.Effect<InstanceState>;

export function ensureInstance(id: string, create: Effect.Effect<void>, status: ReadStatus) {
  return create.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : status(id).pipe(
            Effect.flatMap((state) =>
              state.status === "unknown"
                ? Effect.fail(
                    workflowError("Pull-A-Part Workflow creation is unconfirmed for " + id),
                  )
                : Effect.void,
            ),
          ),
    ),
  );
}

export function observeYard(run: PullapartRun, locationId: number, status: ReadStatus) {
  return Effect.gen(function* () {
    const state = yield* status(yardId(run, locationId));

    if (["queued", "running", "waiting"].includes(state.status))
      return { kind: "pending", locationId } as const;

    if (state.status !== "complete")
      return { kind: "failed", locationId, status: state.status } as const;

    const result = yield* Schema.decodeUnknownEffect(YardResult, { onExcessProperty: "error" })(
      state.output,
    );

    if (
      result.runId !== run.runId ||
      result.locationId !== locationId ||
      result.rosterDigest !== run.rosterDigest
    )
      return yield* workflowError(
        "Pull-A-Part yard completion belongs to a different roster or run.",
      );

    return { kind: "closed", locationId, result } as const;
  });
}

type Observed = Effect.Success<ReturnType<typeof observeYard>>;

export function fanoutYards<E>(ports: {
  start: (id: number) => Effect.Effect<void, E>;
  poll: (
    ordinal: number,
    ids: readonly number[],
  ) => Effect.Effect<{ observations: readonly Observed[]; now: number }, E>;
  wait: (ordinal: number, now: number) => Effect.Effect<void, E>;
}) {
  return Effect.gen(function* () {
    const active = new Set<number>();
    const completed = new Map<number, YardResult>();
    const failures: number[] = [];
    let next = 0;

    for (
      let poll = 0;
      (!failures.length && next < pullapartYardIds.length) || active.size;
      poll++
    ) {
      // The two yard-specific origin hosts can make progress independently. More concurrent
      // candidates would contend for the same pair of shared host permits.
      while (!failures.length && active.size < 2 && next < pullapartYardIds.length) {
        const id = pullapartYardIds[next++];

        if (id === undefined) return yield* workflowError("Missing frozen Pull-A-Part yard ID.");
        yield* ports.start(id);
        active.add(id);
      }

      const { observations, now } = yield* ports.poll(poll, [...active]);

      for (const observed of observations) {
        if (observed.kind === "pending") continue;
        active.delete(observed.locationId);

        if (observed.kind === "closed") completed.set(observed.locationId, observed.result);
        else failures.push(observed.locationId);
      }

      if (active.size && (failures.length || active.size === 2 || next === pullapartYardIds.length))
        yield* ports.wait(poll, now);
    }

    if (failures.length || completed.size !== pullapartYardIds.length)
      return yield* workflowError(
        "Pull-A-Part yard Workflows failed: " +
          failures.join(", ") +
          ". The source inventory was preserved.",
      );

    return [...completed.values()].sort((a, b) => a.locationId - b.locationId);
  });
}
