import { runInboxTick } from "./alert-inbox/route.ts";
import { scheduleInbox } from "./alert-inbox/schedule.ts";
import {
  inboxCronEnabled,
  inboxCronEnabledName,
  inboxKey,
  inboxKeyName,
} from "./alert-inbox/settings.ts";
import { sandboxWebhook, sandboxWebhookKey } from "./subscriptions/polar-shadow.ts";
import {
  livePolarWebhook,
  livePolarWebhookKey,
  receiveLivePolarWebhook,
  receiveShadowDelivery,
} from "./subscriptions/polar-shadow-route.ts";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { BuyerAccess, search, searchForBuyer, SearchSpec } from "@junkyard-index/search";
import { AlertRequest, matchAlert } from "@junkyard-index/search/alert-match";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import * as Cloudflare from "alchemy/Cloudflare";
import { Account } from "./infrastructure/account-worker.ts";
import { resolveSearchViewer } from "./dashboard-viewer.ts";
import { dashboardSearchResponse } from "./dashboard-search.ts";
import { readYardPage } from "./yard-response.ts";
import { siteRelease } from "./site-snapshots/release.ts";
import { edgeReader } from "./yard-snapshots/edge-reader.ts";
import { snapshotReader } from "./yard-snapshots/reader.ts";
import { nearbyBountiesResponse } from "./bounties/nearby.ts";
import { resolveZipCoordinates } from "./dashboard-location.ts";
import { shippingYardsResponse } from "./bounties/shipping-yards.ts";
import { parseYardBountiesSlug, readYardLocalBountiesResponse } from "./bounties/yard-match.ts";
import { parseInternalYardFeedSlug, readPublicYardFeed } from "./public-yard-feed/response.ts";
import { ByteSize, Config, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readSearchBrowse } from "./search-browse.ts";
import { requestDatabase } from "./infrastructure/database.ts";

import { hasOracleAccess, oracleKey, oracleKeyName } from "./infrastructure/oracle-access.ts";

import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { apiBuild } from "./infrastructure/worker-build.ts";

import { Api } from "./infrastructure/api-worker.ts";
import { receiveNightmailWebhook } from "./infrastructure/nightmail-webhook.ts";
import { deserializeRequest, serializeResponse } from "./infrastructure/rpc-http.ts";
import { sitemapKind } from "./infrastructure/sitemap-route.ts";
import { readDirectorySitemap } from "./directory-sitemap.ts";
import { readCarSitemap } from "./car-sitemap.ts";
import { legacyInventorySlug } from "./infrastructure/legacy-inventory-route.ts";
import { readLegacyInventory } from "./legacy-inventory.ts";
import { statusPath } from "./status/path.ts";
import { statusResponse } from "./status/response.ts";
import { statusUnavailable } from "./status/unavailable.ts";
import { serveYardPhoto } from "./infrastructure/yard-photo-route.ts";
import { donorPhotos } from "./photos/bucket.ts";
import { yardSnapshotFill } from "../alchemy.yard-snapshots.ts";
import { dashboardAssets } from "./infrastructure/dashboard-assets-bucket.ts";
import {
  readDonorPhoto,
  readDonorPhotoReference,
  readMirroredPhoto,
  storeDonorPhoto,
  storeDonorPhotoPath,
  storeDonorPhotoReference,
  storeDonorPhotoReferencePath,
  storeMirroredPhoto,
  storeMirroredPhotoPath,
} from "./photos/donor-photo-write.ts";
import { handleYardOsApiRequest } from "./yard-os/route.ts";
import { yardOsVinDecodeResponse } from "./yard-os/vin-decode.ts";
import { handleMcpHttpRequest } from "./mcp/server.ts";
import { MCP_ERROR_CODES, jsonRpcError, mcpResponseHeaders } from "./mcp/protocol.ts";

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

  return yield* matchAlert(decoded.value).pipe(
    Effect.flatMap((result) =>
      HttpServerResponse.json(result, { headers: { "cache-control": "private, no-store" } }),
    ),
    Effect.catchTag("InvalidDashboardSearch", () =>
      Effect.succeed(HttpServerResponse.empty({ status: 400 })),
    ),
  );
});

