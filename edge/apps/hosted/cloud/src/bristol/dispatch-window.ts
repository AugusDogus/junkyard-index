import { isBristolDestination } from "@junkyard-index/crawlers/alshned";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission } from "../crawl-budget/protocol.ts";

type Paired = { kind: "paired"; day: string; ordinal: number; workerStart: number };

type Fallback = { kind: "fallback"; day: string; runId: string };

export type BristolDispatch = Paired | Fallback;

// Called while the host and yard budget rows are locked, in the same transaction as the debit.
export function dispatchDeadline(request: Admission, mode: BristolDispatch | null, day: string) {
  return Effect.gen(function* () {
    const end = Date.parse(day + "T00:00:00Z") + 86400000;
    const destination = request.destination;

    if (destination.url.hostname !== "alshnedauto.com") return mode === null ? end : null;
    const sql = yield* SqlClient.SqlClient;

    if (mode === null)
      yield* sql`INSERT INTO crawl_budget.bristol_day(day,mode) VALUES(${day}::date,'independent') ON CONFLICT DO NOTHING`;

    const [policy] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ mode: Schema.String })),
    )(yield* sql`SELECT mode FROM crawl_budget.bristol_day WHERE day=${day}::date FOR UPDATE`);

    if (!mode) return policy?.mode === "independent" ? end : null;

    if (
      day !== mode.day ||
      destination.kind !== "inventory" ||
      destination.localYard !== "bristol" ||
      request.source !== "alshned" ||
      !isBristolDestination(destination.url.href)
    )
      return null;

    if (mode.kind === "fallback") {
      const held = yield* sql`UPDATE crawl_budget.bristol_day SET fallback_run=${mode.runId}::uuid
        WHERE day=${day}::date AND mode='vercel-only' AND sealed_documents IS NULL AND ordinary_run IS DISTINCT FROM ${mode.runId}::uuid
        AND (fallback_run IS NULL OR fallback_run=${mode.runId}::uuid) RETURNING day`;

      return held.length === 1 ? end : null;
    }

    const [bound] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ opened: Schema.Natural, worker: Schema.Natural })),
    )(
      yield* sql`SELECT d.opened_at::float8 AS opened,d.worker_start::float8 AS worker FROM crawl_budget.bristol_day d JOIN crawl_budget.bristol_slot s USING(day)
        WHERE d.day=${day}::date AND d.mode='paired' AND d.quarantine IS NULL AND d.sealed_documents IS NULL AND d.worker_start=${mode.workerStart} AND d.ordinary_run IS NOT NULL
        AND s.ordinal=${mode.ordinal} AND s.url=${destination.url.href} AND s.attempt=${request.id}::uuid AND s.ordinary_demand AND s.worker_demand AND s.sha256 IS NULL`,
    );

    return bound ? Math.min(end, bound.opened + 7200000, bound.worker + 7200000) : null;
  });
}
