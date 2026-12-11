import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { CarSitemap } from "../src/car-sitemap.ts";
import { sitemapXml } from "../src/inventory/sitemap-response.ts";

class CarSitemapMismatch extends Schema.TaggedError<CarSitemapMismatch>()("CarSitemapMismatch", {
  message: Schema.String,
}) {}

const fail = (message: string) => new CarSitemapMismatch({ message });

export const assembleCarSitemap = Effect.fnUntraced(function* (
  site: string,
  catalog: typeof CarSitemap.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const missing = new Set(catalog.paths);

  if (missing.size !== catalog.paths.length) return yield* fail("The car sitemap repeats a URL.");

  for (const relative of yield* fs.readDirectory(join(site, "cars"), { recursive: true })) {
    if (!relative.endsWith("/index.html")) continue;
    const path = "/cars/" + relative.slice(0, -"/index.html".length);
    const indexed = missing.delete(path);
    const html = yield* fs.readFileString(join(site, "cars", relative));
    const canonicals: string[] = [];
    const robots: string[] = [];

    yield* Effect.tryPromise({
      try: () =>
        new HTMLRewriter()
          .on("head link[rel]", {
            element(element) {
              if (element.getAttribute("rel")?.toLowerCase().split(/\s+/u).includes("canonical"))
                canonicals.push(element.getAttribute("href") ?? "");
            },
          })
          .on("head meta[name]", {
            element(element) {
              if (element.getAttribute("name")?.toLowerCase() === "robots")
                robots.push(
                  element.getAttribute("content")?.toLowerCase().replaceAll(/\s+/gu, "") ?? "",
                );
            },
          })
          .transform(new Response(html))
          .arrayBuffer(),
      catch: () => fail("Could not parse the rendered car page at " + path),
    });

    if (
      canonicals.length !== 1 ||
      canonicals[0] !== "https://junkyardindex.com" + path ||
      robots.length !== 1 ||
      robots[0] !== (indexed ? "index,follow" : "noindex,follow")
    )
      return yield* fail("Rendered canonical or robots disagrees with native inventory at " + path);
  }

  if (missing.size > 0)
    return yield* fail("Native sitemap URL has no rendered car page: " + [...missing][0]);

  yield* fs.writeFileString(
    join(site, "cars/sitemap.xml"),
    sitemapXml(catalog.paths.map((path) => ({ path, modified: catalog.published }))),
  );
});

export const readCarSitemapInput = Effect.fnUntraced(function* (folder: string, digest: string) {
  const fs = yield* FileSystem.FileSystem;

  const expected = yield* Schema.decodeUnknownEffect(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  )(digest);

  const input = yield* fs.readFileString(join(folder, expected + ".json"));

  if (createHash("sha256").update(input).digest("hex") !== expected)
    return yield* fail(
      "Car sitemap input checksum differs. Rebuild from the native inventory snapshot.",
    );

  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CarSitemap))(input);
});
