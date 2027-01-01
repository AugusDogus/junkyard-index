import { modelArrivals } from "@junkyard-index/marketing/model-catalog";
import type { SitePage } from "@junkyard-index/marketing/site-page";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { sitemapXml } from "../inventory/sitemap-response.ts";
import { createSitePages, isSitePath, type SiteAnswer } from "../site-snapshots/pages.ts";
import type { SnapshotReader } from "../yard-snapshots/reader.ts";
import { documentCache, type EdgeCache } from "./document-cache.ts";
import { readPageArt } from "./drawing-art.ts";

// Loaded on use: planning or destroying the stack reads this file before the site is built.
const server = () => import("@junkyard-index/marketing/server");

class SitePageFailed extends Schema.TaggedError<SitePageFailed>()("SitePageFailed", {
  message: Schema.String,
}) {}

export const sharedSitePages = createSitePages();
const site = sharedSitePages;
const copies = documentCache("site-pages", "text/html; charset=utf-8");

type Assets = Parameters<typeof readPageArt>[0];

type Page = Extract<SiteAnswer, { kind: "page" }>["page"];

const render = Effect.fnUntraced(function* (assets: Assets, url: URL, path: string, page: Page) {
  const complete: SitePage =
    page.kind === "model"
      ? { ...page, art: yield* readPageArt(assets, url, modelArrivals(page.page).drawings) }
      : page;

  return yield* Effect.tryPromise({
    try: async () => (await server()).renderSitePage(path, complete),
    catch: (cause) => new SitePageFailed({ message: String(cause) }),
  });
});

/**
 * Serves a page rendered from the site snapshot, or null when the path is not one. `release` keeps
 * a page rendered by one version of the templates from outliving it.
 */
export const serveSitePage = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  assets: Assets,
  url: URL,
  path: string,
  method: string,
  release: string,
  cache?: EdgeCache | null,
) {
  if (!isSitePath(path)) return null;
  const send = (html: string) => HttpServerResponse.html(method === "HEAD" ? "" : html);
  const freshKey = `/${release}${path}`;
  const fresh = yield* copies.read(freshKey, cache);

  if (fresh !== null) return send(fresh);

  return yield* Effect.gen(function* () {
    const answer = yield* site.answer(reader, path);

    if (!answer) return null;

    if (answer.kind === "page") {
      const html = yield* render(assets, url, answer.path, answer.page);
      yield* copies.write({ fresh: freshKey, lastGood: path }, html, cache);

      return send(html);
    }

    const { head, to } = answer;

    const body = head
      ? send(yield* render(assets, url, head.path, head.page))
      : HttpServerResponse.empty();

    return body.pipe(
      HttpServerResponse.setStatus(308),
      HttpServerResponse.setHeader("location", to),
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const copy = yield* copies.readLastGood(path, cache);

        if (copy !== null) return send(copy);

        // Prices do not depend on inventory. Only the local figures beside them do.
        if (path === "/pricing")
          return send(yield* render(assets, url, path, { kind: "pricing", regions: null }));

        return yield* Effect.fail(error);
      }),
    ),
  );
});

export const serveCarSitemap = (reader: SnapshotReader, method: string) =>
  site
    .carSitemap(reader)
    .pipe(
      Effect.map(({ paths, published }) =>
        HttpServerResponse.text(
          method === "HEAD" ? "" : sitemapXml(paths.map((path) => ({ path, modified: published }))),
          { contentType: "application/xml" },
        ),
      ),
    );

/** The search page's state and make links, as JSON. */
export const readBrowseLinks = (reader: SnapshotReader) =>
  site.browse(reader).pipe(Effect.map((links) => JSON.stringify(links)));
