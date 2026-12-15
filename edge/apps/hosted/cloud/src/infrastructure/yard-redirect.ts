import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { fetchSiteAsset, SiteAssetUnavailable } from "./make-page-route.ts";
import { YardHead, yardDocument } from "./yard-page-route.ts";

export const serveYardRedirect = Effect.fnUntraced(function* (
  lookup: Response,
  assets: Parameters<typeof fetchSiteAsset>[0],
  url: URL,
  method: string,
) {
  const location = yield* Schema.decodeUnknownEffect(YardHead.fields.canonical)(
    lookup.headers.get("location"),
  );

  const options = { status: 308, headers: { location } };

  // An older API sends an empty redirect during independent Worker rollbacks.
  if (method === "HEAD" || lookup.body === null) return HttpServerResponse.empty(options);

  const metadata = yield* Schema.decodeUnknownEffect(Schema.NullOr(YardHead))(
    yield* Effect.tryPromise({
      try: () => lookup.json(),
      catch: () => new SiteAssetUnavailable(),
    }),
  );

  if (metadata && metadata.canonical !== location) return yield* new SiteAssetUnavailable();

  const asset = yield* fetchSiteAsset(
    assets,
    url,
    metadata ? "/build-data/yard-shell/index.html" : "/home/index.html",
    "GET",
  );

  if (asset.status !== 200) return yield* new SiteAssetUnavailable();

  const shell = yield* Effect.tryPromise({
    try: () => asset.text(),
    catch: () => new SiteAssetUnavailable(),
  });

  const html = metadata ? yardDocument(shell, { ...metadata, html: "" }) : shell;
  const end = html?.indexOf("</head>") ?? -1;

  if (!html || end < 0) return yield* new SiteAssetUnavailable();

  return HttpServerResponse.text(html.slice(0, end) + "</head><body></body></html>", {
    ...options,
    contentType: "text/html; charset=utf-8",
  });
});
