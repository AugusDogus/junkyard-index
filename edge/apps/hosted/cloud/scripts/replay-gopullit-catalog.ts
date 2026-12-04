import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { replayGopullit } from "@junkyard-index/crawlers/gopullit-catalog";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect } from "effect";

function readBounded(path: string, limit: number) {
  return Effect.tryPromise({
    try: async () => {
      const file = Bun.file(path);

      if (file.size > limit) throw new Error("File exceeds the replay byte limit.");
      const bytes = await file.bytes();

      if (bytes.length > limit) throw new Error("File changed while reading.");

      return bytes;
    },
    catch: () =>
      new Error(`Cannot read the bounded Go Pull-It input at ${path}. Restore the sealed file.`),
  });
}

NodeRuntime.runMain(
  Effect.gen(function* () {
    const [, , manifest, sha, bodies] = process.argv;

    if (!manifest || !bodies || !sha || !/^[0-9a-f]{64}$/u.test(sha))
      return yield* Effect.fail(
        new Error(
          "Pass the manifest path, its independently retained SHA-256 and the directory of response bodies named by SHA-256.",
        ),
      );
    const bytes = yield* readBounded(manifest, 2 * 1024 * 1024);

    if (createHash("sha256").update(bytes).digest("hex") !== sha)
      return yield* Effect.fail(
        new Error(
          "The Go Pull-It manifest differs from its expected SHA-256. Restore the original receipt.",
        ),
      );

    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => new Error("The Go Pull-It manifest contains invalid UTF-8."),
    });

    const result = yield* replayGopullit(text, (response) =>
      readBounded(join(bodies, response.sha256), response.bytes),
    );

    yield* Effect.tryPromise({
      try: () => Bun.write(Bun.stdout, JSON.stringify(result) + "\n"),
      catch: () => new Error("Could not write the verified Go Pull-It inventory to stdout."),
    });
  }),
);
