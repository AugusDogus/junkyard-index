import { join } from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { WrenchApartArchiveError } from "@junkyard-index/crawlers/wrenchapart-census";
import { Config, Effect } from "effect";
import { closeOrdinaryWrenchApart } from "../src/wrenchapart/ordinary.ts";
import { publishWrenchApartArchive } from "../src/wrenchapart/publish.ts";

const read = (file: string, maximum: number) =>
  Effect.tryPromise({
    try: async () => {
      const blob = Bun.file(file);

      if (blob.size === 0 || blob.size > maximum) throw new Error("Unexpected size.");

      return new Uint8Array(await blob.slice(0, maximum + 1).arrayBuffer());
    },
    catch: () =>
      new WrenchApartArchiveError({
        message: "Cannot read bounded Wrench-A-Part evidence file " + file,
      }),
  });

NodeRuntime.runMain(
  Effect.gen(function* () {
    const [, , root, acceptedSha256, control] = process.argv;

    if (!root || !acceptedSha256 || !/^[a-f0-9]{64}$/.test(acceptedSha256) || !control)
      return yield* Effect.fail(
        new Error(
          "Pass the private Wrench-A-Part archive directory, approved accepted receipt digest, and the read-only published run control file.",
        ),
      );

    const accepted = yield* read(join(root, "accepted-" + acceptedSha256 + ".json"), 65_536);
    const rawControl = yield* read(control, 4096);

    const closure = yield* closeOrdinaryWrenchApart(
      accepted,
      acceptedSha256,
      new TextDecoder().decode(rawControl),
      (key, max) => read(join(root, key), max),
    );

    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* publishWrenchApartArchive(closure.manifest, closure.digest).pipe(
      Effect.provide(closure.reader),
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Committed Wrench-A-Part ordinary archive", receipt);
  }),
);
