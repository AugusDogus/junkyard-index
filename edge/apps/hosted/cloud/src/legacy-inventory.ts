import { Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { readSitemap, type SnapshotReader } from "./yard-snapshots/reader.ts";

const decodeSlug = Schema.decodeUnknownOption(Schema.StringFromUriComponent);

export const readLegacyInventory = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  encoded: string,
) {
  const slug = decodeSlug(encoded);

  if (Option.isNone(slug)) return HttpServerResponse.empty({ status: 404 });
  const code = /-(\d+)$/u.exec(slug.value)?.[1];

  if (!code) return HttpServerResponse.empty({ status: 404 });
  const location = (yield* readSitemap(reader, "legacyPypPaths"))[code];

  // A missing code gets the site's recovery page.
  return location
    ? HttpServerResponse.empty({ status: 308, headers: { location } })
    : HttpServerResponse.empty({ status: 404 });
});
