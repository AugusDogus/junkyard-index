import { Config, Effect } from "effect";
import { captureLedger } from "./polar-transfer/archive.ts";
import { failed } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [sqlite, path] = process.argv.slice(2);

    if (!sqlite || !path)
      return yield* failed(
        "Pass a verified frozen SQLite backup and new encrypted webhook archive path.",
      );
    console.log(
      JSON.stringify(
        yield* captureLedger(sqlite, path, yield* Config.Redacted("AUTH_ARCHIVE_KEY")),
      ),
    );
  }),
);
