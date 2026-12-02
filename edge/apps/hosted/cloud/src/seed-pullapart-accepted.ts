import { dirname, join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { seedPullapartAccepted } from "./pullapart/accepted-baseline.ts";
import { seedPullapartProjection } from "./pullapart/projection-baseline.ts";
import { workflowError } from "./pullapart/workflow-run.ts";

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () => workflowError("Cannot read the verified Pull-A-Part bootstrap file at " + path),
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const args = process.argv.slice(2);
    const projection = args[0] === "--verified-projection";
    const [path, expected] = projection ? args.slice(1) : args;

    if (
      !path ||
      !expected ||
      args.length !== (projection ? 3 : 2) ||
      !/^[0-9a-f]{64}$/u.test(expected)
    )
      return yield* workflowError(
        "Pass the raw bootstrap receipt path and SHA-256, or --verified-projection followed by the stripped evidence path and the certificate SHA-256.",
      );

    const seed = projection
      ? seedPullapartProjection(path, expected)
      : read(path).pipe(
          Effect.flatMap((bytes) =>
            seedPullapartAccepted(bytes, expected, (p) => read(join(dirname(path), p))),
          ),
        );

    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    yield* seed.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
    yield* Effect.logInfo("Verified Pull-A-Part accepted publication bootstrap");
  }),
);
