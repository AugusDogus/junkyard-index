import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  BristolDocuments,
  BristolStep,
  ReceiptUnavailable,
  runBristolCensus,
} from "@junkyard-index/crawlers/bristol-census";
import { censusDigest } from "@junkyard-index/crawlers/bristol-archive";
import { documentJournal } from "../bristol/journal.ts";
import { liveDocument } from "../bristol/live-document.ts";
import { admit, finish } from "../crawl-budget/authority.ts";
import { crawlReceipts } from "./crawl-receipts.ts";
import { requestDatabase } from "./database.ts";

const Daily = Schema.Struct({ day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)) });

const previousInventory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT count(*)::int AS count FROM inventory.vehicle WHERE
    source = 'alshned' AND location_code = 'bristol' AND missing_since_at IS NULL`;

  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ count: Schema.Natural })]),
  )(rows);

  return row.count;
});

export class BristolDaily extends Cloudflare.Workflow<BristolDaily>()(
  "BristolDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const database = yield* requestDatabase;

    return (input: typeof Daily.Type) =>
      Effect.gen(function* () {
        const { day } = yield* Schema.decodeUnknownEffect(Daily)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        if (
          event.instanceId !== "bristol-" + day ||
          event.timestamp.toISOString().slice(0, 10) !== day
        )
          return yield* Effect.fail(
            "Bristol instance and UTC day must match the native start event.",
          );
        const startedAt = event.timestamp.getTime();

        const end = Math.min(
          startedAt + 2 * 60 * 60 * 1000,
          Date.parse(day + "T00:00:00Z") + 86400000,
        );

        const previous = yield* step.do({
          name: "previous-inventory",
          effect: previousInventory.pipe(Effect.provide(database)),
        });

        const result = yield* runBristolCensus({
          id: event.instanceId,
          startedAt,
          previousAcceptedCount: previous,
        }).pipe(
          Effect.provideService(BristolStep, (ordinal, _url, work) =>
            Effect.gen(function* () {
              if (ordinal > 0) yield* step.sleep("pace-" + ordinal, 2500);

              return yield* step.do({
                name: "document-" + ordinal,
                effect: work,
                retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
              });
            }),
          ),
          Effect.provideService(BristolDocuments, {
            read: (_run, ordinal, url) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;

                const failure = (message: string) =>
                  new ReceiptUnavailable({ ordinal, url, message });

                if (now < startedAt || now >= end)
                  return yield* failure("Bristol evidence window expired before origin admission.");
                const journal = documentJournal(bucket, day, ordinal, url);

                return yield* liveDocument(ordinal, url, journal, {
                  admit: (attempt) =>
                    admit("cloudflare", attempt).pipe(
                      Effect.provide(database),
                      Effect.mapError(() =>
                        failure(
                          `Unknown admission for ${attempt.id}. Inspect the ledger before retrying.`,
                        ),
                      ),
                    ),
                  finish: (completion) =>
                    finish("cloudflare", completion).pipe(
                      Effect.provide(database),
                      Effect.mapError(() =>
                        failure(
                          `Unconfirmed completion for ${completion.id}. Replay the immutable receipt.`,
                        ),
                      ),
                    ),
                  now: () => performance.now(),
                  send: (destination, init) => {
                    if (Date.now() >= end)
                      return Promise.reject(new Error("Bristol evidence window expired."));

                    return fetch(destination, init);
                  },
                });
              }),
          }),
        );

        const { rejections: _rejections, ...closed } = result;
        const digest = censusDigest(closed);
        const key = "live/bristol/" + day + "/census.json";
        yield* step.do({
          name: "store-census",
          effect: Effect.gen(function* () {
            const created = yield* bucket.put(key, JSON.stringify(closed), {
              onlyIf: { etagDoesNotMatch: "*" },
              customMetadata: { digest },
            });

            if (!created && (yield* bucket.head(key))?.customMetadata?.digest !== digest)
              return yield* Effect.fail(
                "Conflicting closed Bristol census. Reconcile before publication.",
              );
          }).pipe(Effect.provide(RuntimeContext.phantom)),
        });

        return {
          day,
          key,
          digest,
          vehicles: closed.vehicles.length,
          observedVins: closed.observedVins.length,
          ...closed.accounting,
        };
      }).pipe(Effect.orDie);
  }),
) {}
