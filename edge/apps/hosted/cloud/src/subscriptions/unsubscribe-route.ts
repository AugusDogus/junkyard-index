import { Effect, Result, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { ViewerService } from "../infrastructure/account-worker.ts";
import {
  fetchSiteAssetText,
  SiteAssetUnavailable,
  type SiteAssetsBinding,
} from "../infrastructure/site-asset.ts";
import { Unsubscribe, type UnsubscribeState } from "./unsubscribe.ts";

export const unsubscribeResponse = Effect.fnUntraced(function* (
  account: Pick<ViewerService, "unsubscribe">,
  assets: SiteAssetsBinding,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);
  const api = url.pathname !== "/unsubscribe";
  const allow = api ? "POST" : "GET, HEAD, POST";

  if (api ? request.method !== "POST" : !["GET", "HEAD", "POST"].includes(request.method))
    return HttpServerResponse.empty({ status: 405, headers: { allow } });

  if (
    request.method === "POST" &&
    !api &&
    request.headers.origin &&
    request.headers.origin !== url.origin
  )
    return HttpServerResponse.empty({ status: 403 });

  const value = (name: string) => {
    const values = url.searchParams.getAll(name);

    return values.length === 1 ? values[0] : undefined;
  };

  const mode =
    request.method === "POST"
      ? url.pathname === "/api/unsubscribe-all"
        ? "disable-user"
        : "disable"
      : value("done") === "1"
        ? "done"
        : "inspect";

  const decoded = Schema.decodeUnknownResult(Unsubscribe)({
    mode,
    id: value("id"),
    token: value("token"),
  });

  const state: UnsubscribeState = Result.isSuccess(decoded)
    ? yield* account.unsubscribe(decoded.success)
    : { kind: "invalid" };

  if (api)
    return HttpServerResponse.empty({
      status: { invalid: 400, missing: 404, done: 200, already: 200, confirm: 200 }[state.kind],
    });

  if (request.method === "POST") {
    const location =
      Result.isSuccess(decoded) && state.kind === "done"
        ? "/unsubscribe?" +
          new URLSearchParams({ id: decoded.success.id, token: decoded.success.token, done: "1" })
        : "/unsubscribe";

    return HttpServerResponse.empty({
      status: 303,
      headers: { location, "referrer-policy": "no-referrer" },
    });
  }

  const text = yield* fetchSiteAssetText(
    assets,
    url,
    "/build-data/unsubscribe/" + state.kind + "/index.html",
  );

  let body = text;

  if (state.kind === "already" || state.kind === "confirm") {
    const marker = "JUNKYARD_ALERT_SEARCH_NAME";

    if (!text.includes(marker)) return yield* new SiteAssetUnavailable();

    const escaped = state.name
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");

    body = text.replace(marker, () => escaped);
  }

  return HttpServerResponse.html(request.method === "HEAD" ? "" : body).pipe(
    HttpServerResponse.setHeader("referrer-policy", "no-referrer"),
  );
});
