import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { createSitePages } from "../site-snapshots/pages.ts";
import type { SnapshotReader } from "../yard-snapshots/reader.ts";
import { documentCache, type EdgeCache } from "./document-cache.ts";

// Loaded on use: planning or destroying the stack reads this file before the site is built.
const server = () => import("@junkyard-index/marketing/server");

class SitePageFailed extends Schema.TaggedError<SitePageFailed>()("SitePageFailed", {
  message: Schema.String,
}) {}

const readSitePage = createSitePages();
const copies = documentCache("site-pages", "text/html; charset=utf-8");

/**
 * Serves a site-wide page rendered from its snapshot, or null when the path is not one. `release`
 * keeps a page rendered by one version of the templates from outliving it.
 */
export const serveSitePage = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  path: string,
  method: string,
  release: string,
  cache?: EdgeCache | null,
) {
  const freshKey = `/${release}${path}`;
  const fresh = yield* copies.read(freshKey, cache);

  if (fresh !== null) return HttpServerResponse.html(method === "HEAD" ? "" : fresh);

  const html = yield* readSitePage(reader, path).pipe(
    Effect.flatMap((page) =>
      page
        ? Effect.tryPromise({
            try: async () => (await server()).renderSitePage(path, page),
            catch: (cause) => new SitePageFailed({ message: String(cause) }),
          })
        : Effect.succeed(null),
    ),
    Effect.catch((error) =>
      copies
        .readLastGood(path, cache)
        .pipe(
          Effect.flatMap((copy) => (copy === null ? Effect.fail(error) : Effect.succeed(copy))),
        ),
    ),
  );

  if (html === null) return null;

  yield* copies.write({ fresh: freshKey, lastGood: path }, html, cache);

  return HttpServerResponse.html(method === "HEAD" ? "" : html);
});
