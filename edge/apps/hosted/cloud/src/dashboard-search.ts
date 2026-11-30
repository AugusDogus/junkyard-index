import { reportFailure } from "./telemetry/sentry.ts";
import { searchGuest } from "@junkyard-index/search/dashboard";
import { Clock, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readHiddenSources } from "./search-visibility.ts";

const headers = { "cache-control": "private, no-store" };

export function guestSearchResponse(params: URLSearchParams) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // One snapshot governs the visible sources, count and first page.
    const page = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      return yield* searchGuest(params, now, yield* readHiddenSources(now));
    });

    const result = yield* sql
      .withTransaction(page)
      .pipe(
        Effect.provideService(
          SqlClient.BeginTransaction,
          "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        ),
      );

    return yield* HttpServerResponse.json(result, { headers });
  }).pipe(
    Effect.catchTag("InvalidDashboardSearch", (error) =>
      HttpServerResponse.json({ message: error.message }, { status: 400, headers }),
    ),
    Effect.tapCause(reportFailure("api.search")),
    Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503, headers }))),
  );
}
