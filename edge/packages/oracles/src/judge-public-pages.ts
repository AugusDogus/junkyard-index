import { realpath } from "node:fs/promises";
import { Effect } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { readPublicArchive } from "./public-archive.ts";
import { comparePublicPages } from "./public-page-comparison.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [golden, candidate] = process.argv.slice(2);

    if (!golden || !candidate)
      return yield* new CaptureFailed({
        message: "Pass the production and candidate archive directories.",
      });

    const directories = yield* Effect.tryPromise({
      try: () => Promise.all([realpath(golden), realpath(candidate)]),
      catch: () => new CaptureFailed({ message: "Could not locate both public page archives." }),
    });

    if (directories[0] === directories[1])
      return yield* new CaptureFailed({
        message: "Capture the candidate separately from the golden master.",
      });

    const result = comparePublicPages(
      yield* readPublicArchive(golden),
      yield* readPublicArchive(candidate),
    );

    yield* Effect.logInfo("Compared public page captures", result);

    if (result.differences.length)
      return yield* new CaptureFailed({
        message: "Public page differences require reconciliation before cutover.",
      });
  }),
);