export default Api.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const { dev } = yield* AlchemyContext;

    const webhook = yield* sandboxWebhook.pipe(Effect.orDie);
    const liveWebhook = yield* livePolarWebhook.pipe(Effect.orDie);
    const inbox = yield* inboxKey.pipe(Effect.orDie);

    const alertMode = yield* Config.option(Config.NonEmptyString("ALERT_DELIVERY_MODE")).pipe(
      Effect.orDie,
    );

    const customerAlertsEnabled = yield* Config.option(
      Config.NonEmptyString("JUNKYARD_CUSTOMER_ALERTS_ENABLED"),
    ).pipe(Effect.orDie);

    const nightmailApiKey = yield* Config.option(Config.Redacted("NIGHTMAIL_API_KEY")).pipe(
      Effect.orDie,
    );

    const nightmailFromEmail = yield* Config.option(
      Config.NonEmptyString("NIGHTMAIL_FROM_EMAIL"),
    ).pipe(Effect.orDie);

    const nightmailBaseUrl = yield* Config.option(Config.NonEmptyString("NIGHTMAIL_BASE_URL")).pipe(
      Effect.orDie,
    );

    const nightmailWebhookSecret = yield* Config.option(
      Config.Redacted("NIGHTMAIL_WEBHOOK_SECRET"),
    ).pipe(Effect.orDie);

    const contactEmail = yield* Config.option(Config.NonEmptyString("CONTACT_EMAIL")).pipe(
      Effect.orDie,
    );

    const unsubscribeSecret = yield* Config.option(
      Config.Redacted("PARALLEL_UNSUBSCRIBE_SECRET"),
    ).pipe(Effect.orDie);

    const discordBotToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN")).pipe(
      Effect.orDie,
    );

    const prodWrites = yield* Config.option(
      Config.NonEmptyString("JUNKYARD_PRODUCTION_WRITES"),
    ).pipe(Effect.orDie);

    const env = {
      ...(yield* telemetryBindings),
      SITE_RELEASE: String(yield* siteRelease.pipe(Effect.orDie)),
      [oracleKeyName]: yield* oracleKey.pipe(Effect.orDie),
      [inboxCronEnabledName]: String(yield* inboxCronEnabled.pipe(Effect.orDie)),
      ...(Option.isSome(inbox) ? { [inboxKeyName]: inbox.value } : undefined),
      ...(Option.isSome(webhook) ? { [sandboxWebhookKey]: webhook.value } : undefined),
      ...(Option.isSome(liveWebhook) ? { [livePolarWebhookKey]: liveWebhook.value } : undefined),
      ...(Option.isSome(alertMode) ? { ALERT_DELIVERY_MODE: alertMode.value } : undefined),
      ...(Option.isSome(customerAlertsEnabled)
        ? { JUNKYARD_CUSTOMER_ALERTS_ENABLED: customerAlertsEnabled.value }
        : undefined),
      ...(Option.isSome(nightmailApiKey)
        ? { NIGHTMAIL_API_KEY: nightmailApiKey.value }
        : undefined),
      ...(Option.isSome(nightmailFromEmail)
        ? { NIGHTMAIL_FROM_EMAIL: nightmailFromEmail.value }
        : undefined),
      ...(Option.isSome(nightmailBaseUrl)
        ? { NIGHTMAIL_BASE_URL: nightmailBaseUrl.value }
        : undefined),
      ...(Option.isSome(nightmailWebhookSecret)
        ? { NIGHTMAIL_WEBHOOK_SECRET: nightmailWebhookSecret.value }
        : undefined),
      ...(Option.isSome(contactEmail) ? { CONTACT_EMAIL: contactEmail.value } : undefined),
      ...(Option.isSome(unsubscribeSecret)
        ? { PARALLEL_UNSUBSCRIBE_SECRET: unsubscribeSecret.value }
        : undefined),
      ...(Option.isSome(discordBotToken)
        ? { DISCORD_BOT_TOKEN: discordBotToken.value }
        : undefined),
      ...(Option.isSome(prodWrites) ? { JUNKYARD_PRODUCTION_WRITES: prodWrites.value } : undefined),
    };

    const props = {
      main: import.meta.url,
      build: apiBuild,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat" as const] },
      workersDev: true,
      env,
    };

    if (dev) return props;

    return {
      ...props,
      // Uploads only after the snapshots this version reads exist.
      env: { ...env, YARD_SNAPSHOT_FORMAT: yield* yardSnapshotFill },
      ...(yield* workerArtifact("API", "api.js")),
      placement: { region: yield* Config.NonEmptyString("CLOUD_PLACEMENT_REGION") },
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;
    const account = yield* Cloudflare.Workers.bindWorker(Account);

    const donorPhotoBucket = yield* Cloudflare.R2.ReadWriteBucket(donorPhotos).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const yardSnapshots = yield* Cloudflare.R2.ReadBucket(dashboardAssets).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
      Effect.map(snapshotReader),
    );

    yield* scheduleInbox(database);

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

        const shadow = req.method === "POST" && path === "/internal/polar/shadow";

        const livePolar =
          req.method === "POST" &&
          (path === "/api/webhooks/polar" || path === "/api/auth/polar/webhooks");

        const liveNightmail = req.method === "POST" && path === "/api/webhooks/nightmail";

        const inbox = req.method === "POST" && path === "/internal/alerts/test-inbox";
        const matching = req.method === "POST" && path === "/internal/alert-match";
        const donorPhotoWrite = req.method === "PUT" && path.startsWith(storeDonorPhotoPath);
        const donorPhotoRead = req.method === "GET" && path.startsWith(storeDonorPhotoPath);
        const mirroredPhotoWrite = req.method === "PUT" && path.startsWith(storeMirroredPhotoPath);
        const mirroredPhotoRead = req.method === "GET" && path.startsWith(storeMirroredPhotoPath);

        const donorPhotoRefWrite =
          req.method === "PUT" && path.startsWith(storeDonorPhotoReferencePath);

        const donorPhotoRefRead =
          req.method === "GET" && path.startsWith(storeDonorPhotoReferencePath);

        const donorPhotoInternal =
          donorPhotoWrite ||
          donorPhotoRead ||
          mirroredPhotoWrite ||
          mirroredPhotoRead ||
          donorPhotoRefWrite ||
          donorPhotoRefRead;

        const read = req.method === "GET" || req.method === "HEAD";
        const yardPhoto = read && path.startsWith("/api/yard-photos/");
        const yardOsVinDecode = req.method === "GET" && path === "/api/yard-os/vin-decode";

        const yardOsApi =
          (req.method === "GET" || req.method === "POST") &&
          path.startsWith("/api/yard-os/") &&
          !yardOsVinDecode;

        const mcpEndpoint = path === "/mcp";
        const status = read ? statusPath(path) : undefined;
        const catalog = read ? sitemapKind(path) : null;
        const slug = read ? legacyInventorySlug(path) : undefined;

        const yard = read ? YardDetailRoute.parse(path) : null;
        const publicYardFeedSlug = read ? parseInternalYardFeedSlug(path) : null;
        const yardBountiesSlug = read ? parseYardBountiesSlug(path) : null;
        const nearbyBounties = read && path === "/api/bounties/nearby";
        const bountyShippingYards = read && path === "/api/bounties/shipping-yards";

        if (
          !browse &&
          !dashboardSearch &&
          !yard &&
          !publicYardFeedSlug &&
          !yardBountiesSlug &&
          !nearbyBounties &&
          !bountyShippingYards &&
          !yardPhoto &&
          !yardOsVinDecode &&
          !yardOsApi &&
          !mcpEndpoint &&
          !ready &&
          !searching &&
          !matching &&
          !inbox &&
          !donorPhotoInternal &&
          !shadow &&
          !livePolar &&
          !liveNightmail &&
          !catalog &&
          !slug &&
          !status
        )
          return HttpServerResponse.empty({ status: 404 });

        if (
          caller === "marketing" &&
          !(
            dashboardSearch ||
            browse ||
            yard ||
            publicYardFeedSlug ||
            yardBountiesSlug ||
            nearbyBounties ||
            bountyShippingYards ||
            yardPhoto ||
            donorPhotoInternal ||
            yardOsVinDecode ||
            yardOsApi ||
            mcpEndpoint ||
            catalog ||
            slug ||
            status ||
            livePolar ||
            liveNightmail
          )
        )
          return HttpServerResponse.empty({ status: 404 });

        if (caller === "http" && !yardPhoto && !(yield* hasOracleAccess(req.headers.authorization)))
          return HttpServerResponse.empty({ status: 401 });

        if (nearbyBounties)
          return yield* nearbyBountiesResponse(url).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.catch(() =>
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 503,
                  headers: { "cache-control": "private, no-store" },
                }),
              ),
            ),
          );

        if (bountyShippingYards)
          return yield* shippingYardsResponse(url, resolveZipCoordinates).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.catch(() =>
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 503,
                  headers: { "cache-control": "private, no-store" },
                }),
              ),
            ),
          );

        if (yardBountiesSlug)
          return yield* readYardLocalBountiesResponse(yardBountiesSlug).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.catch(() =>
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 503,
                  headers: { "cache-control": "private, no-store" },
                }),
              ),
            ),
          );

        if (yardPhoto) return yield* serveYardPhoto(path, req.method === "HEAD" ? "HEAD" : "GET");

        if (yardOsVinDecode)
          return yield* yardOsVinDecodeResponse(url.searchParams.get("vin")).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.catch(() =>
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 503,
                  headers: {
                    "cache-control": "private, no-store",
                    "x-robots-tag": "noindex, nofollow",
                  },
                }),
              ),
            ),
          );

        if (yardOsApi)
          return yield* handleYardOsApiRequest(url, account, donorPhotoBucket).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.catch(() =>
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 503,
                  headers: {
                    "cache-control": "private, no-store",
                    "x-robots-tag": "noindex, nofollow",
                  },
                }),
              ),
            ),
          );

        if (mcpEndpoint) {
          const ebayCampaignId =
            caller === "marketing" ? (req.headers["x-jyi-ebay-campaign-id"] ?? null) : null;

          return yield* handleMcpHttpRequest({
            toolDeps: { ebayCampaignId },
          }).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.catch(() =>
              HttpServerResponse.json(
                jsonRpcError(
                  null,
                  MCP_ERROR_CODES.internalError,
                  "Junkyard Index inventory is temporarily unavailable. Please try again shortly.",
                ),
                {
                  status: 503,
                  headers: mcpResponseHeaders(req.headers["mcp-protocol-version"]),
                },
              ).pipe(
                Effect.orElseSucceed(() =>
                  HttpServerResponse.empty({
                    status: 503,
                    headers: mcpResponseHeaders(req.headers["mcp-protocol-version"]),
                  }),
                ),
              ),
            ),
          );
        }

        if (donorPhotoWrite) return yield* storeDonorPhoto(path, donorPhotoBucket);

        if (donorPhotoRead) return yield* readDonorPhoto(path, donorPhotoBucket);

        if (mirroredPhotoWrite) return yield* storeMirroredPhoto(path, donorPhotoBucket);

        if (mirroredPhotoRead) return yield* readMirroredPhoto(path, donorPhotoBucket);

        if (donorPhotoRefWrite) return yield* storeDonorPhotoReference(path, donorPhotoBucket);

        if (donorPhotoRefRead) return yield* readDonorPhotoReference(path, donorPhotoBucket);

        if (status)
          return yield* statusResponse(status, yardSnapshots).pipe(
            Effect.provide(database),
            Effect.tapCause(reportFailure("api.read")),
            Effect.orElseSucceed(() => statusUnavailable),
          );

        if (dashboardSearch) {
          const productionWrites = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
            Config.withDefault(false),
            Effect.orDie,
          );

          return yield* resolveSearchViewer(
            url.hostname,
            req.headers.cookie,
            account,
            productionWrites,
          ).pipe(
            Effect.flatMap((viewer) =>
              dashboardSearchResponse(
                url.searchParams,
                viewer,
                path === "/internal/dashboard-search" ? "search" : "filters",
                req.headers["save-data"] === "on",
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
        }

        if (inbox)
          return yield* runInboxTick.pipe(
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

        if (shadow)
          return yield* receiveShadowDelivery.pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
          );

        if (livePolar)
          return yield* receiveLivePolarWebhook.pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
          );

        if (liveNightmail)
          return yield* receiveNightmailWebhook.pipe(
            Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
          );

        const directory = publicYardFeedSlug
          ? readPublicYardFeed(publicYardFeedSlug, url.searchParams)
          : yard
            ? readYardPage(
                edgeReader(yardSnapshots),
                path,
                yard,
                caller === "marketing" &&
                  req.headers.accept === "application/vnd.junkyard.yard-head+json"
                  ? "redirect-metadata"
                  : "canonical",
              )
            : slug
              ? readLegacyInventory(edgeReader(yardSnapshots), slug)
              : catalog === "cars"
                ? readCarSitemap
                : catalog
                  ? readDirectorySitemap(edgeReader(yardSnapshots), catalog)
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
            Effect.tapCause(reportFailure("api.read")),
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request),
            ),
            Effect.map((response) =>
              HttpServerResponse.toWeb(response, { withoutBody: request.method === "HEAD" }),
            ),
          ),
        readInventoryBuffered: (wire) => {
          const request = deserializeRequest(wire);

          return handle("marketing").pipe(
            Effect.tapCause(reportFailure("api.read")),
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request),
            ),
            Effect.flatMap((response) =>
              Effect.promise(() =>
                serializeResponse(
                  HttpServerResponse.toWeb(response, { withoutBody: wire.method === "HEAD" }),
                  { withoutBody: wire.method === "HEAD" },
                ),
              ),
            ),
          );
        },
      }),
    };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
