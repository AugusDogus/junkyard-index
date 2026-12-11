import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Clock, Effect, Schema } from "effect";
import { previousBristolAcceptedCount } from "../bristol/accepted-baseline.ts";
import {
  BristolDocuments,
  BristolStep,
  ReceiptUnavailable,
  runBristolCensus,
} from "@junkyard-index/crawlers/bristol-census";
import { censusDigest } from "@junkyard-index/crawlers/bristol-archive";
import { publishBristol } from "../bristol/publish.ts";
import { pairedWorkerDocument, bristolMode } from "../bristol/paired-document.ts";
import { bodyJournal, pairedReceiptKey, documentJournal } from "../bristol/journal.ts";
import { liveDocument } from "../bristol/live-document.ts";
import { admit, finish } from "../crawl-budget/authority.ts";
import { requireRunnableSource } from "../source-pause.ts";
import { crawlReceipts } from "./crawl-receipts.ts";
import { requestDatabase } from "./database.ts";

const Daily = Schema.Struct({ day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)) });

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

        yield* step.do({
          name: "source-pause-admission",
          effect: Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => requireRunnableSource("alshned", now)),
            Effect.provide(database),
          ),
        });

        const end = Math.min(
          startedAt + 2 * 60 * 60 * 1000,
          Date.parse(day + "T00:00:00Z") + 86400000,
        );

        const previous = yield* step.do({
          name: "previous-accepted-census",
          effect: previousBristolAcceptedCount.pipe(Effect.provide(database)),
        });

        const mode = yield* step.do({
          name: "physical-transport-mode",
          effect: bristolMode(day).pipe(Effect.provide(database)),
        });

        if (mode === "vercel-only")
          return yield* Effect.fail("Bristol is fenced for direct Vercel fallback.");
        let documents = 0;

        const result = yield* runBristolCensus({
          id: event.instanceId,
          startedAt,
          previousAcceptedCount: previous,
        }).pipe(
          Effect.provideService(BristolStep, (ordinal, _url, work) =>
            Effect.gen(function* () {
              documents = ordinal + 1;

              if (ordinal > 0) yield* step.sleep("pace-" + ordinal, 2500);

              return yield* step.do({
                name: "document-" + ordinal,
                effect: work,
                retries: {
                  limit: mode === "paired" ? 120 : 2,
                  delay: "5 seconds",
                  backoff: "constant",
                },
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

                if (mode === "paired")
                  return yield* pairedWorkerDocument(day, startedAt, ordinal, url, {
                    journal: (id) =>
                      bodyJournal(bucket, pairedReceiptKey(day, ordinal, id), ordinal, url),
                    send: (to, init) => fetch(to, init),
                    wall: () => Date.now(),
                    mono: () => performance.now(),
                  }).pipe(Effect.provide(database));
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

        const publication = yield* step.do({
          name: "publish-census",
          effect: Effect.gen(function* () {
            const object = yield* bucket.get(key);

            if (!object || object.customMetadata?.digest !== digest)
              return yield* Effect.fail(
                "Bristol closure is missing or has a conflicting digest. Inspect the dated R2 receipt.",
              );
            const raw = yield* object.text();

            return yield* publishBristol(
              { day, startedAt, digest },
              raw,
              mode === "paired" ? documents : undefined,
            ).pipe(Effect.provide(database));
          }).pipe(Effect.provide(RuntimeContext.phantom)),
        });

        return {
          ...publication,
          key,
          vehicles: publication.accepted,
          observedVins: publication.observed,
          ...closed.accounting,
        };
      }).pipe(Effect.orDie);
  }),
) {}
