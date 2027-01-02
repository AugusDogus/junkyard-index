import { type Art, filesFor, pageArt } from "@junkyard-index/marketing/stand-in/page-art";
import { Effect, Schema } from "effect";
import {
  cancelSiteAssetBody,
  fetchSiteAsset,
  SiteAssetUnavailable,
  type SiteAssetsBinding,
} from "./site-asset.ts";
import { type SerializedResponse, serializedResponseText } from "./rpc-http.ts";

const DrawingFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

// The files ship with this Worker's own version, so a copy read once stays right.
const held = new Map<string, Art>();

/** The art for a list of needed drawings, from the site's drawing files. */
export const readPageArt = Effect.fnUntraced(function* (
  assets: SiteAssetsBinding,
  origin: URL,
  needed: string,
  cache: Map<string, Art> = held,
) {
  const files = yield* Effect.forEach(
    filesFor(needed),
    Effect.fnUntraced(function* (file) {
      const known = cache.get(file);

      if (known) return [file, known] as const;

      const path = "/build-data/drawings/" + file + ".json";
      const response = yield* fetchSiteAsset(assets, origin, path, "GET");

      // A make this version has no drawings for. Its cars show their body type.
      if (response.status === 404) {
        yield* cancelSiteAssetBody(response);

        return [file, {}] as const;
      }

      if (response.status !== 200) {
        yield* cancelSiteAssetBody(response);

        return yield* new SiteAssetUnavailable();
      }

      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => new SiteAssetUnavailable(),
      });

      const art = yield* Schema.decodeUnknownEffect(DrawingFile)(text);
      cache.set(file, art);

      return [file, art] as const;
    }),
    { concurrency: "unbounded" },
  );

  return pageArt(needed, new Map(files));
});

/** The response header that lists what a search page needs, for the Worker that has the files. */
export const drawingsHeader = "x-junkyard-drawings";

/** A search response with the art its cards need. Without the files, cards load their own. */
export const withSearchArt = Effect.fnUntraced(function* (
  response: SerializedResponse,
  assets: SiteAssetsBinding,
  origin: URL,
  cache?: Map<string, Art>,
) {
  const needed = response.headers.find(([name]) => name === drawingsHeader)?.[1];
  const headers = response.headers.filter(([name]) => name !== drawingsHeader);

  if (!needed) return { ...response, headers };

  const art = yield* readPageArt(assets, origin, needed, cache).pipe(
    Effect.orElseSucceed(() => null),
  );

  if (art === null) return { ...response, headers };

  // The body is a JSON object from our own API, so the art goes in before its last brace.
  const body = serializedResponseText(response).trimEnd().slice(0, -1);

  return {
    ...response,
    headers: headers.filter(([name]) => name !== "content-length"),
    body: new TextEncoder().encode(`${body},"art":${JSON.stringify(art)}}`),
  };
});
