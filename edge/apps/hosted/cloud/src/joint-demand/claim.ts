import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { databaseTime } from "../crawl-budget/clock.ts";
import { admitPullapartPair } from "../crawl-budget/authority.ts";
import type { NativeAttempt } from "../native-archive/contract.ts";
import type { JointBinding } from "./authority-contract.ts";
import type { OrdinaryDemand } from "./protocol.ts";

export type Caller =
  | { side: "worker"; workerRunId: string }
  | { side: "ordinary"; demand: OrdinaryDemand };

type Claim =
  | { kind: "waiting" }
  | { kind: "fenced" }
  | { kind: "read"; attempt: NativeAttempt }
  | { kind: "send"; attempt: NativeAttempt; validForMs: number };

const dayRow = Schema.Array(
  Schema.Struct({
    mode: Schema.String,
    worker: Schema.NullOr(Schema.String),
    ordinary: Schema.NullOr(Schema.String),
    workflow: Schema.NullOr(Schema.String),
  }),
);

const slotRow = Schema.Tuple([
  Schema.Struct({
    id: Schema.String,
    locator: Schema.String,
    worker: Schema.Boolean,
    ordinary: Schema.Boolean,
    accepted: Schema.NullOr(Schema.Boolean),
  }),
]);

export function claimPullapart(binding: JointBinding, caller: Caller, time = databaseTime) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* (): Effect.fn.Return<
        Claim,
        import("effect/sql/SqlError").SqlError | Schema.SchemaError,
        SqlClient.SqlClient
      > {
        const { day, logicalKeySha256, locatorSha256 } = binding;

        const [policy] = yield* Schema.decodeUnknownEffect(dayRow)(
          yield* sql`SELECT mode,worker_run::text AS worker,ordinary_run::text AS ordinary, workflow_run AS workflow
        FROM crawl_budget.pullapart_day WHERE day=${day}::date FOR UPDATE`,
        );

        if (
          policy?.mode !== "paired" ||
          !policy.worker ||
          policy.worker !==
            (caller.side === "worker" ? caller.workerRunId : caller.demand.workerRunId) ||
          new Date(yield* time).toISOString().slice(0, 10) !== day
        )
          return { kind: "fenced" };

        if (caller.side === "ordinary") {
          const d = caller.demand;

          if (!policy.ordinary) {
            if (
              d.request.kind !== "locations" ||
              d.checkpoint.locationId !== 0 ||
              d.checkpoint.makeId !== 0
            )
              return { kind: "fenced" };
            yield* sql`UPDATE crawl_budget.pullapart_day SET ordinary_run=${d.ordinaryRunId}::uuid,workflow_run=${d.workflowRunId} WHERE day=${day}::date`;
          } else if (policy.ordinary !== d.ordinaryRunId || policy.workflow !== d.workflowRunId)
            return { kind: "fenced" };
        }

        const sealed =
          yield* sql`SELECT 1 FROM crawl_budget.pullapart_day WHERE day=${day}::date AND sealed_at IS NOT NULL`;

        if (sealed.length) {
          const previous =
            yield* sql`SELECT 1 FROM crawl_budget.pullapart_slot WHERE day=${day}::date AND logical_key=${logicalKeySha256} AND accepted`;

          if (!previous.length) return { kind: "fenced" };
        }

        const checkpoint =
          caller.side === "ordinary" ? JSON.stringify(caller.demand.checkpoint) : null;

        const [slot] = yield* Schema.decodeUnknownEffect(slotRow)(
          yield* sql`INSERT INTO crawl_budget.pullapart_slot
        (day,logical_key,locator_sha256,attempt_id,worker_demand,ordinary_checkpoint)
        VALUES(${day}::date,${logicalKeySha256},${locatorSha256},${randomUUID()}::uuid,${caller.side === "worker"},${checkpoint}::jsonb)
        ON CONFLICT(day,logical_key) DO UPDATE SET worker_demand=pullapart_slot.worker_demand OR excluded.worker_demand,
          ordinary_checkpoint=COALESCE(pullapart_slot.ordinary_checkpoint,excluded.ordinary_checkpoint)
        RETURNING attempt_id::text AS id,locator_sha256 AS locator,worker_demand AS worker,ordinary_checkpoint IS NOT NULL AS ordinary,accepted`,
        );

        if (slot.locator !== locatorSha256 || slot.accepted === false) return { kind: "fenced" };

        if (!slot.worker || !slot.ordinary) return { kind: "waiting" };

        const attempt: NativeAttempt = {
          source: "pullapart",
          stack: "cloudflare",
          day,
          runId: policy.worker,
          attemptId: slot.id,
          method: binding.method,
          url: binding.url,
          localYards: binding.localYards,
          logicalKeySha256,
          requestBodySha256: binding.requestBodySha256,
        };

        if (slot.accepted) return { kind: "read", attempt };

        const grant = yield* admitPullapartPair(
          {
            id: slot.id,
            source: "pullapart",
            destination: {
              kind: "group",
              url: new URL(binding.url),
              method: binding.method,
              localYards: binding.localYards,
            },
            native: {
              runId: policy.worker,
              logicalKeySha256,
              requestBodySha256: binding.requestBodySha256,
            },
          },
          day,
          time,
        );

        return grant.decision === "send"
          ? { kind: "send", attempt, validForMs: grant.validForMs }
          : { kind: "waiting" };
      }),
    );
  });
}
