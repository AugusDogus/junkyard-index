import { replayFencedPolarEvent } from "./subscriptions/polar-apply.ts";
import {
  polarRehearsalPath,
  polarRehearsalSigner,
  polarRehearsalSignerName,
  receivePolarRehearsal,
} from "./subscriptions/polar-rehearsal-route.ts";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import { Stage } from "alchemy/Stage";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { BuyerAccess, search, searchForBuyer, SearchSpec } from "@junkyard-index/search";
import { AlertRequest, matchAlert } from "@junkyard-index/search/alert-match";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import * as Cloudflare from "alchemy/Cloudflare";
import { Account } from "./infrastructure/account-worker.ts";
import { resolveSearchViewer } from "./dashboard-viewer.ts";
import { dashboardSearchResponse } from "./dashboard-search.ts";
import { readYardPage } from "./yard-response.ts";
import { killeenDocumentPath } from "./infrastructure/killeen-document.ts";
import { ByteSize, Config, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readSearchBrowse } from "./search-browse.ts";
import { requestDatabase } from "./infrastructure/database.ts";

import { hasOracleAccess, oracleKey, oracleKeyName } from "./infrastructure/oracle-access.ts";

import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

import { Api } from "./infrastructure/api-worker.ts";
import { sitemapKind } from "./infrastructure/sitemap-route.ts";
import { readDirectorySitemap } from "./directory-sitemap.ts";
import { readCarSitemap } from "./car-sitemap.ts";
import { legacyInventorySlug } from "./infrastructure/legacy-inventory-route.ts";
import { readLegacyInventory } from "./legacy-inventory.ts";
import { statusPath } from "./status/path.ts";
import { statusResponse } from "./status/response.ts";
import { statusUnavailable } from "./status/unavailable.ts";

