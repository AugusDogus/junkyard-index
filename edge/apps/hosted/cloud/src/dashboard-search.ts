import { reportFailure } from "./telemetry/sentry.ts";
import { searchDashboard, searchGuest } from "@junkyard-index/search/dashboard";
import type { SearchViewer } from "./dashboard-viewer.ts";
import { dashboardFilterOptions } from "./dashboard-filter-options.ts";
import { Clock, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { readSearchVisibility } from "./search-visibility.ts";
import { drawingsHeader } from "./infrastructure/drawing-art.ts";
import { withStandIns } from "./stand-ins.ts";
import type { SnapshotReader } from "./yard-snapshots/reader.ts";

const headers = { "cache-control": "private, no-store" };

export function dashboardSearchResponse(
  params: URLSearchParams,
  viewer: SearchViewer,
  route: "search" | "filters",
  snapshots: SnapshotReader,
  saveData = false,
) {
  if (route === "filters" && (params.size || (viewer !== "lite" && viewer !== "full")))
    return Effect.succeed(HttpServerResponse.empty({ status: params.size ? 400 : 403, headers }));

  if (route === "filters")
    return dashboardFilterOptions(snapshots).pipe(
      Effect.flatMap((options) => HttpServerResponse.json(options, { headers })),
      Effect.tapCause(reportFailure("api.search")),
      Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503, headers }))),
    );

  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    // Facets, counts and cards come from one statement, so they share a snapshot.
    // A transaction would only add two round trips to the database.
    const visibility = yield* readSearchVisibility(now);

    const result =
      viewer === "guest" || viewer === "unconfirmed"
        ? yield* searchGuest(
            params,
            now,
            visibility.hiddenSources,
            visibility.hiddenYards,
            visibility.yardConfirmedAt,
          )
        : yield* searchDashboard(
            params,
            now,
            {
              tier: viewer,
              hiddenSources: visibility.hiddenSources,
              ...(visibility.hiddenYards.length
                ? { hiddenYards: visibility.hiddenYards }
                : undefined),
            },
            visibility.yardConfirmedAt,
          );

    // A failed read costs the drawings, never the search.
    const { page, needed } = saveData
      ? { page: result, needed: "" }
      : yield* withStandIns(result).pipe(
          Effect.tapCause(reportFailure("api.search")),
          Effect.orElseSucceed(() => ({ page: result, needed: "" })),
        );

    return yield* HttpServerResponse.json(
      { ...page, viewer },
      { headers: needed ? { ...headers, [drawingsHeader]: needed } : headers },
    );
  }).pipe(
    Effect.catchTag("InvalidDashboardSearch", (error) =>
      HttpServerResponse.json({ message: error.message }, { status: 400, headers }),
    ),
    Effect.tapCause(reportFailure("api.search")),
    Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503, headers }))),
  );
}
