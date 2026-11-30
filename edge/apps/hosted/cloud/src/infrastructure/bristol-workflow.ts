import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Exit, Schema } from "effect";
import { createHash } from "node:crypto";
import {
  BristolManifest,
  BristolReplay,
  censusDigest,
} from "@junkyard-index/crawlers/bristol-archive";
import {
  BristolDocuments,
  BristolStep,
  ReceiptUnavailable,
  runBristolCensus,
} from "@junkyard-index/crawlers/bristol-census";

const receipts = Cloudflare.R2.Bucket("CrawlReceipts", {});

export class BristolCrawl extends Cloudflare.Workflow<BristolCrawl>()(
  "BristolCrawl",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const load = (key: string, digest: string, maxBytes: number) =>
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size < 1 || object.size > maxBytes)
          return yield* Effect.fail("Object missing or outside byte bound.");
        const bytes = yield* object.bytes();

        if (
          bytes.length !== object.size ||
          createHash("sha256").update(bytes).digest("hex") !== digest
        )
          return yield* Effect.fail("Receipt checksum differs from its immutable address.");

        return yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          catch: () => "Invalid UTF-8 receipt.",
        });
      }).pipe(Effect.provide(RuntimeContext.phantom));

    return (input: typeof BristolReplay.Type) =>
      Effect.gen(function* () {
        const replay = yield* Schema.decodeUnknownEffect(BristolReplay)(input);
        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const prefix = "archive/bristol/" + replay.archive;

        const manifest = yield* Effect.cachedWithTTL(
          load(
            prefix + "/manifest/" + replay.manifestDigest,
            replay.manifestDigest,
            32 * 1024 * 1024,
          ).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(BristolManifest))),
          ),
          (exit) => (Exit.isSuccess(exit) ? "2 hours" : 0),
        );

        const result = yield* runBristolCensus({
          id: replay.archive,
          startedAt: replay.startedAt,
          previousAcceptedCount: null,
        }).pipe(
          Effect.provideService(BristolDocuments, {
            read: (_, ordinal, url) =>
              Effect.gen(function* () {
                const rows = yield* manifest;
                const row = rows[ordinal];

                if (rows.length !== replay.documents || !row || row.url !== url)
                  return yield* Effect.fail(
                    "Manifest length or native destination differs from traversal.",
                  );

                const raw = yield* load(
                  prefix + "/" + ordinal + "/" + row.sha256,
                  row.sha256,
                  row.bytes,
                );

                if (Buffer.byteLength(raw) !== row.bytes)
                  return yield* Effect.fail("Document length differs from manifest.");

                return raw;
              }).pipe(
                Effect.mapError(
                  () =>
                    new ReceiptUnavailable({
                      ordinal,
                      url,
                      message:
                        "Missing, invalid or changed Bristol receipt. Restore the pinned archive.",
                    }),
                ),
              ),
          }),
          Effect.provideService(BristolStep, (ordinal, url, work) =>
            step.do({
              name:
                "document-" +
                ordinal +
                "-" +
                createHash("sha256").update(url).digest("hex").slice(0, 16),
              effect: work,
              retries: { limit: 3, delay: "15 seconds", backoff: "constant" },
            }),
          ),
        );

        const { rejections: _rejections, ...actual } = result;

        const count =
          1 +
          actual.accounting.recordsProcessed +
          2 * Math.ceil(actual.accounting.recordsProcessed / 24);

        if (replay.documents !== count)
          return yield* Effect.fail("Unused Bristol receipts after the closing collection.");

        return {
          archive: replay.archive,
          documents: count,
          digest: censusDigest(actual),
          accepted: actual.vehicles.length,
          observedVins: actual.observedVins.length,
          yards: actual.yards.length,
          ...actual.accounting,
        };
      }).pipe(Effect.orDie);
  }),
) {}
