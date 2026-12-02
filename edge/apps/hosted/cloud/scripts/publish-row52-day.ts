// Run on the private day-close host with its scoped PG login and immutable R2 export.
import { readFile, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { DayHead, refuse } from "../src/row52/closure.ts";
import { publishRow52Day } from "../src/row52/day.ts";

const read = (path: string, max: number) =>
  Effect.tryPromise({
    try: async () => {
      const file = await stat(path);

      if (!file.isFile() || file.size <= 0 || file.size > max)
        throw new Error("Invalid Row52 evidence size.");

      return new Uint8Array(await readFile(path));
    },
    catch: () => refuse("Could not read the bounded Row52 evidence at " + path),
  });

const authority = Schema.Struct({
  head: DayHead,
  sourceRun: Schema.Struct({
    id: Schema.NonEmptyString,
    runId: DayHead.fields.runId,
    source: Schema.Literal("row52"),
    status: Schema.Literal("success"),
    acceptanceStatus: Schema.Literal("accepted"),
    nextCursor: Schema.Struct({
      source: Schema.Literal("row52"),
      nativeReceipt: Schema.Struct({
        sha256: DayHead.fields.manifestSha256,
        ordinal: Schema.Natural,
      }),
    }),
  }),
});

await Effect.runPromise(
  Effect.gen(function* () {
    const root = resolve(yield* Config.String("ROW52_CLOSED_EXPORT"));

    const record = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(authority))(
      new TextDecoder().decode(yield* read(join(root, "authority.json"), 16384)),
    );

    const { head, sourceRun } = record;

    if (head.runId !== sourceRun.runId || sourceRun.id !== head.runId + ":row52")
      return yield* refuse("The accepted Turso row belongs to another run.");
    const manifest = yield* read(join(root, "manifest.json"), 4 * 1024 * 1024);
    const traffic = yield* read(join(root, "traffic.json"), 4 * 1024 * 1024);
    const url = yield* Config.Redacted("PG_ROW52_PUBLISH_URL");

    const receipt = yield* publishRow52Day(
      head,
      manifest,
      sourceRun.nextCursor.nativeReceipt,
      traffic,
      (sha) => read(join(root, "checkpoints", sha + ".json"), 1024 * 1024),
      {
        readIfSize: (key, size) => read(join(root, key), size),
      },
    ).pipe(Effect.provide(PgClient.layer({ url, prepare: false, maxConnections: 1 })));

    yield* Effect.logInfo("Published verified Row52 inventory", { receipt });
  }),
);
