import { reportFailure } from "./telemetry/sentry.ts";
import { searchDashboard, searchGuest } from "@junkyard-index/search/dashboard";
import type { SearchViewer } from "./dashboard-viewer.ts";
import { dashboardFilterOptions } from "./dashboard-filter-options.ts";
import { Clock, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readHiddenSources } from "./search-visibility.ts";

const headers = { "cache-control": "private, no-store" };

export function dashboardSearchResponse(
  params: URLSearchParams,
  viewer: SearchViewer,
  route: "search" | "filters",
) {
  if (route === "filters" && (params.size || (viewer !== "lite" && viewer !== "full")))
    return Effect.succeed(HttpServerResponse.empty({ status: params.size ? 400 : 403, headers }));

  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Read visibility, facets, counts and cards from the same publication.
    const page = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const hiddenSources = yield* readHiddenSources(now);

      if (route === "filters")
        return yield* HttpServerResponse.json(yield* dashboardFilterOptions(hiddenSources), {
          headers,
        });

      const result =
        viewer === "guest" || viewer === "unconfirmed"
          ? yield* searchGuest(params, now, hiddenSources)
          : yield* searchDashboard(params, now, { tier: viewer, hiddenSources });

      return yield* HttpServerResponse.json({ ...result, viewer }, { headers });
    });

    return yield* sql
      .withTransaction(page)
      .pipe(
        Effect.provideService(
          SqlClient.BeginTransaction,
          "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        ),
      );
  }).pipe(
    Effect.catchTag("InvalidDashboardSearch", (error) =>
      HttpServerResponse.json({ message: error.message }, { status: 400, headers }),
    ),
    Effect.tapCause(reportFailure("api.search")),
    Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503, headers }))),
  );
}
