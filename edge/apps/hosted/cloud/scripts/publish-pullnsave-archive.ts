import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { join } from "node:path";
import { publishPullNSaveArchive } from "../src/pullnsave/publication.ts";

NodeRuntime.runMain(
  Effect.gen(function* () {
    const [, , root, sha256] = process.argv;

    if (!root || !sha256 || !/^[0-9a-f]{64}$/.test(sha256))
      return yield* Effect.fail(
        new Error(
          "Pass the Pull-N-Save archive directory and its independently approved manifest SHA-256.",
        ),
      );
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const manifest = yield* Effect.tryPromise({
      try: async () => {
        const file = Bun.file(join(root, "manifest.json"));

        if (file.size > 512 * 1024) throw new Error("Manifest exceeds 512 KiB.");

        return new Uint8Array(await file.arrayBuffer());
      },
      catch: () => new Error("Cannot read the bounded Pull-N-Save archive manifest."),
    });

    const result = yield* publishPullNSaveArchive(manifest, sha256, async (bodyHash, bytes) => {
      const file = Bun.file(join(root, "native", `${bodyHash}.body`));

      if (file.size !== bytes) throw new Error("Unexpected native body size.");

      return new Uint8Array(await file.arrayBuffer());
    }).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.provide(NodeServices.layer),
    );

    yield* Effect.logInfo("Committed Pull-N-Save archive", result);
  }),
);
