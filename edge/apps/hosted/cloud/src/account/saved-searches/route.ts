import { SavedSearchCommand, SaveSearchOnce } from "@junkyard-index/search/saved-search";
import { ByteSize, Effect, Option, Result, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { ViewerService } from "../../infrastructure/account-worker.ts";
import { sessionCookie } from "../guest-route.ts";

export const savedSearchResponse = Effect.fnUntraced(function* (
  account: Pick<ViewerService, "readSavedSearches" | "readNearbyBounties" | "writeSavedSearch">,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);
  const cookie = sessionCookie(request.headers.cookie) ?? "";

  if (request.method === "GET" && url.searchParams.get("view") === "nearby-bounties")
    return yield* HttpServerResponse.json(yield* account.readNearbyBounties(cookie));

  if (request.method === "GET") {
    const result = yield* account.readSavedSearches(cookie);

    return "state" in result
      ? yield* HttpServerResponse.json(result.state)
      : yield* HttpServerResponse.json({ message: result.message }, { status: result.status });
  }

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST" } });

  if (request.headers.origin !== url.origin)
    return yield* HttpServerResponse.json(
      { message: "Open your saved searches on this site and try again." },
      { status: 403 },
    );

  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return yield* HttpServerResponse.json(
      { message: "The saved-search request must contain JSON." },
      { status: 415 },
    );

  const json = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
    Effect.option,
  );

  if (Option.isNone(json))
    return yield* HttpServerResponse.json(
      { message: "The saved-search request could not be read." },
      { status: 400 },
    );

  const command = Schema.decodeUnknownResult(Schema.Union([SavedSearchCommand, SaveSearchOnce]), {
    onExcessProperty: "error",
  })(json.value);

  if (Result.isFailure(command))
    return yield* HttpServerResponse.json(
      { message: "Check the search name, query and filters before saving." },
      { status: 400 },
    );
  const result = yield* account.writeSavedSearch(cookie, command.success);

  return "status" in result
    ? yield* HttpServerResponse.json({ message: result.message }, { status: result.status })
    : yield* HttpServerResponse.json(result);
});
