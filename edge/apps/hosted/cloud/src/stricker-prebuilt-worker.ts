import { createHash } from "node:crypto";
import { Config, Context, Effect, FileSystem, Path, Schema } from "effect";

// Only the Boat producer supplies this service. Normal Alchemy plan and apply
// always load the independently pinned module.
export const StrickerWorkerSource = Context.Reference<"staged" | "build-on-boat">(
  "junkyard-index/StrickerWorkerSource",
  { defaultValue: () => "staged" },
);

class InvalidStrickerWorker extends Schema.TaggedError<InvalidStrickerWorker>()(
  "InvalidStrickerWorker",
  { message: Schema.String },
) {}

export const strickerPrebuiltWorker = Effect.gen(function* () {
  const directory = yield* Config.NonEmptyString("STRICKER_PREBUILT_DIR");
  const expected = yield* Config.NonEmptyString("STRICKER_WORKER_SHA256");

  if (!/^[0-9a-f]{64}$/.test(expected))
    return yield* new InvalidStrickerWorker({
      message: "STRICKER_WORKER_SHA256 must be a lowercase SHA-256 digest.",
    });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const main = path.join(directory, "main.js");
  const stats = yield* fs.lstat(main);

  if (stats.type !== "File" || stats.size === 0n || stats.size > 64n * 1024n * 1024n)
    return yield* new InvalidStrickerWorker({
      message:
        "The prebuilt main.js must be a nonempty regular file within the 64 MiB Worker module limit.",
    });
  const bytes = yield* fs.readFile(main);

  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    return yield* new InvalidStrickerWorker({
      message:
        "The prebuilt main.js differs from STRICKER_WORKER_SHA256. Restore the module from the verified Boat release.",
    });

  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () =>
      new InvalidStrickerWorker({
        message:
          "The prebuilt main.js is not valid UTF-8. Regenerate it with the Boat Worker producer.",
      }),
  });
});
