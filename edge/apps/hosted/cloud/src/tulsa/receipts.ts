import {
  type TulsaDocumentReceipt,
  TulsaTranscript,
} from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { finish } from "../crawl-budget/authority.ts";
import { databaseTime } from "../crawl-budget/clock.ts";
import { Completion } from "../crawl-budget/protocol.ts";
import { TulsaDemand, tulsaDeadline } from "./pairing.ts";

export const TulsaSlotResult = Schema.Struct({
  demand: TulsaDemand,
  completion: Completion,
  receipt: Schema.NullOr(
    Schema.Struct({
      bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_097_152 })),
      sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      sentAt: Schema.Natural,
      receivedAt: Schema.Natural,
    }),
  ),
});

class UnverifiedTulsaDay extends Schema.TaggedError<UnverifiedTulsaDay>()("UnverifiedTulsaDay", {
  day: Schema.String,
  message: Schema.String,
}) {}

export function finishTulsaSlot(input: typeof TulsaSlotResult.Type, time = databaseTime) {
  return Effect.gen(function* () {
    const { demand, completion, receipt } =
      yield* Schema.decodeUnknownEffect(TulsaSlotResult)(input);

    const { day, ordinal, url } = demand;
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Require a real, matching physical charge before accepting or quarantining this slot.
        const linked =
          yield* sql`SELECT FROM crawl_budget.tulsa_slot s JOIN crawl_budget.attempt a ON a.id=s.attempt WHERE s.day=${day}::date AND s.ordinal=${ordinal} AND s.url=${url} AND s.attempt=${completion.id}::uuid AND a.stack='cloudflare' AND a.host_scope='host:chasencarsauto.com' AND a.yard_scope='yard:tulsa'`;

        if (!linked.length || !(yield* finish("cloudflare", completion, time))) return false;

        const [bound] = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              admitted: Schema.Natural,
              finished: Schema.Natural,
              opened: Schema.Natural,
              worker: Schema.Natural,
              sealed: Schema.Boolean,
              quarantine: Schema.NullOr(Schema.String),
              bytes: Schema.NullOr(Schema.Natural),
              sha256: Schema.NullOr(Schema.String),
              sent: Schema.NullOr(Schema.Natural),
              received: Schema.NullOr(Schema.Natural),
            }),
          ),
        )(
          yield* sql`SELECT (extract(epoch FROM a.admitted_at)*1000)::float8 AS admitted,(extract(epoch FROM a.finished_at)*1000)::float8 AS finished,
        d.opened_at::float8 AS opened,d.worker_start::float8 AS worker,d.sealed,d.quarantine,s.bytes,s.sha256,s.sent_at::float8 AS sent,s.received_at::float8 AS received
        FROM crawl_budget.tulsa_day d JOIN crawl_budget.tulsa_slot s USING(day) JOIN crawl_budget.attempt a ON a.id=s.attempt
        WHERE d.day=${day}::date AND d.mode='paired' AND s.ordinal=${ordinal} AND s.ordinary_demand AND s.worker_demand FOR UPDATE OF d,s`,
        );

        if (!bound) return false;
        const outcome = completion.outcome;
        const closed = bound.sha256 !== null;

        if (
          closed &&
          receipt &&
          bound.sha256 === receipt.sha256 &&
          bound.bytes === receipt.bytes &&
          bound.sent === receipt.sentAt &&
          bound.received === receipt.receivedAt
        )
          return bound.quarantine === null;

        if (bound.sealed || bound.quarantine !== null) return false;
        const end = tulsaDeadline(day, bound.opened, bound.worker);

        if (
          closed ||
          !receipt ||
          outcome.kind !== "response" ||
          outcome.status !== 200 ||
          outcome.challenge ||
          receipt.sentAt < bound.admitted ||
          receipt.sentAt >= Math.min(end, bound.admitted + 1000) ||
          receipt.receivedAt < receipt.sentAt ||
          receipt.receivedAt > bound.finished ||
          bound.finished >= end
        ) {
          yield* sql`UPDATE crawl_budget.tulsa_day SET quarantine='Rejected Tulsa physical observation or conflicting archive identity' WHERE day=${day}::date`;

          return false;
        }

        yield* sql`UPDATE crawl_budget.tulsa_slot SET bytes=${receipt.bytes},sha256=${receipt.sha256},sent_at=${receipt.sentAt},received_at=${receipt.receivedAt} WHERE day=${day}::date AND ordinal=${ordinal}`;

        return true;
      }),
    );
  });
}

// The caller provides the publication transaction. A later inventory failure must roll back the seal.
export function sealTulsaDay(
  day: string,
  workerStart: number,
  ordinaryRun: string,
  receipts: readonly TulsaDocumentReceipt[],
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const failure = new UnverifiedTulsaDay({
      day,
      message:
        "Tulsa publication requires six closed paired receipts from this UTC day and both bound runs.",
    });

    const run = yield* Schema.decodeUnknownEffect(TulsaTranscript)({
      day,
      workerStart,
      ordinaryRun,
      receipts,
    });

    const sealed = yield* sql`UPDATE crawl_budget.tulsa_day d SET sealed=true
      WHERE d.day=${day}::date AND d.mode='paired' AND d.worker_start=${workerStart} AND d.ordinary_run=${ordinaryRun}::uuid AND d.quarantine IS NULL
      AND (SELECT count(*) FROM jsonb_to_recordset(${JSON.stringify(run.receipts)}::jsonb) r(ordinal int,url text,attempt uuid,bytes int,sha256 text)
        JOIN crawl_budget.tulsa_slot s ON s.day=d.day AND s.ordinal=r.ordinal AND s.url=r.url AND s.attempt=r.attempt AND s.sha256=r.sha256 AND s.bytes=r.bytes
        JOIN crawl_budget.attempt a ON a.id=s.attempt WHERE s.ordinary_demand AND s.worker_demand AND a.stack='cloudflare' AND a.host_scope='host:chasencarsauto.com' AND a.yard_scope='yard:tulsa'
          AND a.outcome->>'kind'='response' AND a.outcome->>'status'='200' AND a.outcome->>'challenge'='false'
          AND a.admitted_at>=to_timestamp(greatest(d.opened_at,d.worker_start)/1000.0)
          AND a.finished_at<least(to_timestamp((least(d.opened_at,d.worker_start)+180000)/1000.0),((d.day+1)::timestamp AT TIME ZONE 'UTC'))
          AND a.admitted_at<=to_timestamp(s.sent_at/1000.0) AND to_timestamp(s.sent_at/1000.0)<a.admitted_at+interval '1 second'
          AND a.finished_at>=to_timestamp(s.received_at/1000.0))=6 RETURNING d.day`;

    if (sealed.length !== 1) return yield* failure;
  });
}
