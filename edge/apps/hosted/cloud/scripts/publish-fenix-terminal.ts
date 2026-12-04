import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient } from "@effect/sql-pg";
import { FENIX_TERMINAL_LIMIT } from "@junkyard-index/crawlers/fenix-terminal";
import { Config, Effect } from "effect";
import { publishFenixTerminal } from "../src/fenix/publication.ts";

NodeRuntime.runMain(
  Effect.gen(function* () {
    const [, , manifestPath, sha, terminalPath] = process.argv;

    if (!manifestPath || !terminalPath || !sha || !/^[0-9a-f]{64}$/u.test(sha))
      return yield* Effect.fail(
        new Error(
          "Pass the accepted Fenix manifest file, independently approved manifest SHA-256 and terminal cursor file.",
        ),
      );
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const files = yield* Effect.tryPromise({
      try: async () => {
        const manifest = Bun.file(manifestPath),
          terminal = Bun.file(terminalPath);

        if (manifest.size > 16_384 || terminal.size > FENIX_TERMINAL_LIMIT)
          throw new Error("Fenix manifest or cursor exceeds its byte limit.");

        return Promise.all([manifest.bytes(), terminal.bytes()]);
      },
      catch: () =>
        new Error("Cannot read the bounded Fenix publication manifest and terminal cursor."),
    });

    const receipt = yield* publishFenixTerminal(files[0], sha, files[1]).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.provide(NodeServices.layer),
    );

    yield* Effect.logInfo("Committed Fenix terminal census", receipt);
  }),
);
