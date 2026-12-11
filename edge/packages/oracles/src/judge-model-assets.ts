import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { readPublicArchive } from "./public-archive.ts";
import { readPublicDocument } from "./public-document.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [capture, dist] = process.argv.slice(2);

    if (!capture || !dist)
      return yield* new CaptureFailed({
        message: "Pass the production public archive and the generated Astro dist directory.",
      });
    const archive = yield* readPublicArchive(capture, "production");

    const pages = [...archive].filter(
      ([path, doc]) => /^\/cars\/[a-z0-9-]+\/[a-z0-9-]+$/u.test(path) && doc.status === 200,
    );

    if (!pages.length)
      return yield* new CaptureFailed({
        message: "Production archive contains no successful model inventory page.",
      });

    for (const [path, expected] of pages) {
      const body = yield* Effect.tryPromise({
        try: () => Bun.file(join(dist, path.slice(1), "index.html")).text(),
        catch: () => new CaptureFailed({ message: "Generated model asset is missing for " + path }),
      });

      const actual = yield* readPublicDocument(path, body, 200);
      const { location: _, status: __, ...golden } = expected;

      if (!isDeepStrictEqual(actual, golden))
        return yield* new CaptureFailed({
          message:
            "Model metadata, arrivals, links, photos or yard disclosures differ on " +
            path +
            ". Compare the verified production archive before deployment.",
        });

      yield* Effect.logInfo("Model asset matched", {
        path,
        links: actual.pageContent?.links.length,
        blocks: actual.pageContent?.blocks.length,
        disclosures: actual.pageContent?.regions.length,
        photos: actual.pageContent?.photos?.length,
      });
    }
  }),
);
