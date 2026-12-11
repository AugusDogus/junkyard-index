import { Config, Effect } from "effect";
import { failed } from "./auth-transfer/snapshot.ts";
import {
  captureAlertFile,
  captureId,
  dependencyDigest,
  sealAlerts,
} from "./alert-transfer/capture.ts";
import { alertReceipts } from "./alert-transfer/layout.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [source, archive] = process.argv.slice(2);

    if (!source || !archive)
      return yield* failed("Pass the fenced SQLite backup and a new private alert archive path.");
    const capture = yield* captureAlertFile(source);
    yield* sealAlerts(archive, capture, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));
    console.log(
      JSON.stringify({
        generation: captureId(capture),
        tables: alertReceipts(capture.rows),
        dependencies: dependencyDigest(capture.dependencies),
        horizon: capture.horizon,
      }),
    );
  }),
);
