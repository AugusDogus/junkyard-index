import { Effect } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { readPublicArchive } from "./public-archive.ts";
import { publicRoutes } from "./public-routes.ts";
import { comparePublicPages } from "./public-page-comparison.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [golden, candidate] = process.argv.slice(2);

    if (!golden || !candidate)
      return yield* new CaptureFailed({
        message: "Pass the production and candidate archive directories.",
      });

    const expected = yield* readPublicArchive(golden, "production");

    for (const route of publicRoutes) {
      const page = expected.get(route.path);

      if (page?.status !== route.status)
        return yield* new CaptureFailed({
          message: `Golden master for ${route.path} needs status ${route.status}, observed ${page?.status ?? "missing"}. Verify the production route before comparing it.`,
        });
    }

    const result = comparePublicPages(expected, yield* readPublicArchive(candidate, "candidate"));

    yield* Effect.logInfo("Compared public page captures", result);

    if (result.differences.length)
      return yield* new CaptureFailed({
        message: "Public page differences require reconciliation before cutover.",
      });
  }),
);
