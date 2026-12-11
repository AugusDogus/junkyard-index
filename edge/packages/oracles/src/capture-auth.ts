import { Config, Effect } from "effect";
import { captureSqlite, failed, generation, receipts } from "./auth-transfer/snapshot.ts";
import { saveArchive } from "./auth-transfer/archive.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [source, output] = process.argv.slice(2);

    if (!source || !output)
      return yield* failed("Pass the fenced SQLite backup and a new encrypted archive filename.");
    const key = yield* Config.Redacted("AUTH_ARCHIVE_KEY");
    const snapshot = yield* captureSqlite(source);
    yield* saveArchive(output, snapshot, key);
    console.log(JSON.stringify({ generation: generation(snapshot), tables: receipts(snapshot) }));
  }),
);
