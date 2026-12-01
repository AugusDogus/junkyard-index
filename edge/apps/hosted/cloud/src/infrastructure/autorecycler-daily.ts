import * as Cloudflare from "alchemy/Cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  AutoRecyclerInvocation,
  autoRecyclerDigest,
  autoRecyclerResponseBody,
  openAutoRecyclerArchive,
} from "@junkyard-index/crawlers/autorecycler-archive";
import { encodeArioWindow, runAutoRecyclerDay } from "@junkyard-index/crawlers/autorecycler-daily";
import { crawlReceipts } from "./crawl-receipts.ts";
import { requestDatabase } from "./database.ts";

const priorRows = Schema.Array(
  Schema.Struct({ code: Schema.NonEmptyString, count: Schema.Natural }),
);

const previousCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(priorRows)(
    yield* sql`SELECT location_code AS code, count(*)::float8 AS count
    FROM inventory.vehicle WHERE source='autorecycler' AND missing_since_at IS NULL GROUP BY location_code ORDER BY location_code`,
  );
});

export class AutoRecyclerDaily extends Cloudflare.Workflow<AutoRecyclerDaily>()(
  "AutoRecyclerDaily",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const database = yield* requestDatabase;

    const read = (key: string, max: number) =>
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size < 1 || object.size > max)
          return yield* Effect.fail("Missing or oversized AutoRecycler R2 receipt: " + key);

        return yield* object.bytes();
      }).pipe(Effect.provide(RuntimeContext.phantom));

    const store = (key: string, value: string) =>
      Effect.gen(function* () {
        const digest = autoRecyclerDigest(value);

        const created = yield* bucket.put(key, value, {
          onlyIf: { etagDoesNotMatch: "*" },
          customMetadata: { digest },
        });

        if (!created && (yield* bucket.head(key))?.customMetadata?.digest !== digest)
          return yield* Effect.fail("Conflicting immutable AutoRecycler R2 object: " + key);

        return digest;
      }).pipe(Effect.provide(RuntimeContext.phantom));

    return (raw: AutoRecyclerInvocation) =>
      Effect.gen(function* () {
        const input = yield* Schema.decodeUnknownEffect(AutoRecyclerInvocation)(raw, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        if (event.instanceId !== "autorecycler-" + input.day + "-" + input.runId)
          return yield* Effect.fail(
            "AutoRecycler Workflow identity differs from the closed source archive",
          );
        const root = "live/autorecycler/" + input.day + "/" + input.runId;

        const archive = openAutoRecyclerArchive(
          input,
          yield* read(root + "/manifest/" + input.manifest, 2097152),
        );

        const previous = yield* step.do({
          name: "previous-published-yard-counts",
          effect: previousCounts.pipe(Effect.provide(database)),
        });

        const partKeys: string[] = [];

        const checkpoint = (path: string, value: string) =>
          Effect.runPromise(
            step.do({
              name: "stage-" + autoRecyclerDigest(path),
              effect: store(path, value),
            }),
          );

        const verdict = yield* runAutoRecyclerDay({
          runId: input.runId,
          asOf: archive.archive.asOf,
          previous: new Map(previous.map((row) => [row.code, row.count])),
          read: async (request) => {
            const receipt = archive.read(request);

            return autoRecyclerResponseBody(
              receipt,
              await Effect.runPromise(read(root + "/body/" + receipt.sha256, receipt.bytes)),
            );
          },
          saveWindow: async (key, window) => {
            await checkpoint(root + "/window/" + key, encodeArioWindow(window));
          },
          readWindow: async (key) =>
            new TextDecoder("utf-8", { fatal: true }).decode(
              await Effect.runPromise(read(root + "/window/" + key, 16777216)),
            ),
          stage: async (key, vehicles, observations) => {
            const parts = Math.max(
              1,
              Math.ceil(vehicles.length / 1000),
              Math.ceil(observations.length / 1000),
            );

            for (let i = 0; i < parts; i++) {
              const body = JSON.stringify({
                vehicles: vehicles.slice(i * 1000, (i + 1) * 1000),
                observations: observations.slice(i * 1000, (i + 1) * 1000),
              });

              const path = root + "/staging/" + key + "/" + i;
              const sha256 = await checkpoint(path, body);
              partKeys.push(path + "#" + sha256);
            }
          },
        });

        archive.close();

        const closure = JSON.stringify({
          manifest: input.manifest,
          previous,
          parts: partKeys,
          verdict,
        });

        const digest = yield* step.do({
          name: "seal-private-census",
          effect: store(root + "/closure", closure),
        });

        return {
          runId: input.runId,
          day: input.day,
          digest,
          vehicles: verdict.vehicles,
          yards: verdict.eligible.length,
          preserved: verdict.preserved.length,
          parts: partKeys.length,
        };
      }).pipe(Effect.orDie);
  }),
) {}
