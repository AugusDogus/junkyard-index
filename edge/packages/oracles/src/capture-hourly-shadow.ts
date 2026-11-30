import { stat } from "node:fs/promises";
import { Effect } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { collectDue, finalizeShadow } from "./hourly-shadow-run.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [mode, directory, ...extras] = process.argv.slice(2);

    if ((mode !== "capture" && mode !== "finalize") || !directory || extras.length)
      return yield* new CaptureFailed({
        message: "Pass capture or finalize and the existing private observation directory.",
      });

    const info = yield* Effect.tryPromise({
      try: () => stat(directory),
      catch: () => new CaptureFailed({ message: "Cannot open observation directory." }),
    });

    if (!info.isDirectory() || (info.mode & 0o077) !== 0)
      return yield* new CaptureFailed({
        message: "Use a private observation directory with mode 0700.",
      });

    if (mode === "finalize") return yield* finalizeShadow(directory);
    yield* collectDue(directory, Date.now());
  }),
);