const queryReady = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1::integer AS ready`;
  yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ ready: Schema.Literal(1) })]))(
    rows,
  );

  return HttpServerResponse.empty({ status: 204 });
});

const BuyerQuery = Schema.Struct({ access: BuyerAccess, spec: SearchSpec });
const strict = { onExcessProperty: "error" } as const;

const querySearch = (path: "/internal/search" | "/internal/buyer-search") =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    const operation = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
      Effect.flatMap((input) =>
        path === "/internal/buyer-search"
          ? Schema.decodeUnknownEffect(BuyerQuery)(input, strict).pipe(
              Effect.map(({ access, spec }) => searchForBuyer(access, spec)),
            )
          : Schema.decodeUnknownEffect(SearchSpec)(input, strict).pipe(Effect.map(search)),
      ),
      Effect.option,
    );

    if (Option.isNone(operation)) return HttpServerResponse.empty({ status: 400 });
    const result = yield* operation.value;

    return yield* HttpServerResponse.json(result, {
      headers: { "cache-control": "private, no-store" },
    });
  });

const queryAlert = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const decoded = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
    Effect.flatMap((input) => Schema.decodeUnknownEffect(AlertRequest)(input, strict)),
    Effect.option,
  );

  if (Option.isNone(decoded)) return HttpServerResponse.empty({ status: 400 });
  const result = yield* matchAlert(decoded.value);

  return yield* HttpServerResponse.json(result, {
    headers: { "cache-control": "private, no-store" },
  });
});

export default Api.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const { dev } = yield* AlchemyContext;

    const stage = yield* Stage;

    const alertsEnabled =
      stage === "production" &&
      (yield* Config.Boolean("JUNKYARD_CUSTOMER_ALERTS_ENABLED").pipe(
        Config.withDefault(false),
        Effect.orDie,
      ));

    const replay =
      stage === "parallel" ? yield* polarRehearsalSigner.pipe(Effect.orDie) : Option.none();

    const authEnv = Option.isSome(replay) ? { [polarRehearsalSignerName]: replay.value } : {};

    const props = {
      main: import.meta.url,
      build: workerBuild,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat" as const] },
      workersDev: stage !== "production",
      env: {
        ...(yield* telemetryBindings),
        ...authEnv,
        [oracleKeyName]: yield* oracleKey.pipe(Effect.orDie),
        JUNKYARD_CUSTOMER_ALERTS_ENABLED: String(alertsEnabled),
      },
    };

    if (dev) return props;

    return {
      ...props,
      ...(yield* workerArtifact("API", "api.js")),
      placement: { region: yield* Config.NonEmptyString("CLOUD_PLACEMENT_REGION") },
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;
    const account = yield* Cloudflare.Workers.bindWorker(Account);

    const handle = (caller: "http" | "marketing") =>
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;

        const url = new URL(req.originalUrl);
        const path = url.pathname;

        const dashboardSearch =
          req.method === "GET" &&
          (path === "/internal/dashboard-search" || path === "/internal/dashboard-search-filters");

        const ready = req.method === "GET" && path === "/internal/ready";

        const browse = req.method === "GET" && path === "/api/dashboard/search-browse";

        const searching =
          req.method === "POST" &&
          (path === "/internal/search" || path === "/internal/buyer-search");

        const polarRehearsal =
          req.method === "POST" && url.href === url.origin + polarRehearsalPath;

        const matching = req.method === "POST" && path === "/internal/alert-match";

        const read = req.method === "GET" || req.method === "HEAD";
        const status = read ? statusPath(path) : undefined;
        const catalog = read ? sitemapKind(path) : null;
        const slug = read ? legacyInventorySlug(path) : undefined;

        const proofPath = killeenDocumentPath(path);

        if (proofPath && (caller !== "marketing" || url.search || req.headers.cookie !== undefined))
          return HttpServerResponse.empty({ status: 404 });

        const yard = read ? YardDetailRoute.parse(proofPath ?? path) : null;

        if (
          !browse &&
          !dashboardSearch &&
          !yard &&
          !ready &&
          !searching &&
          !matching &&
          !polarRehearsal &&
          !catalog &&
          !slug &&
          !status
        )
          return HttpServerResponse.empty({ status: 404 });

        if (
          caller === "marketing" &&
          !(dashboardSearch || browse || yard || catalog || slug || status)
        )
          return HttpServerResponse.empty({ status: 404 });

        if (caller === "http" && !(yield* hasOracleAccess(req.headers.authorization)))
          return HttpServerResponse.empty({ status: 401 });

        if (polarRehearsal)
          return yield* receivePolarRehearsal((event) =>
            replayFencedPolarEvent(event).pipe(Effect.provide(database)),
          );

        if (status)
          return yield* statusResponse(status).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.orElseSucceed(() => statusUnavailable),
          );

        if (dashboardSearch)
          return yield* resolveSearchViewer(url.hostname, req.headers.cookie, account).pipe(
            Effect.flatMap((viewer) =>
              dashboardSearchResponse(
                url.searchParams,
                viewer,
                path === "/internal/dashboard-search" ? "search" : "filters",
              ),
            ),
            Effect.provide(database),
            Effect.catch(() =>
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 503,
                  headers: { "cache-control": "private, no-store" },
                }),
              ),
            ),
          );

        const directory = yard
          ? readYardPage(proofPath ?? path, yard, proofPath ? "proof" : "canonical")
          : slug
            ? readLegacyInventory(slug)
            : catalog === "cars"
              ? readCarSitemap
              : catalog
                ? readDirectorySitemap(catalog)
                : queryReady;

        const action = browse
          ? readSearchBrowse
          : searching
            ? querySearch(path)
            : matching
              ? queryAlert
              : directory;

        return yield* action.pipe(
          Effect.provide(database),
          Effect.tapCause(reportFailure("api.read")),
          Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
        );
      });

    return {
      fetch: handle("http"),
      ...Api.of({
        readInventory: (request) =>
          handle("marketing").pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request),
            ),
            Effect.map((response) =>
              HttpServerResponse.toWeb(response, { withoutBody: request.method === "HEAD" }),
            ),
          ),
      }),
    };
  }),
);
