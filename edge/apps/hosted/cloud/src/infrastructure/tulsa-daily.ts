import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import {
  ChaseDocuments,
  ChaseReceiptUnavailable,
  runChaseCensus,
} from "@junkyard-index/crawlers/chasencars-census";
import { TulsaDocumentReceipt } from "@junkyard-index/crawlers/tulsa-transcript";
import { UtcBudgetDay } from "../crawl-budget/protocol.ts";
import { previousCensusCount } from "../inventory-census/accepted-baseline.ts";
import { nativeBucket } from "../native-archive/bucket.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { acquireTulsaDocument } from "../tulsa/document.ts";
import { tulsaNativeAttempt } from "../tulsa/native-identity.ts";
import { publishTulsa } from "../tulsa/publish.ts";
import { sealTulsaDay } from "../tulsa/receipts.ts";
import { crawlReceipts } from "./crawl-receipts.ts";
import { requestDatabase } from "./database.ts";

const Trigger = Schema.Struct({ day: UtcBudgetDay, runId: Schema.String.check(Schema.isUUID(4)) });

export class TulsaDaily extends Cloudflare.Workflow<TulsaDaily>()(
  "TulsaDaily",
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const bucket = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const archive = nativeBucket(bucket);

    return (input: typeof Trigger.Type) =>
      Effect.gen(function* () {
        const { day, runId } = yield* Schema.decodeUnknownEffect(Trigger)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        if (
          event.instanceId !== "tulsa-" + day ||
          event.timestamp.toISOString().slice(0, 10) !== day
        )
          return yield* Effect.fail(
            "Tulsa workflow instance or start day differs from its ordinary trigger.",
          );
        const workerStart = event.timestamp.getTime();
        const end = Math.min(workerStart + 180000, Date.parse(day + "T00:00:00Z") + 86400000);

        const previous = yield* step.do({
          name: "previous-publication",
          effect: previousCensusCount("chasencars", "tulsa").pipe(Effect.provide(database)),
        });

        const transcript = yield* step.do({
          name: "paired-controls",
          retries: { limit: 0, delay: "1 second" },
          effect: Effect.gen(function* () {
            const receipts: TulsaDocumentReceipt[] = [];

            const origin = {
              send: (url: string, init: RequestInit) => fetch(url, init),
              wall: () => Date.now(),
              mono: () => performance.now(),
            };

            yield* runChaseCensus(previous).pipe(
              Effect.provideService(ChaseDocuments, {
                read: (ordinal, url) =>
                  Effect.gen(function* () {
                    const demand = { day, ordinal, url };

                    const error = new ChaseReceiptUnavailable({
                      ordinal,
                      url,
                      message:
                        "Tulsa paired slot is fenced, unavailable or expired. Retain the prior census.",
                    });

                    while (Date.now() < end) {
                      const row = yield* acquireTulsaDocument(
                        demand,
                        { side: "cloudflare", startedAt: workerStart, runId },
                        archive,
                        origin,
                      ).pipe(Effect.mapError(() => error));

                      if (row.status === 409) return yield* error;

                      if (row.status === 200) {
                        if (row.runId !== runId) return yield* error;

                        const receipt = yield* Schema.decodeUnknownEffect(TulsaDocumentReceipt)({
                          ...demand,
                          attempt: row.attemptId,
                          bytes: row.bytes.length,
                          sha256: row.sha256,
                        }).pipe(Effect.mapError(() => error));

                        receipts.push(receipt);

                        return yield* Effect.try({
                          try: () => new TextDecoder("utf-8", { fatal: true }).decode(row.bytes),
                          catch: () => error,
                        });
                      }

                      yield* Effect.sleep("1 second");
                    }

                    return yield* error;
                  }),
              }),
            );

            return receipts;
          }).pipe(Effect.provide(database)),
        });

        return yield* step.do({
          name: "publish",
          effect: publishTulsa(
            { day, workerStart, ordinaryRun: runId, receipts: transcript },
            (r) =>
              readNativeAttempt(
                tulsaNativeAttempt({ day, ordinal: r.ordinal, url: r.url }, runId, r.attempt),
                archive,
              ).pipe(
                Effect.flatMap((result) =>
                  result.kind === "document"
                    ? Effect.succeed(result.bytes)
                    : Effect.fail("Tulsa receipt lacks its body."),
                ),
              ),
            (r) => sealTulsaDay(r.day, r.workerStart, r.ordinaryRun, r.receipts),
          ).pipe(Effect.provide(database)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
