import { PullapartStoredEnrichment } from "@junkyard-index/crawlers/pullapart-cache";
import type { PullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import type { PullapartRow } from "@junkyard-index/crawlers/pullapart-wire";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Schema } from "effect";
import { crawlReceipts } from "../infrastructure/crawl-receipts.ts";
import { requestDatabase } from "../infrastructure/database.ts";
import { loadPullapartCache } from "./cache.ts";
import { archivedJointDocument, jointDocument, workerDocument } from "../joint-demand/document.ts";
import { nativeBucket } from "../native-archive/bucket.ts";
import { archivePullapartDocument } from "./document.ts";
import { checkedSeal } from "./workflow-make.ts";
import { requestHash } from "./receipt.ts";
import {
  type PullapartDay,
  type PullapartRun,
  type PullapartYardRun,
  workflowError,
} from "./workflow-run.ts";
import { checkpoint, pacedStep, type PullapartStep } from "./workflow-steps.ts";
import { objectDigest, workflowStore } from "./workflow-store.ts";

export const liveEnabled = Config.Boolean("PULLAPART_LIVE_ENABLED").pipe(Config.withDefault(false));

export const workflowContext = Effect.gen(function* () {
  const bucket = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
    Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
  );

  const database = yield* requestDatabase;
  const live = yield* liveEnabled;
  const store = workflowStore(bucket);

  const native = nativeBucket(bucket);

  const archive =
    (input: PullapartDay & Pick<PullapartRun, "workerRunId">) => (request: PullapartRequest) =>
      Effect.gen(function* () {
        if (input.mode === "archive")
          return yield* archivePullapartDocument(bucket, input.day, request);

        if (!input.workerRunId)
          return yield* workflowError("Missing enrolled Pull-A-Part Worker run UUID.");

        return yield* archivedJointDocument(input.day, input.workerRunId, request, native).pipe(
          Effect.provide(database),
        );
      });

  const acquire =
    (step: PullapartStep, input: PullapartDay & Pick<PullapartRun, "workerRunId">) =>
    (request: PullapartRequest) =>
      Effect.gen(function* () {
        if (input.mode === "archive") return null;

        if (!live || !input.workerRunId)
          return yield* workflowError("Live Pull-A-Part dispatch requires an enrolled Worker run.");

        return yield* pacedStep(
          {
            run: (name, work) => checkpoint(step, name, work),
            sleepUntil: (name, at) => step.sleepUntil(name, at),
          },
          input.day,
          "request-" + requestHash(input.day, request),
          jointDocument(
            input.day,
            request,
            { side: "worker", workerRunId: input.workerRunId },
            native,
          ).pipe(
            Effect.flatMap((reply) => workerDocument(request, reply)),
            Effect.flatMap(checkedSeal),
            Effect.provide(database),
          ),
        );
      });

  return { acquire, archive, store, database, live };
});

export type WorkflowContext = Effect.Success<typeof workflowContext>;

const cacheDocument = Schema.Struct({
  rowsDigest: Schema.String,
  records: Schema.Array(PullapartStoredEnrichment),
});

export function cacheForMake(context: WorkflowContext, input: PullapartYardRun, makeId: number) {
  const key = `inputs/pullapart/${input.day}/${input.locationId}/cache/${makeId}.json`;

  return (rows: readonly PullapartRow[]) =>
    Effect.gen(function* () {
      const rowsDigest = objectDigest(
        JSON.stringify(rows.map((row) => [row.vin, row.locID, row.ticketID, row.lineID])),
      );

      if (input.mode === "live" && !(yield* context.store.exists(key))) {
        const records = yield* loadPullapartCache(rows).pipe(Effect.provide(context.database));
        yield* context.store.put(key, JSON.stringify({ rowsDigest, records }));
      }

      const saved = yield* context.store.get(key, cacheDocument);

      if (saved.rowsDigest !== rowsDigest)
        return yield* workflowError(
          "Pull-A-Part cached enrichment input list differs from its sealed make page.",
        );

      return saved.records;
    });
}
