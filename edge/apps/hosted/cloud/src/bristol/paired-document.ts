import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import type { Completion } from "../crawl-budget/protocol.ts";
import { admitBristolPair, finish } from "../crawl-budget/authority.ts";
import { databaseTime } from "../crawl-budget/clock.ts";
import { liveDocument, type DocumentJournal } from "./live-document.ts";
import { InvalidStoredObservation } from "./journal.ts";
import type { Received } from "./transport.ts";
import { registerBristolDemand } from "./pairing.ts";

const hash = (html: string) => createHash("sha256").update(html).digest("hex");

function finishBristolSlot(
  day: string,
  ordinal: number,
  completion: Completion,
  received: Received,
  time = databaseTime,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!(yield* finish("cloudflare", completion, time))) return false;

        if (received.observation.rejection !== null) {
          yield* sql`UPDATE crawl_budget.bristol_day SET quarantine=coalesce(quarantine,'Bristol physical response was rejected.') WHERE day=${day}::date AND sealed_documents IS NULL`;

          return true;
        }

        const digest = hash(received.html),
          bytes = Buffer.byteLength(received.html);

        const matches =
          yield* sql`UPDATE crawl_budget.bristol_slot SET sha256=${digest},bytes=${bytes}
        WHERE day=${day}::date AND ordinal=${ordinal} AND attempt=${completion.id}::uuid AND (sha256 IS NULL OR (sha256=${digest} AND bytes=${bytes}))
        AND EXISTS (SELECT FROM crawl_budget.bristol_day WHERE day=${day}::date AND mode='paired' AND quarantine IS NULL) RETURNING ordinal`;

        return matches.length === 1;
      }),
    );
  });
}

export function pairedWorkerDocument(
  day: string,
  startedAt: number,
  ordinal: number,
  url: string,
  ports: {
    journal: (id: string) => Pick<DocumentJournal, "save"> & {
      prior: (
        attempt: string,
      ) => Effect.Effect<Received | null, ReceiptUnavailable | InvalidStoredObservation>;
    };
    send: (url: string, init: RequestInit) => Promise<Response>;
    mono: () => number;
    wall: () => number;
  },
  time = databaseTime,
) {
  const failure = (message: string) => new ReceiptUnavailable({ ordinal, url, message });

  return Effect.gen(function* () {
    const bound = yield* registerBristolDemand(
      day,
      ordinal,
      url,
      { side: "cloudflare", startedAt },
      time,
    );

    if (bound.state !== "paired")
      return yield* failure(
        bound.state === "waiting"
          ? "Bristol is waiting for the matching ordinary demand."
          : "Bristol paired run is fenced or expired.",
      );
    const journal = ports.journal(bound.id);
    const sql = yield* SqlClient.SqlClient;

    const result = yield* liveDocument(
      ordinal,
      url,
      {
        intent: Effect.succeed(bound.id),
        save: journal.save,
        prior: (id) =>
          journal.prior(id).pipe(
            Effect.flatMap((object) => {
              if (
                bound.sha256 !== null &&
                (!object ||
                  object.observation.rejection !== null ||
                  hash(object.html) !== bound.sha256 ||
                  Buffer.byteLength(object.html) !== bound.bytes)
              )
                return new InvalidStoredObservation({
                  message: "Bristol Worker read a missing or changed closed body.",
                });

              return Effect.succeed(object);
            }),
            Effect.catchTag("InvalidStoredObservation", (error) =>
              sql`UPDATE crawl_budget.bristol_day SET quarantine=coalesce(quarantine,${error.message}) WHERE day=${day}::date AND sealed_documents IS NULL`.pipe(
                Effect.mapError(() => failure("Unable to quarantine the corrupt Bristol receipt.")),
                Effect.andThen(failure(error.message)),
              ),
            ),
          ),
      },
      {
        admit: (attempt) =>
          admitBristolPair(attempt, { day, ordinal, workerStart: startedAt }, time).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError(() => failure("Unknown paired grant. Reconcile the retained attempt.")),
          ),
        finish: (receipt, received) =>
          finishBristolSlot(day, ordinal, receipt, received, time).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError(() =>
              failure("Unknown paired completion. Replay the immutable receipt."),
            ),
          ),
        now: ports.mono,
        send: (to, init) =>
          ports.wall() >= bound.expiresAt
            ? Promise.reject(new Error("Bristol paired dispatch window expired."))
            : ports.send(to, init),
      },
    );

    if (ports.wall() >= bound.expiresAt)
      return yield* failure("Bristol response missed the paired evidence window.");

    return result;
  });
}

export const bristolMode = (day: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Array(
        Schema.Struct({ mode: Schema.Literals(["independent", "paired", "vercel-only"]) }),
      ),
    )(yield* sql`SELECT mode FROM crawl_budget.bristol_day WHERE day=${day}::date`);

    return row?.mode ?? "independent";
  });

// Call inside the inventory publication transaction. An open, fallback or unsolicited transcript cannot earn a paired publication.
export function sealBristolPair(day: string, startedAt: number, documents: number) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const accepted = yield* sql`UPDATE crawl_budget.bristol_day d SET sealed_documents=${documents}
      WHERE d.day=${day}::date AND mode='paired' AND worker_start=${startedAt} AND ordinary_run IS NOT NULL AND quarantine IS NULL
      AND (sealed_documents IS NULL OR sealed_documents=${documents})
      AND (SELECT count(*) FROM crawl_budget.bristol_slot s WHERE s.day=d.day)=${documents}
      AND (SELECT count(*) FROM crawl_budget.bristol_slot s JOIN crawl_budget.attempt a ON a.id=s.attempt
           WHERE s.day=d.day AND s.ordinal<${documents} AND s.sha256 IS NOT NULL AND s.ordinary_demand AND s.worker_demand
             AND a.stack='cloudflare' AND a.finished_at IS NOT NULL AND a.outcome->>'status'='200' AND a.outcome->>'challenge'='false'
             AND a.admitted_at>=to_timestamp(least(d.opened_at,d.worker_start)/1000.0)
             AND a.finished_at<least(to_timestamp((least(d.opened_at,d.worker_start)+7200000)/1000.0), ((d.day+1)::timestamp AT TIME ZONE 'UTC')))=${documents}
      RETURNING d.day`;

    if (accepted.length !== 1)
      return yield* new ReceiptUnavailable({
        ordinal: documents,
        url: "Bristol closure",
        message: "Fenced or incomplete paired transcript. Preserve the previous census.",
      });
  });
}
