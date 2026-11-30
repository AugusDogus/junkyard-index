import { TulsaControlUrls } from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Dispatch } from "../crawl-budget/protocol.ts";
import type { Admission } from "../crawl-budget/protocol.ts";
import { tulsaDeadline } from "./pairing.ts";

// The caller holds the charged host and physical yard rows.
export function tulsaDispatchDeadline(
  request: Admission,
  mode: Dispatch | null,
  day: string,
  yard: string | null,
) {
  return Effect.gen(function* () {
    const end = Date.parse(day + "T00:00:00Z") + 86_400_000;
    const sql = yield* SqlClient.SqlClient;

    if (!mode)
      yield* sql`INSERT INTO crawl_budget.tulsa_day(day,mode) VALUES(${day}::date,'independent') ON CONFLICT DO NOTHING`;

    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ mode: Schema.String })),
    )(yield* sql`SELECT mode FROM crawl_budget.tulsa_day WHERE day=${day}::date FOR UPDATE`);

    if (!mode) return row?.mode === "independent" ? end : null;
    const destination = request.destination;

    if (
      mode.yard !== "tulsa" ||
      day !== mode.day ||
      request.source !== "chasencars" ||
      destination.kind !== "inventory" ||
      destination.localYard !== "tulsa" ||
      yard !== "yard:tulsa" ||
      !TulsaControlUrls.some((url) => url === destination.url.href)
    )
      return null;

    // Neither peer can complete six controls below the native pacing or ordinary reservation.
    const safeScopes = yield* sql`SELECT id FROM crawl_budget.scope
      WHERE id IN ('host:chasencarsauto.com','yard:tulsa') AND pacing_ms>=1600 AND vercel_reserve>=6`;

    if (safeScopes.length !== 2) return null;

    if (mode.kind === "fallback") {
      const bound =
        yield* sql`UPDATE crawl_budget.tulsa_day SET ordinary_run=${mode.runId}::uuid WHERE day=${day}::date AND mode='vercel-only' AND (ordinary_run IS NULL OR ordinary_run=${mode.runId}::uuid) RETURNING day`;

      return bound.length === 1 ? end : null;
    }

    const [bound] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ worker: Schema.Natural, opened: Schema.Natural })),
    )(
      yield* sql`SELECT d.worker_start::float8 AS worker,d.opened_at::float8 AS opened FROM crawl_budget.tulsa_day d JOIN crawl_budget.tulsa_slot s USING(day)
      WHERE d.day=${day}::date AND d.mode='paired' AND d.quarantine IS NULL AND NOT d.sealed AND d.ordinary_run IS NOT NULL AND d.worker_start=${mode.workerStart}
      AND s.ordinal=${mode.ordinal} AND s.url=${destination.url.href} AND s.attempt=${request.id}::uuid AND s.ordinary_demand AND s.worker_demand AND s.sha256 IS NULL`,
    );

    return bound ? tulsaDeadline(day, bound.opened, bound.worker) : null;
  });
}
