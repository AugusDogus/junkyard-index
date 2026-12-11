import { createHash } from "node:crypto";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import type { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import type { Received } from "./transport.ts";
import { SqlClient } from "effect/sql";
import { pairedReceiptKey, type InvalidStoredObservation } from "./journal.ts";
import { registerBristolDemand, type BristolDemand } from "./pairing.ts";
import { databaseTime } from "../crawl-budget/clock.ts";

const headers = { "cache-control": "private, no-store, no-transform" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers });

export function ordinaryDocument(
  demand: BristolDemand,
  read: (
    key: string,
    ordinal: number,
    url: string,
    id: string,
  ) => Effect.Effect<Received | null, ReceiptUnavailable | InvalidStoredObservation>,
  time = databaseTime,
) {
  return Effect.gen(function* () {
    const { day, ordinal, runId, url } = demand;
    const bound = yield* registerBristolDemand(day, ordinal, url, { side: "vercel", runId }, time);

    if (bound.state === "fenced") return empty(409);

    if (bound.state === "waiting" || bound.sha256 === null || bound.bytes === null)
      return empty(202);
    const sql = yield* SqlClient.SqlClient;

    const reject = (cause: string) =>
      sql`UPDATE crawl_budget.bristol_day SET quarantine=coalesce(quarantine,${cause}) WHERE day=${day}::date AND mode='paired' AND sealed_documents IS NULL`.pipe(
        Effect.as(empty(409)),
      );

    const object = yield* read(
      pairedReceiptKey(day, ordinal, bound.id),
      ordinal,
      url,
      bound.id,
    ).pipe(Effect.catchTag("InvalidStoredObservation", () => Effect.succeed(null)));

    if (!object || object.observation.rejection !== null)
      return yield* reject("Bristol read-through found a missing or rejected closed body.");
    const bytes = new TextEncoder().encode(object.html);

    if (
      bytes.byteLength !== bound.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== bound.sha256
    )
      return yield* reject("Bristol read-through found a changed closed body.");

    const released = yield* sql`SELECT FROM crawl_budget.bristol_day d
      JOIN crawl_budget.bristol_slot s USING(day) JOIN crawl_budget.attempt a ON a.id=s.attempt
      WHERE d.day=${day}::date AND d.mode='paired' AND d.ordinary_run=${runId}::uuid
        AND d.worker_start=${bound.workerStart} AND d.quarantine IS NULL
        AND s.ordinal=${ordinal} AND s.url=${url} AND s.attempt=${bound.id}::uuid
        AND s.ordinary_demand AND s.worker_demand AND s.bytes=${bytes.byteLength} AND s.sha256=${bound.sha256}
        AND a.stack='cloudflare' AND a.finished_at IS NOT NULL AND a.outcome->>'status'='200'
        AND a.outcome->>'challenge'='false' AND a.finished_at < to_timestamp(${bound.expiresAt}/1000.0)`;

    if (!released.length || (yield* time) >= bound.expiresAt) return empty(409);

    return HttpServerResponse.uint8Array(bytes, {
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-length": String(bytes.byteLength),
        "x-bristol-day": day,
        "x-bristol-run": runId,
        "x-bristol-ordinal": String(ordinal),
        "x-bristol-url": url,
        "x-bristol-attempt": bound.id,
        "x-bristol-sha256": bound.sha256,
      },
    });
  });
}
