import { TulsaControlUrls } from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission, Dispatch } from "../crawl-budget/protocol.ts";
import { tulsaLogicalKey } from "./native-identity.ts";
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
      !(
        (destination.kind === "inventory" && destination.localYard === "tulsa") ||
        (destination.kind === "group" &&
          destination.method === "GET" &&
          destination.localYards.length === 1 &&
          destination.localYards[0] === "tulsa")
      ) ||
      yard !== "yard:tulsa" ||
      !TulsaControlUrls.some((url) => url === destination.url.href)
    )
      return null;

    // Neither peer can complete six controls below the native pacing or ordinary reservation.
    const safeScopes = yield* sql`SELECT id FROM crawl_budget.scope
      WHERE id IN ('host:chasencarsauto.com','yard:tulsa') AND pacing_ms>=1600 AND vercel_reserve>=6`;

    if (safeScopes.length !== 2) return null;

    if (mode.kind === "fallback") {
      if ("native" in request) {
        const { native } = request;

        const ordinal = TulsaControlUrls.findIndex(
          (url, i) =>
            url === destination.url.href && native.logicalKeySha256 === tulsaLogicalKey(day, i),
        );

        if (native.runId !== mode.runId || ordinal < 0) return null;

        // The scope locks serialize retries. Once charged, even a lost acknowledgement spends this control.
        const history =
          yield* sql`SELECT n.logical_key_sha256 AS key FROM crawl_budget.native_attempt n
          JOIN crawl_budget.attempt a ON a.id=n.attempt_id
          WHERE n.source='chasencars' AND n.run_id=${mode.runId}::uuid AND a.stack='vercel'
          ORDER BY a.admitted_at LIMIT 7`;

        if (
          history.length !== ordinal ||
          history.some((row, i) => row.key !== tulsaLogicalKey(day, i))
        )
          return null;
      }

      const bound =
        yield* sql`UPDATE crawl_budget.tulsa_day SET ordinary_run=${mode.runId}::uuid WHERE day=${day}::date AND mode='vercel-only' AND (ordinary_run IS NULL OR ordinary_run=${mode.runId}::uuid) RETURNING day`;

      return bound.length === 1 ? end : null;
    }

    if (
      "native" in request &&
      request.native.logicalKeySha256 !== tulsaLogicalKey(day, mode.ordinal)
    )
      return null;
    const run = "native" in request ? request.native.runId : null;

    const [bound] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ worker: Schema.Natural, opened: Schema.Natural })),
    )(
      yield* sql`SELECT d.worker_start::float8 AS worker,d.opened_at::float8 AS opened FROM crawl_budget.tulsa_day d JOIN crawl_budget.tulsa_slot s USING(day)
      WHERE d.day=${day}::date AND d.mode='paired' AND d.quarantine IS NULL AND NOT d.sealed AND d.ordinary_run IS NOT NULL AND (${run}::uuid IS NULL OR d.ordinary_run=${run}::uuid) AND d.worker_start=${mode.workerStart}
      AND s.ordinal=${mode.ordinal} AND s.url=${destination.url.href} AND s.attempt=${request.id}::uuid AND s.ordinary_demand AND s.worker_demand AND s.sha256 IS NULL`,
    );

    return bound ? tulsaDeadline(day, bound.opened, bound.worker) : null;
  });
}
