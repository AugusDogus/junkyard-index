import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Config, Effect, Redacted, Schema } from "effect";
import { captureLog, LogsResponse } from "./algolia-log.ts";

class CaptureFailed extends Schema.TaggedError<CaptureFailed>()("CaptureFailed", {
  message: Schema.String,
}) {}

const program = Effect.gen(function* () {
  const output = process.argv[2];

  if (!output) {
    return yield* new CaptureFailed({
      message: "Pass a new private output filename for the Algolia logs.",
    });
  }

  const app = yield* Config.String("NEXT_PUBLIC_ALGOLIA_APP_ID");
  const key = yield* Config.Redacted("ALGOLIA_WRITE_API_KEY");

  if (!/^[a-z0-9]+$/iu.test(app)) {
    return yield* new CaptureFailed({
      message: "The Algolia application ID must be alphanumeric.",
    });
  }

  const response = yield* Effect.tryPromise({
    try: (signal) =>
      fetch(`https://${app}.algolia.net/1/logs?type=query&length=1000`, {
        signal,
        redirect: "error",
        headers: { "x-algolia-application-id": app, "x-algolia-api-key": Redacted.value(key) },
      }),
    catch: () =>
      new CaptureFailed({ message: "GET /1/logs failed before Algolia returned a response." }),
  });

  if (!response.ok) {
    return yield* new CaptureFailed({
      message: `GET /1/logs returned HTTP ${response.status}. Check the application's logs ACL.`,
    });
  }

  const text = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: () =>
      new CaptureFailed({ message: "Algolia's log response ended before the capture completed." }),
  });

  const responseLogs = yield* Schema.decodeUnknownEffect(LogsResponse)(text).pipe(
    Effect.mapError(
      () =>
        new CaptureFailed({
          message:
            "GET /1/logs returned an unexpected log format. Check the API schema before replay.",
        }),
    ),
  );

  const entries = responseLogs.logs.map(captureLog);

  yield* Effect.tryPromise({
    try: async () => {
      const staging = await mkdtemp(join(dirname(output), ".algolia-"));
      const path = join(staging, "logs.json");

      try {
        await writeFile(path, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
        await link(path, output);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    catch: () =>
      new CaptureFailed({
        message:
          "Could not publish the log capture. Choose a new file in a writable private directory.",
      }),
  });

  const counts = entries.reduce<Record<string, number>>((total, entry) => {
    total[entry.disposition] = (total[entry.disposition] ?? 0) + 1;

    return total;
  }, {});

  yield* Effect.logInfo("Captured Algolia query logs", counts);
});

await Effect.runPromise(program);
