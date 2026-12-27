import {
  clearAccountHintSetCookie,
  encodeHeaderSlot,
  hasAccountHintCookieInHeader,
  parseAccountHintFromCookieHeader,
  renderEdgeAccountSlotHtml,
  type InitialAccountSlot,
} from "@junkyard-index/marketing/header-account";
import { Experiments, type ExperimentAssignments } from "@junkyard-index/marketing/experiments";
import {
  PartsAffiliate,
  type PartsAffiliateConfig,
} from "@junkyard-index/marketing/parts-affiliate";
import { planAction, type PricingViewer } from "@junkyard-index/marketing/pricing-plans";
import { donorPhotos } from "./photos/bucket.ts";
import { photoPrefix } from "./photos/donor-photo.ts";
import { storeDonorPhotoPath, storeDonorPhotoReferencePath } from "./photos/donor-photo-write.ts";
import { preservedPhotoResponse } from "./photos/photo-response.ts";
import {
  permitsKilleenRead,
  permitsPricingRead,
  permitsRolloutRead,
  readKilleenGrant,
  readPricingGrant,
  readRolloutGrant,
} from "./infrastructure/rollout-read-grant.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { ingressBindings } from "../alchemy.ingress.ts";
import {
  buyerCacheControl,
  readStage,
  isBuyerRead,
  isRestorableGuestPage,
  isPhotoRead,
  rehearsalOwner,
} from "./infrastructure/marketing-ingress.ts";
import { savedSearchResponse } from "./account/saved-searches/route.ts";
import type { BillingOverview } from "./subscriptions/billing-overview.ts";
import {
  checkoutReturnTo,
  rememberCheckoutReturn,
  resolveBillingReturnLocation,
} from "./subscriptions/billing-return.ts";
import { unsubscribeResponse } from "./subscriptions/unsubscribe-route.ts";
import { formResponse } from "./forms/route.ts";
import {
  bountyApiResponse,
  bountyConnectOnboardResponse,
  bountyConnectSyncResponse,
  bountyEscrowCheckoutResponse,
  bountyEscrowReleaseResponse,
  bountyProofUploadResponse,
  bountyStripeWebhookResponse,
  parseBountiesPreloadFilter,
} from "./bounties/route.ts";
import { parseYardBountiesSlug } from "./bounties/yard-match.ts";
import { buyerTelemetryResponse } from "./telemetry/posthog.ts";
import { buyerTelemetry, telemetryBindings } from "../alchemy.telemetry.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import { ByteSize, Clock, Config, Effect, Option, Predicate, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { getSessionCookie } from "better-auth/cookies";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { Slug } from "@junkyard-index/inventory/slug";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { killeenDocumentPath, serveKilleenDocument } from "./infrastructure/killeen-document.ts";
import { serveYardRedirect } from "./infrastructure/yard-redirect.ts";
import { YardDocument, yardDocument } from "./infrastructure/yard-page-route.ts";
import {
  readCachedYardDocument,
  readLastGoodYardDocument,
  readYardWithFallback,
  writeCachedYardDocument,
} from "./infrastructure/yard-document-cache.ts";
import { applyAutomaticOrigin, lookupZip, readEdgeLocation } from "./dashboard-location.ts";
import { dashboardAssets, dashboardSite } from "../alchemy.dashboard-assets.ts";
import { recoverDashboardAsset } from "./infrastructure/read-dashboard-asset.ts";
import type { ReadBucketClient } from "alchemy/Cloudflare/R2";
import { Dashboard, type DashboardRenderer } from "./infrastructure/dashboard-worker.ts";
import { Account, type ViewerService } from "./infrastructure/account-worker.ts";
import {
  serializedResponseText,
  serializedResponseToHttp,
  serializedResponseToWeb,
  serializeRequestInit,
} from "./infrastructure/rpc-http.ts";
import { AdminAction } from "./account/admin-contract.ts";
import { loadPersonalInvitePayload } from "./account/personal-invite-loader.ts";
import { AccountSettingsAction } from "./account/settings-contract.ts";
import { protectedRoute, sessionCookie } from "./account/guest-route.ts";
import { Api, type InventoryReader } from "./infrastructure/api-worker.ts";
import { Marketing } from "./infrastructure/marketing-worker.ts";
import { serveDirectoryPage } from "./infrastructure/directory-page-route.ts";
import { serveModelPage } from "./infrastructure/model-page-route.ts";
import { fetchSiteAsset, serveMakePage } from "./infrastructure/make-page-route.ts";
import { legacyInventorySlug } from "./infrastructure/legacy-inventory-route.ts";
import { sitemapKind } from "./infrastructure/sitemap-route.ts";
import { marketingBuild, marketingCompatibility } from "./infrastructure/worker-build.ts";
import { hasOracleAccess, oracleKey, oracleKeyName } from "./infrastructure/oracle-access.ts";
import { statusPath } from "./status/path.ts";
import { statusUnavailable } from "./status/unavailable.ts";
import { checkPublicFeedRateLimit } from "./public-yard-feed/rate-limit.ts";
import {
  PUBLIC_YARD_FEED_CORS_HEADERS,
  parsePublicYardFeedSlug,
} from "./public-yard-feed/response.ts";
import { checkMcpEdgeRateLimit } from "./mcp/server.ts";
import { MCP_ERROR_CODES, jsonRpcError, mcpResponseHeaders } from "./mcp/protocol.ts";
import {
  detectAiCrawler,
  extractMcpTelemetryProbe,
  recordAiCrawlerHit,
  recordMcpRequestTelemetry,
} from "./telemetry/ai-telemetry.ts";

const FetchBinding = Schema.declare(
  (value): value is { readonly fetch: (request: Request) => Promise<Response> } =>
    Predicate.hasProperty(value, "fetch") && Predicate.isFunction(value.fetch),
);

class AssetUnavailable extends Schema.TaggedError<AssetUnavailable>()("AssetUnavailable", {}) {}

const documents = new Set([
  "/home",
  "/pricing",
  "/pro",
  "/parts-puller",
  "/guides",
  "/guides/salvage-yard-arrival-alerts",
  "/guides/how-to-search-junkyard-inventory",
  "/compare/row52-vs-junkyard-index",
  "/compare/pick-n-pull-vs-lkq-pick-your-part",
  "/compare/car-part-vs-junkyard-index",
  "/map",
  "/privacy",
  "/terms",
  "/cars",
  "/chains",
  "/junkyards",
  "/contact",
  "/request-yard",
]);

const routes = new Set([
  ...documents,
  "/",
  "/yards",
  "/status",
  "/opengraph-image",
  "/robots.txt",
  "/llms.txt",
  "/.well-known/openai-apps-challenge",
  "/sitemap.xml",
  "/favicon.svg",
  "/icon.png",
  "/apple-icon.png",
]);

const nonPersonAgent =
  /(?:^|[^u]|(?:^|[^c])u)bot(?:\b|[/_])|crawl|spider|slurp|facebookexternalhit|embedly|whatsapp|preview|inspectiontool|lighthouse|headless|curl\/|wget\/|python-|scrapy|okhttp|java\/|go-http-client|axios\/|node-fetch|undici/i;

function isCrawlerUserAgent(userAgent: string | undefined): boolean {
  const agent = userAgent?.trim();

  return !agent || nonPersonAgent.test(agent);
}

const redirect = (location: string) =>
  HttpServerResponse.empty({ status: 308, headers: { location } });

const decodeBinding = Schema.decodeUnknownEffect(FetchBinding);

const fetchBinding = (target: typeof FetchBinding.Type, url: URL, method: string) =>
  fetchSiteAsset(target, url, url.pathname + url.search, method).pipe(
    Effect.mapError(() => new AssetUnavailable()),
    Effect.map(HttpServerResponse.fromWeb),
  );

const serve = Effect.fnUntraced(function* (
  dashboard: DashboardRenderer,
  account: ViewerService,
  api: InventoryReader,
  archive: ReadBucketClient,
  photos: ReadBucketClient,
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  stage: ReturnType<typeof readStage>,
  experimentAssignments: ExperimentAssignments,
  affiliateConfig: PartsAffiliateConfig,
) {
  const path = url.pathname;
  const env = yield* Cloudflare.WorkerEnvironment;
  const productionWrites = stage === "production" && env.JUNKYARD_PRODUCTION_WRITES === "true";

  const previewWrites =
    stage === "verification" &&
    env.JUNKYARD_READ_INGRESS === "preview" &&
    env.JUNKYARD_PREVIEW_WRITES === "true";

  const interactiveWrites = productionWrites || previewWrites;

  if (
    stage === "production" &&
    url.hostname.replace(/\.$/u, "") === "www.junkyardindex.com" &&
    (request.method === "GET" || request.method === "HEAD")
  ) {
    return HttpServerResponse.empty({
      status: 308,
      headers: { location: "https://junkyardindex.com" + url.pathname + url.search },
    });
  }

  if (path === "/api/buyer-telemetry") return yield* buyerTelemetryResponse;

  if (productionWrites && path === "/api/billing/checkout-return") {
    return HttpServerResponse.empty({
      status: 303,
      headers: { location: "/search?subscription=success" },
    });
  }

  if (
    productionWrites &&
    (path === "/api/webhooks/polar" ||
      path === "/api/auth/polar/webhooks" ||
      path === "/api/webhooks/nightmail")
  ) {
    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });

    const body = yield* request.arrayBuffer.pipe(Effect.mapError(() => new AssetUnavailable()));

    const headers = new Headers();

    for (const key of ["content-type", "webhook-id", "webhook-signature", "webhook-timestamp"]) {
      const value = request.headers[key];

      if (value !== undefined) headers.set(key, value);
    }

    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(
        serializeRequestInit(url, { method: "POST", headers, body }),
      ),
    );
  }

  if (interactiveWrites && path.startsWith("/api/auth/")) {
    const headers = new Headers();

    for (const [key, value] of Object.entries(request.headers)) {
      if (value !== undefined) headers.set(key, value);
    }

    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : yield* request.arrayBuffer.pipe(Effect.mapError(() => new AssetUnavailable()));

    const authResponse = yield* account.handleAuthBuffered(
      serializeRequestInit(url, {
        method: request.method,
        headers,
        body: body ?? null,
      }),
    );

    if (path === "/api/auth/sign-out") {
      return serializedResponseToHttp(authResponse, [
        clearAccountHintSetCookie(url.protocol === "https:"),
      ]);
    }

    return serializedResponseToHttp(authResponse);
  }

  if (productionWrites && path === "/api/webhooks/stripe") {
    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });

    const signature = request.headers["stripe-signature"];

    if (!signature) return HttpServerResponse.empty({ status: 400 });

    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(1)),
      Effect.option,
    );

    if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });

    return HttpServerResponse.empty({
      status: yield* account.stripeWebhook(body.value, signature),
    });
  }

  if (interactiveWrites && path === "/api/webhooks/stripe-connect") {
    return yield* bountyStripeWebhookResponse(account, interactiveWrites);
  }

  if (productionWrites && path === "/api/dashboard/billing-return") {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

    const returnTo = checkoutReturnTo(url.searchParams, request.cookies);
    const cookie = sessionCookie(request.headers.cookie);
    const paid = cookie ? yield* account.checkoutReturn(cookie) : null;
    const location = resolveBillingReturnLocation(paid, returnTo);

    return HttpServerResponse.empty({ status: 303, headers: { location } });
  }

  if (productionWrites && path === "/api/dashboard/billing-checkout") {
    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });

    if (request.headers.origin !== url.origin) return HttpServerResponse.empty({ status: 403 });
    const cookie = sessionCookie(request.headers.cookie);

    if (!cookie) return HttpServerResponse.empty({ status: 401 });

    const body = yield* request.json.pipe(Effect.option);

    const plan = Option.flatMap(body, (raw) =>
      Schema.decodeUnknownOption(
        Schema.Struct({
          provider: Schema.Literals(["stripe", "polar"]),
          termsVersion: Schema.Literal(AuthPage.termsVersion),
          tier: Schema.Literals(["lite", "full"]),
          interval: Schema.Literals(["monthly", "annual"]),
          returnTo: Schema.optionalKey(Schema.String),
        }),
      )(raw),
    );

    if (Option.isNone(plan)) return HttpServerResponse.empty({ status: 400 });

    const checkout = yield* account.createCheckout(
      cookie,
      plan.value.tier,
      plan.value.interval,
      plan.value.provider,
    );

    return checkout.status === 200
      ? yield* rememberCheckoutReturn(
          yield* HttpServerResponse.json({ url: checkout.url }),
          plan.value.returnTo,
        )
      : HttpServerResponse.empty({ status: checkout.status });
  }

  if (productionWrites && path === "/api/dashboard/billing-portal") {
    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });

    if (request.headers.origin !== url.origin) return HttpServerResponse.empty({ status: 403 });
    const cookie = sessionCookie(request.headers.cookie);

    if (!cookie) return HttpServerResponse.empty({ status: 401 });

    const portal = yield* account.createPortal(cookie);

    return portal.status === 200
      ? yield* HttpServerResponse.json({ url: portal.url })
      : HttpServerResponse.empty({ status: portal.status });
  }

  if (interactiveWrites && path === "/api/dashboard/settings") {
    const cookie = sessionCookie(request.headers.cookie);

    if (request.method === "GET") {
      if (!cookie) return HttpServerResponse.empty({ status: 401 });

      const result = yield* account.readSettings(cookie);

      return result.ok
        ? yield* HttpServerResponse.json(result.state)
        : yield* HttpServerResponse.json({ error: result.error }, { status: result.status });
    }

    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST" } });

    if (request.headers.origin !== url.origin) return HttpServerResponse.empty({ status: 403 });

    if (!cookie) return HttpServerResponse.empty({ status: 401 });

    const body = yield* request.json.pipe(Effect.option);
    const parsed = Option.flatMap(body, Schema.decodeUnknownOption(AccountSettingsAction));

    if (Option.isNone(parsed))
      return yield* HttpServerResponse.json({ error: "Invalid settings action." }, { status: 400 });

    const result = yield* account.mutateSettings(cookie, parsed.value);

    if (!result.ok)
      return yield* HttpServerResponse.json({ error: result.error }, { status: result.status });

    const response = yield* HttpServerResponse.json(
      result.deleted ? { deleted: true } : { state: result.state },
    );

    if (result.deleted) {
      const web = HttpServerResponse.toWeb(response);
      const nextHeaders = new Headers(web.headers);
      nextHeaders.append(
        "set-cookie",
        "__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
      );
      nextHeaders.append("set-cookie", clearAccountHintSetCookie(url.protocol === "https:"));

      return HttpServerResponse.fromWeb(
        new Response(web.body, {
          status: web.status,
          statusText: web.statusText,
          headers: nextHeaders,
        }),
      );
    }

    return response;
  }

  if (interactiveWrites && path === "/api/dashboard/admin") {
    const cookie = sessionCookie(request.headers.cookie);

    if (request.method === "GET") {
      if (!cookie) return HttpServerResponse.empty({ status: 404 });

      const result = yield* account.readAdmin(cookie);

      return result.ok
        ? yield* HttpServerResponse.json(result.state)
        : HttpServerResponse.empty({ status: result.status });
    }

    if (request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST" } });

    if (request.headers.origin !== url.origin) return HttpServerResponse.empty({ status: 403 });

    if (!cookie) return HttpServerResponse.empty({ status: 404 });

    const body = yield* request.json.pipe(Effect.option);
    const parsed = Option.flatMap(body, Schema.decodeUnknownOption(AdminAction));

    if (Option.isNone(parsed))
      return yield* HttpServerResponse.json({ error: "Invalid admin action." }, { status: 400 });

    const result = yield* account.mutateAdmin(cookie, parsed.value);

    return result.ok
      ? yield* HttpServerResponse.json({ state: result.state })
      : yield* HttpServerResponse.json({ error: result.error }, { status: result.status });
  }

  if (
    (request.method === "PUT" || request.method === "GET") &&
    (path.startsWith(storeDonorPhotoPath) || path.startsWith(storeDonorPhotoReferencePath))
  ) {
    if (!(yield* hasOracleAccess(request.headers.authorization)))
      return HttpServerResponse.empty({ status: 404 });

    if (request.method === "GET") {
      const loaded = yield* api.readInventoryBuffered(
        serializeRequestInit(new URL(path, url.origin), { method: "GET" }),
      );

      return serializedResponseToHttp(loaded);
    }

    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4_000_000)),
      Effect.option,
    );

    if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });

    const stored = yield* api.readInventoryBuffered(
      serializeRequestInit(new URL(path, url.origin), {
        method: "PUT",
        body: new Uint8Array(body.value),
      }),
    );

    return serializedResponseToHttp(stored);
  }

  const proofPath = killeenDocumentPath(path);

  if (proofPath) {
    if (stage !== "private") return HttpServerResponse.empty({ status: 404 });

    if (
      !permitsKilleenRead(
        readKilleenGrant(env.JUNKYARD_KILLEEN_READ_GRANT),
        url,
        request.method,
        request.headers.cookie,
        request.headers.authorization,
        yield* Clock.currentTimeMillis,
      )
    )
      return HttpServerResponse.empty({ status: 401 });
  } else if (stage === "private") {
    if (
      !(yield* hasOracleAccess(request.headers.authorization)) &&
      !permitsRolloutRead(
        readRolloutGrant(env.JUNKYARD_ROLLOUT_READ_GRANT),
        url,
        request.method,
        request.headers.cookie,
        request.headers.authorization,
        yield* Clock.currentTimeMillis,
      ) &&
      !permitsPricingRead(
        readPricingGrant(env.JUNKYARD_PRICING_READ_GRANT),
        url,
        request.method,
        request.headers.cookie,
        request.headers.authorization,
        yield* Clock.currentTimeMillis,
      )
    )
      return HttpServerResponse.empty({ status: 401 });
  } else {
    const route = path.endsWith("/") && path !== "/" ? path.slice(0, -1) : path;

    const interactiveWriteRoute =
      interactiveWrites &&
      (route === "/api/dashboard/saved-searches" ||
        route === "/api/dashboard/billing-overview" ||
        route.startsWith("/api/yard-os/") ||
        route === "/api/contact" ||
        route === "/api/request-yard" ||
        route === "/api/pro-waitlist" ||
        route === "/api/part-pull-request" ||
        route === "/api/puller-signup" ||
        route === "/api/bounties" ||
        route === "/api/bounties/proof-photo" ||
        route === "/api/bounties/connect/onboard" ||
        route === "/api/bounties/connect/sync" ||
        route === "/api/bounties/escrow/checkout" ||
        route === "/api/bounties/escrow/release" ||
        route === "/api/forms/email" ||
        route === "/unsubscribe" ||
        route === "/api/unsubscribe" ||
        route === "/api/unsubscribe-all" ||
        route === "/subscribe" ||
        route === "/settings" ||
        route === "/settings/account" ||
        route === "/settings/billing" ||
        route === "/settings/notifications" ||
        route === "/settings/searches" ||
        route === "/admin" ||
        route === "/admin/sources" ||
        route === "/admin/alerts" ||
        route === "/admin/analytics" ||
        /^\/saved-searches\/[^/]+\/edit$/u.test(route) ||
        AuthPage.fromPath(route) !== null);

    const isMcpRoute = route === "/mcp";

    if (
      !interactiveWriteRoute &&
      !isMcpRoute &&
      request.method !== "GET" &&
      request.method !== "HEAD"
    )
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });

    if (stage === "verification" && !previewWrites) {
      const destination = rehearsalOwner(url);

      if (destination)
        return HttpServerResponse.empty({
          status: 307,
          headers: { location: destination, "referrer-policy": "no-referrer" },
        });
    }

    if (!interactiveWriteRoute && !isBuyerRead(route, routes)) {
      if (
        path.startsWith("/api/") ||
        path.startsWith("/internal/") ||
        path.startsWith("/build-data/")
      )
        return HttpServerResponse.empty({ status: 404 });
      const assets = yield* decodeBinding(env.ASSETS);

      return yield* fetchBinding(assets, new URL("/404.html", url), request.method).pipe(
        Effect.map(HttpServerResponse.setStatus(404)),
      );
    }
  }

  if (path === "/.well-known/openai-apps-challenge") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
    }

    const token = Schema.is(Schema.String)(env.JUNKYARD_OPENAI_APPS_CHALLENGE)
      ? env.JUNKYARD_OPENAI_APPS_CHALLENGE.trim()
      : "";

    if (!token) return HttpServerResponse.empty({ status: 404 });

    return HttpServerResponse.text(request.method === "HEAD" ? "" : token, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  if (path === "/mcp" || path === "/mcp/") {
    const mcpHeaders = mcpResponseHeaders(request.headers["mcp-protocol-version"]);

    if (request.method === "OPTIONS") {
      return HttpServerResponse.empty({ status: 204, headers: mcpHeaders });
    }

    if (request.method !== "POST") {
      return HttpServerResponse.empty({
        status: 405,
        headers: { ...mcpHeaders, allow: "POST, OPTIONS" },
      });
    }

    const edgeLimit = checkMcpEdgeRateLimit(request.headers, yield* Clock.currentTimeMillis);

    if (!edgeLimit.allowed) {
      yield* recordMcpRequestTelemetry({
        method: "rate_limited",
        toolName: null,
        status: 429,
        rateLimited: true,
        userAgent: request.headers["user-agent"],
      }).pipe(Effect.ignore);

      return yield* HttpServerResponse.json(
        jsonRpcError(
          null,
          MCP_ERROR_CODES.rateLimited,
          "Rate limit exceeded for Junkyard Index MCP. Please slow down and retry shortly.",
          { retryAfterSeconds: edgeLimit.retryAfterSeconds },
        ),
        {
          status: 429,
          headers: {
            ...mcpHeaders,
            "retry-after": String(edgeLimit.retryAfterSeconds),
          },
        },
      );
    }

    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
      Effect.option,
    );

    if (Option.isNone(body)) {
      return yield* HttpServerResponse.json(
        jsonRpcError(
          null,
          MCP_ERROR_CODES.invalidRequest,
          "Request body exceeds the 32 KiB limit.",
        ),
        { status: 413, headers: mcpHeaders },
      );
    }

    const probe = extractMcpTelemetryProbe(new TextDecoder().decode(body.value));
    const forwardHeaders = new Headers();

    for (const key of [
      "content-type",
      "accept",
      "mcp-protocol-version",
      "cf-connecting-ip",
      "x-forwarded-for",
      "user-agent",
    ]) {
      const value = request.headers[key];

      if (value !== undefined) forwardHeaders.set(key, value);
    }

    if (affiliateConfig.ebayCampaignId) {
      forwardHeaders.set("x-jyi-ebay-campaign-id", affiliateConfig.ebayCampaignId);
    }

    const mcpUrl = new URL("/mcp", url.origin);

    const apiRes = serializedResponseToHttp(
      yield* api.readInventoryBuffered(
        serializeRequestInit(mcpUrl, {
          method: "POST",
          headers: forwardHeaders,
          body: body.value,
        }),
      ),
    );

    yield* recordMcpRequestTelemetry({
      method: probe.method,
      toolName: probe.toolName,
      status: apiRes.status,
      rateLimited: apiRes.status === 429,
      userAgent: request.headers["user-agent"],
    }).pipe(Effect.ignore);

    return apiRes;
  }

  if (path.startsWith("/api/public/yards/")) {
    if (request.method === "OPTIONS") {
      return HttpServerResponse.empty({ status: 204, headers: PUBLIC_YARD_FEED_CORS_HEADERS });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return HttpServerResponse.empty({
        status: 405,
        headers: {
          ...PUBLIC_YARD_FEED_CORS_HEADERS,
          allow: "GET, HEAD, OPTIONS",
          "cache-control": "no-store",
        },
      });
    }

    const feedSlug = parsePublicYardFeedSlug(path);

    if (!feedSlug) {
      return yield* HttpServerResponse.json(
        { error: "Invalid yard feed path." },
        {
          status: 404,
          headers: { ...PUBLIC_YARD_FEED_CORS_HEADERS, "cache-control": "public, max-age=60" },
        },
      );
    }

    const feedLimit = checkPublicFeedRateLimit(request.headers, yield* Clock.currentTimeMillis);

    if (!feedLimit.allowed) {
      return yield* HttpServerResponse.json(
        {
          error: "Rate limit exceeded for public yard inventory feed. Retry shortly.",
          retryAfterSeconds: feedLimit.retryAfterSeconds,
        },
        {
          status: 429,
          headers: {
            ...PUBLIC_YARD_FEED_CORS_HEADERS,
            "cache-control": "no-store",
            "retry-after": String(feedLimit.retryAfterSeconds),
          },
        },
      );
    }

    const apiTarget = new URL("/internal/public-yard-feed/" + feedSlug, url.origin);
    apiTarget.search = url.search;

    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(serializeRequestInit(apiTarget, { method: request.method })),
    );
  }

  if (path.startsWith(photoPrefix) && !path.endsWith("/"))
    return yield* preservedPhotoResponse(path, photos);

  if (path === "/api/dashboard/saved-searches") return yield* savedSearchResponse(account);

  if (path === "/api/bounties") return yield* bountyApiResponse(account, interactiveWrites);

  if (path === "/api/bounties/nearby" || parseYardBountiesSlug(path)) {
    if (request.method !== "GET" && request.method !== "HEAD")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });

    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(serializeRequestInit(url, { method: request.method })),
    );
  }

  if (path === "/api/bounties/proof-photo")
    return yield* bountyProofUploadResponse(account, api, interactiveWrites);

  if (path === "/api/bounties/connect/onboard")
    return yield* bountyConnectOnboardResponse(account, interactiveWrites);

  if (path === "/api/bounties/connect/sync")
    return yield* bountyConnectSyncResponse(account, interactiveWrites);

  if (path === "/api/bounties/escrow/checkout")
    return yield* bountyEscrowCheckoutResponse(account, interactiveWrites);

  if (path === "/api/bounties/escrow/release")
    return yield* bountyEscrowReleaseResponse(account, interactiveWrites);

  if (interactiveWrites && path.startsWith("/api/yard-os/") && path !== "/api/yard-os/vin-decode") {
    if (request.method !== "GET" && request.method !== "POST")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST" } });

    if (request.method === "POST" && request.headers.origin !== url.origin)
      return HttpServerResponse.empty({ status: 403 });

    const headers = new Headers();
    const cookie = sessionCookie(request.headers.cookie);

    if (cookie) headers.set("cookie", cookie);

    const contentType = request.headers["content-type"];

    if (contentType) headers.set("content-type", contentType);

    const body =
      request.method === "POST"
        ? yield* request.arrayBuffer.pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4_000_000)),
            Effect.mapError(() => new AssetUnavailable()),
          )
        : undefined;

    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(
        serializeRequestInit(url, {
          method: request.method,
          headers,
          body: body ?? null,
        }),
      ),
    );
  }

  if (
    path === "/api/contact" ||
    path === "/api/request-yard" ||
    path === "/api/pro-waitlist" ||
    path === "/api/part-pull-request" ||
    path === "/api/puller-signup" ||
    path === "/api/forms/email"
  )
    return yield* formResponse(path, account, productionWrites);

  if (path === "/unsubscribe" || path === "/api/unsubscribe" || path === "/api/unsubscribe-all") {
    const assets = yield* decodeBinding(env.ASSETS);

    return yield* unsubscribeResponse(account, (kind) =>
      assets.fetch(new Request(new URL("/build-data/unsubscribe/" + kind + "/index.html", url))),
    );
  }

  const viewerRequest = path === "/api/dashboard/viewer";

  const mapPreferenceRequest = path === "/api/map/location-preference";

  if ((viewerRequest || mapPreferenceRequest) && request.method !== "GET")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

  if (request.method !== "GET" && request.method !== "HEAD")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });

  const route = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;

  if (path !== route && !path.startsWith("//")) return redirect(route + url.search);

  if (route === "/parts-puller") return redirect("/bounties" + url.search);

  if (statusPath(path))
    return yield* api
      .readInventoryBuffered(serializeRequestInit(new URL(path, url), { method: request.method }))
      .pipe(
        Effect.map((response) => serializedResponseToHttp(response)),
        Effect.tapCause(reportFailure("marketing.fetch")),
        Effect.orElseSucceed(() => statusUnavailable),
      );

  if (mapPreferenceRequest) {
    const cookie = sessionCookie(request.headers.cookie);

    return yield* HttpServerResponse.json(cookie ? yield* account.mapPreference(cookie) : null);
  }

  if (path === "/settings")
    return HttpServerResponse.empty({ status: 307, headers: { location: "/settings/searches" } });

  const protectedPage = protectedRoute(url);

  const subscribe = path === "/subscribe";
  const billingRequest = path === "/api/dashboard/billing-overview";
  let overview: BillingOverview | null = null;
  let trialEligible: boolean | null = null;

  if (subscribe || billingRequest) {
    // The rehearsal's checkout handoff must never point buyers back to the same origin.
    if (
      !productionWrites &&
      ["junkyardindex.com", "www.junkyardindex.com"].includes(url.hostname.replace(/\.$/u, ""))
    )
      return HttpServerResponse.empty({ status: 503 });

    if (billingRequest && request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });
    const cookie = sessionCookie(request.headers.cookie);

    if (cookie) {
      overview = yield* account.billingOverview(cookie);

      if (overview === "stripe-checkout") {
        trialEligible = yield* account
          .fullTrialEligible(cookie)
          .pipe(Effect.orElseSucceed(() => null));
      }
    }

    if (billingRequest) {
      if (overview === null) return HttpServerResponse.empty({ status: 401 });

      const jsonResponse = yield* HttpServerResponse.json(overview);

      return trialEligible === null
        ? jsonResponse
        : HttpServerResponse.setHeader(
            jsonResponse,
            "x-jyi-trial-eligible",
            trialEligible ? "true" : "false",
          );
    }
  }

  let savedPage = false;
  let preloadedSettingsJson: string | undefined;
  let preloadedSavedSearchesJson: string | undefined;

  let preloadedAccountHint: {
    readonly name: string | null;
    readonly email: string;
    readonly image: string | null;
  } | null = null;

  if (viewerRequest || (protectedPage && !overview)) {
    const cookie = sessionCookie(request.headers.cookie);

    if (
      viewerRequest &&
      interactiveWrites &&
      cookie &&
      url.searchParams.get("kind") === "pricing"
    ) {
      const billing = yield* account.billingOverview(cookie);

      return yield* HttpServerResponse.json(
        billing ? { kind: "account", billing } : { kind: "guest" },
      );
    }

    if (viewerRequest) {
      const kind = cookie && !subscribe ? yield* account.viewer(cookie) : "guest";

      return yield* HttpServerResponse.json({ kind });
    }

    if (!protectedPage) return HttpServerResponse.empty({ status: 503 });

    const isSettingsWorkspace =
      path === "/settings/account" ||
      path === "/settings/billing" ||
      path === "/settings/notifications";

    const isSavedSearchRoute =
      path === "/settings/searches" || /^\/saved-searches\/[^/]+\/edit$/u.test(path);

    if (!cookie) {
      const html = `<!DOCTYPE html><html lang="en"><head><title>${protectedPage.title}</title><meta name="robots" content="noindex, nofollow"></head><body></body></html>`;

      return HttpServerResponse.text(request.method === "HEAD" ? "" : html, {
        contentType: "text/html; charset=utf-8",
        status: 307,
        headers: {
          location: "/auth/sign-in?returnTo=" + encodeURIComponent(protectedPage.returnTo),
        },
      });
    }

    if (isSettingsWorkspace && interactiveWrites) {
      const settingsResult = yield* account.readSettings(cookie);

      if (!settingsResult.ok) {
        if (settingsResult.status === 401) {
          const html = `<!DOCTYPE html><html lang="en"><head><title>${protectedPage.title}</title><meta name="robots" content="noindex, nofollow"></head><body></body></html>`;

          return HttpServerResponse.text(request.method === "HEAD" ? "" : html, {
            contentType: "text/html; charset=utf-8",
            status: 307,
            headers: {
              location: "/auth/sign-in?returnTo=" + encodeURIComponent(protectedPage.returnTo),
            },
          });
        }

        return HttpServerResponse.empty({ status: settingsResult.status });
      }

      preloadedSettingsJson = encodeURIComponent(JSON.stringify(settingsResult.state));
      preloadedAccountHint = {
        name: settingsResult.state.user.name.trim() || null,
        email: settingsResult.state.user.email,
        image: settingsResult.state.user.image,
      };
      savedPage = true;
    } else if (isSavedSearchRoute) {
      const [saved, settingsResult] = yield* Effect.all(
        [
          account.readSavedSearches(cookie),
          interactiveWrites
            ? account.readSettings(cookie).pipe(Effect.option)
            : Effect.succeed(Option.none()),
        ],
        { concurrency: "unbounded" },
      );

      if (!("state" in saved)) {
        if (saved.status === 401) {
          const html = `<!DOCTYPE html><html lang="en"><head><title>${protectedPage.title}</title><meta name="robots" content="noindex, nofollow"></head><body></body></html>`;

          return HttpServerResponse.text(request.method === "HEAD" ? "" : html, {
            contentType: "text/html; charset=utf-8",
            status: 307,
            headers: {
              location: "/auth/sign-in?returnTo=" + encodeURIComponent(protectedPage.returnTo),
            },
          });
        }

        return HttpServerResponse.empty({ status: saved.status });
      }

      if (saved.state.owner === "vercel") {
        if (
          ["junkyardindex.com", "www.junkyardindex.com"].includes(url.hostname.replace(/\.$/u, ""))
        )
          return HttpServerResponse.empty({ status: 503 });

        return HttpServerResponse.empty({
          status: 307,
          headers: { location: "https://junkyardindex.com" + protectedPage.returnTo },
        });
      }

      preloadedSavedSearchesJson = encodeURIComponent(JSON.stringify(saved.state));

      if (Option.isSome(settingsResult) && settingsResult.value.ok) {
        preloadedSettingsJson = encodeURIComponent(JSON.stringify(settingsResult.value.state));
        preloadedAccountHint = {
          name: settingsResult.value.state.user.name.trim() || null,
          email: settingsResult.value.state.user.email,
          image: settingsResult.value.state.user.image,
        };
      }

      savedPage = true;
    } else {
      const kind = !subscribe ? yield* account.viewer(cookie) : "guest";

      if (kind !== "account") {
        const html = `<!DOCTYPE html><html lang="en"><head><title>${protectedPage.title}</title><meta name="robots" content="noindex, nofollow"></head><body></body></html>`;

        return HttpServerResponse.text(request.method === "HEAD" ? "" : html, {
          contentType: "text/html; charset=utf-8",
          status: 307,
          headers: {
            location: "/auth/sign-in?returnTo=" + encodeURIComponent(protectedPage.returnTo),
          },
        });
      }

      return HttpServerResponse.empty({ status: 503 });
    }
  }

  if (path === "/" && getSessionCookie(new Headers(request.headers)))
    return HttpServerResponse.empty({ status: 307, headers: { location: "/search" } });

  if (path === "/yards") return redirect("/junkyards" + url.search);

  // The public status page is hosted by Better Stack; keep the old path working.
  if (path === "/status")
    return HttpServerResponse.empty({
      status: 302,
      headers: { location: "https://status.junkyardindex.com" },
    });

  if (path === "/api/visitor-location") {
    const geo = readEdgeLocation(request.source);

    const location = Option.isSome(geo)
      ? { lat: geo.value.cf.latitude, lng: geo.value.cf.longitude }
      : null;

    return request.method === "HEAD"
      ? HttpServerResponse.empty({ headers: { "content-type": "application/json" } })
      : yield* HttpServerResponse.json({ location });
  }

  if (path.startsWith("/api/yard-photos/"))
    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(
        serializeRequestInit(new URL(path, url), { method: request.method }),
      ),
    );

  if (path === "/api/dashboard/zip") {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

    return yield* lookupZip(url.searchParams.get("zip"));
  }

  if (path === "/api/yard-os/vin-decode") {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(serializeRequestInit(url, { method: "GET" })),
    );
  }

  if (path === "/yard-os/manifest.webmanifest") {
    const manifest = JSON.stringify({
      name: "Yard OS: Scan-to-Web Intake",
      short_name: "Yard OS",
      description: "15-second mobile VIN barcode scan-to-web inventory intake for salvage yards.",
      start_url: "/yard-os/demo",
      scope: "/yard-os",
      display: "standalone",
      background_color: "#09090b",
      theme_color: "#09090b",
      icons: [
        { src: "/icon.png", sizes: "48x48", type: "image/png" },
        { src: "/apple-icon.png", sizes: "180x180", type: "image/png" },
      ],
    });

    return HttpServerResponse.text(request.method === "HEAD" ? "" : manifest, {
      status: 200,
      headers: {
        "content-type": "application/manifest+json; charset=utf-8",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  if (path === "/api/auth/ok")
    return request.method === "HEAD"
      ? HttpServerResponse.empty({ status: 200, headers: { "content-type": "application/json" } })
      : yield* HttpServerResponse.json({ ok: false });

  const readBrowseAsset = Effect.gen(function* () {
    const assets = yield* decodeBinding(env.ASSETS);

    const response = yield* fetchBinding(
      assets,
      new URL("/build-data/search-browse.json", url.origin),
      "GET",
    );

    if (response.status !== 200) return HttpServerResponse.empty({ status: 503 });

    return HttpServerResponse.setHeader(response, "content-type", "application/json");
  });

  const auth = AuthPage.fromPath(path);

  const isAdminRoute =
    interactiveWrites &&
    (path === "/admin" ||
      path === "/admin/sources" ||
      path === "/admin/alerts" ||
      path === "/admin/analytics");

  let preloadedAdminBody: string | undefined;

  if (isAdminRoute) {
    const cookie = sessionCookie(request.headers.cookie);

    if (!cookie) {
      const assets = yield* decodeBinding(env.ASSETS);

      return yield* fetchBinding(assets, new URL("/404.html", url), request.method).pipe(
        Effect.map(HttpServerResponse.setStatus(404)),
      );
    }

    const adminResult = yield* account.readAdmin(cookie);

    if (!adminResult.ok) {
      const assets = yield* decodeBinding(env.ASSETS);

      return yield* fetchBinding(assets, new URL("/404.html", url), request.method).pipe(
        Effect.map(HttpServerResponse.setStatus(adminResult.status)),
      );
    }

    preloadedAdminBody = JSON.stringify(adminResult.state);
  }

  const personalInviteMatch = /^\/for\/([^/]+)$/u.exec(path);
  const personalInviteToken = personalInviteMatch?.[1] ?? null;

  if (path.startsWith("/api/for/")) {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

    const apiToken = /^\/api\/for\/([^/]+)$/u.exec(path)?.[1];

    if (!apiToken) return HttpServerResponse.empty({ status: 404 });

    const payload = yield* loadPersonalInvitePayload(apiToken, url, account, api);

    return yield* HttpServerResponse.json(payload, {
      headers: {
        "cache-control": "private, no-store",
        "referrer-policy": "no-referrer",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  let preloadedPersonalInviteBody: string | undefined;

  if (personalInviteToken !== null) {
    const payload = yield* loadPersonalInvitePayload(personalInviteToken, url, account, api);
    preloadedPersonalInviteBody = JSON.stringify(payload);
  }

  const isYardOsRoute =
    path === "/yard-os" || path === "/yard-os/demo" || path.startsWith("/yard-os/invite/");

  let preloadedBountiesBody: string | undefined;

  if (path === "/bounties" && request.method === "GET") {
    const cookie = sessionCookie(request.headers.cookie) ?? "";

    const loaded = yield* account
      .readBountyBoard(cookie, parseBountiesPreloadFilter(url.searchParams))
      .pipe(Effect.option);

    if (Option.isSome(loaded) && loaded.value.ok)
      preloadedBountiesBody = JSON.stringify(loaded.value.state);
  }

  if (
    path === "/search" ||
    isYardOsRoute ||
    path === "/bounties" ||
    subscribe ||
    auth ||
    savedPage ||
    isAdminRoute ||
    personalInviteToken !== null
  ) {
    const headers = new Headers();

    for (const name of ["accept", "accept-language", "user-agent"]) {
      const value = request.headers[name];

      if (value !== undefined) headers.set(name, value);
    }

    let preloadedLocationJson: string | undefined;
    let preloadedSearchBody: string | undefined;
    let browseJson: string | null | undefined;

    const readBrowseAssetText = Effect.gen(function* () {
      const assets = yield* decodeBinding(env.ASSETS);
      const asset = yield* fetchSiteAsset(assets, url, "/build-data/search-browse.json", "GET");

      if (asset.status !== 200) {
        yield* Effect.tryPromise({
          try: () => asset.body?.cancel() ?? Promise.resolve(),
          catch: () => new AssetUnavailable(),
        }).pipe(Effect.ignore);

        return null;
      }

      return yield* Effect.tryPromise({
        try: () => asset.text(),
        catch: () => new AssetUnavailable(),
      });
    }).pipe(Effect.orElseSucceed(() => null));

    if (
      path === "/search" &&
      request.method === "GET" &&
      !isCrawlerUserAgent(request.headers["user-agent"])
    ) {
      const cookie = sessionCookie(request.headers.cookie);
      const searchApiUrl = new URL(url);
      searchApiUrl.pathname = "/internal/dashboard-search";
      applyAutomaticOrigin(searchApiUrl.searchParams, readEdgeLocation(request.source));

      const [loadedBrowse, searchRes, savedRes, locationRes] = yield* Effect.all(
        [
          readBrowseAssetText,
          api
            .readInventoryBuffered(
              serializeRequestInit(searchApiUrl, {
                headers: cookie ? { cookie } : undefined,
              }),
            )
            .pipe(Effect.option),
          cookie && interactiveWrites
            ? account.readSavedSearches(cookie).pipe(Effect.option)
            : Effect.succeed(Option.none()),
          cookie
            ? account.searchLocationPreference(cookie).pipe(Effect.option)
            : Effect.succeed(Option.none()),
        ],
        { concurrency: "unbounded" },
      );

      browseJson = loadedBrowse;

      if (Option.isSome(searchRes) && searchRes.value.status === 200) {
        preloadedSearchBody = serializedResponseText(searchRes.value);
      }

      if (Option.isSome(savedRes) && "state" in savedRes.value) {
        preloadedSavedSearchesJson = encodeURIComponent(JSON.stringify(savedRes.value.state));
      }

      if (Option.isSome(locationRes) && locationRes.value !== null) {
        preloadedLocationJson = encodeURIComponent(JSON.stringify(locationRes.value));
      }
    } else if (path === "/search") {
      browseJson = yield* readBrowseAssetText;
    }

    if (overview) headers.set("x-jyi-billing-overview", overview);

    if (trialEligible !== null)
      headers.set("x-jyi-trial-eligible", trialEligible ? "true" : "false");

    if (preloadedSettingsJson) headers.set("x-jyi-settings-state", preloadedSettingsJson);

    if (preloadedSavedSearchesJson) headers.set("x-jyi-saved-searches", preloadedSavedSearchesJson);

    if (preloadedLocationJson) headers.set("x-jyi-location", preloadedLocationJson);

    const hasSession = Boolean(getSessionCookie(new Headers(request.headers)));
    const cookieHint = hasSession ? parseAccountHintFromCookieHeader(request.headers.cookie) : null;
    const resolvedHint = cookieHint ?? preloadedAccountHint;

    const initialSlot: InitialAccountSlot = !hasSession
      ? { state: "guest" }
      : resolvedHint
        ? { state: "account", account: resolvedHint }
        : { state: "pending" };

    headers.set("x-jyi-account-hint", encodeHeaderSlot(initialSlot));
    headers.set("x-jyi-experiments", Experiments.encodeHeader(experimentAssignments));
    headers.set("x-jyi-affiliate", PartsAffiliate.encodeHeader(affiliateConfig));

    const response = yield* dashboard.renderBuffered(
      serializeRequestInit(auth ? AuthPage.documentUrl(url) : url, {
        method: request.method,
        headers,
      }),
      {
        browseJson,
        searchJson: preloadedSearchBody,
        adminJson: preloadedAdminBody,
        personalInviteJson: preloadedPersonalInviteBody,
        bountiesJson: preloadedBountiesBody,
      },
    );

    const document = serializedResponseToHttp(response);

    if (personalInviteToken !== null || isYardOsRoute) {
      return document.pipe(
        HttpServerResponse.setHeader("cache-control", "private, no-store"),
        HttpServerResponse.setHeader("referrer-policy", "no-referrer"),
        HttpServerResponse.setHeader("x-robots-tag", "noindex, nofollow"),
      );
    }

    return auth
      ? HttpServerResponse.setHeader(document, "referrer-policy", "no-referrer")
      : document;
  }

  if (path === "/api/dashboard/search-browse") {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

    if (url.search) return HttpServerResponse.empty({ status: 404 });

    return yield* readBrowseAsset;
  }

  if (path === "/api/dashboard/search" || path === "/api/dashboard/search-filters") {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });

    if (path === "/api/dashboard/search") {
      applyAutomaticOrigin(url.searchParams, readEdgeLocation(request.source));
      url.pathname = "/internal/dashboard-search";
    } else url.pathname = "/internal/dashboard-search-filters";

    const cookie = sessionCookie(request.headers.cookie);

    return serializedResponseToHttp(
      yield* api.readInventoryBuffered(
        serializeRequestInit(url, {
          headers: cookie ? { cookie } : undefined,
        }),
      ),
    );
  }

  let destination = path === "/home" ? "/" : undefined;
  let missing = !routes.has(path) && !path.startsWith("/_astro/") && !path.startsWith("/assets/");
  const slug = legacyInventorySlug(path);

  if (path === "/cars/sitemap.xml") {
    const assets = yield* decodeBinding(env.ASSETS);
    const xml = yield* fetchBinding(assets, new URL(path, url), request.method);

    if (xml.status !== 200) return HttpServerResponse.empty({ status: 503 });

    return HttpServerResponse.setHeader(xml, "content-type", "application/xml");
  }

  if (sitemapKind(path) || slug) {
    const lookup = serializedResponseToHttp(
      yield* api.readInventoryBuffered(serializeRequestInit(url, { method: request.method })),
    );

    if (!slug) return lookup;

    if (lookup.status !== 404) {
      if (lookup.status !== 308) return lookup;
      destination = lookup.headers.location;

      if (!destination) return HttpServerResponse.empty({ status: 503 });
      missing = false;
    }
  }

  const assets = yield* decodeBinding(env.ASSETS);

  const yard = YardDetailRoute.parse(path);

  if (proofPath || yard) {
    const canUseYardCache =
      stage === "production" &&
      yard !== null &&
      !proofPath &&
      (request.method === "GET" || request.method === "HEAD");

    let cachedModel: typeof YardDocument.Type | null = null;

    if (canUseYardCache) {
      const cachedJson = yield* readCachedYardDocument(yard.path);

      if (cachedJson !== null) {
        const parsed = yield* Effect.try({
          try: () => JSON.parse(cachedJson),
          catch: () => new AssetUnavailable(),
        }).pipe(
          Effect.flatMap((wire) => Schema.decodeUnknownEffect(YardDocument)(wire)),
          Effect.option,
        );

        if (Option.isSome(parsed)) cachedModel = parsed.value;
      }
    }

    let model: typeof YardDocument.Type | null = cachedModel;

    if (model === null) {
      const lookupUrl = new URL(url);

      if (yard) lookupUrl.pathname = yard.path;

      const result = yield* readYardWithFallback(
        api.readInventoryBuffered(
          serializeRequestInit(lookupUrl, {
            headers: { accept: "application/vnd.junkyard.yard-head+json" },
          }),
        ),
        canUseYardCache ? readLastGoodYardDocument(yard.path) : Effect.succeed(null),
      );

      if (result.kind === "lastGood") {
        const wire = yield* Effect.try({
          try: () => JSON.parse(result.json),
          catch: () => new AssetUnavailable(),
        });

        model = yield* Schema.decodeUnknownEffect(YardDocument)(wire);
      } else {
        const { lookup } = result;

        if (yard && !proofPath && lookup.status === 308)
          return yield* serveYardRedirect(
            serializedResponseToWeb(lookup),
            assets,
            url,
            request.method,
          );

        if (lookup.status === 200) {
          const lookupText = serializedResponseText(lookup);

          const wire = yield* Effect.try({
            try: () => JSON.parse(lookupText),
            catch: () => new AssetUnavailable(),
          });

          model = yield* Schema.decodeUnknownEffect(YardDocument)(wire);

          if (canUseYardCache) yield* writeCachedYardDocument(yard.path, lookupText);
        } else if (proofPath || lookup.status !== 404) {
          return serializedResponseToHttp(lookup);
        }
      }
    }

    if (model !== null) {
      const shell = yield* Effect.tryPromise({
        try: async () => {
          const response = await assets.fetch(
            new Request(new URL("/build-data/yard-shell/index.html", url)),
          );

          if (!response.ok) throw new Error("Missing Astro yard shell.");

          return response.text();
        },
        catch: () => new AssetUnavailable(),
      });

      const page = yardDocument(shell, model);

      if (page === null) return HttpServerResponse.empty({ status: 503 });

      return proofPath
        ? yield* serveKilleenDocument(request.method, proofPath, shell, page, model)
        : HttpServerResponse.html(request.method === "HEAD" ? "" : page);
    }
  }

  const model = /^\/cars\/([^/]+)\/([^/]+)$/u.exec(path);

  if (model?.[1] && model[2]) {
    const page = yield* serveModelPage(assets, url, model[1], model[2], request.method);

    if (page) return page;
  }

  const make = /^\/cars\/([^/]+)$/u.exec(path)?.[1];

  if (make) {
    const page = yield* serveMakePage(assets, url, make, request.method);

    if (page) return page;
  }

  const cityDirectory = /^\/junkyards\/([^/]+)\/city\/([^/]+)$/u.exec(path);
  const cityStateSlug = cityDirectory?.[1] && Slug.decodeUnreserved(cityDirectory[1]);
  const citySlug = cityDirectory?.[2] && Slug.decodeUnreserved(cityDirectory[2]);

  if (
    cityStateSlug &&
    citySlug &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(cityStateSlug) &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(citySlug)
  ) {
    url.pathname = `/junkyards/${cityStateSlug}/city/${citySlug}/index.html`;
    const page = yield* fetchBinding(assets, url, request.method);

    if (page.status !== 404) return page;
  }

  if (path === "/junkyards" || /^\/junkyards\/[^/]+$/u.test(path)) {
    const directoryPage = yield* serveDirectoryPage({
      stage,
      path,
      method: request.method,
      url,
      assets,
      archive,
    });

    if (directoryPage) return directoryPage;
  }

  const directory = /^(\/chains\/)([^/]+)$/u.exec(path);
  const directorySlug = directory?.[2] && Slug.decodeUnreserved(directory[2]);

  if (directory?.[1] && directorySlug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(directorySlug)) {
    url.pathname = directory[1] + directorySlug + "/index.html";
    const page = yield* fetchBinding(assets, url, request.method);

    if (page.status !== 404) return page;
  }

  if (destination) url.pathname = "/home/index.html";
  else if (path === "/") url.pathname = "/index.html";
  else if (missing) url.pathname = "/404.html";
  else if (documents.has(path)) url.pathname = `${path}/index.html`;
  else if (path === "/opengraph-image") url.pathname = "/social-card.png";

  const response = yield* fetchBinding(assets, url, request.method);

  if ((destination || missing) && response.status !== 200)
    return HttpServerResponse.empty({ status: 503 });

  if (destination)
    return response.pipe(
      HttpServerResponse.setStatus(308),
      HttpServerResponse.setHeader("location", destination),
    );

  if (missing) return HttpServerResponse.setStatus(response, 404);

  return yield* recoverDashboardAsset(path, request.method, response, archive);
});

export default Marketing.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };
    const site = yield* dashboardSite;
    const posthog = yield* buyerTelemetry;

    const rawAffiliateCampaign = yield* Config.option(
      Config.NonEmptyString("JUNKYARD_EBAY_CAMPAIGN_ID"),
    );

    const rawOpenAiChallenge = yield* Config.option(
      Config.NonEmptyString("JUNKYARD_OPENAI_APPS_CHALLENGE"),
    );

    const ebayCampaignId = Option.isSome(rawAffiliateCampaign)
      ? PartsAffiliate.parseCampaignId(rawAffiliateCampaign.value)
      : null;

    const env = {
      ...(yield* ingressBindings),
      ...(yield* telemetryBindings),
      ...(ebayCampaignId ? { JUNKYARD_EBAY_CAMPAIGN_ID: ebayCampaignId } : undefined),
      ...(Option.isSome(rawOpenAiChallenge)
        ? { JUNKYARD_OPENAI_APPS_CHALLENGE: rawOpenAiChallenge.value }
        : undefined),
      [oracleKeyName]: yield* oracleKey.pipe(Effect.orDie),
    };

    return {
      main: import.meta.url,
      build: marketingBuild,
      ...(yield* workerArtifact("MARKETING", "marketing.js")),
      compatibility: marketingCompatibility,
      workersDev: true,
      env: posthog ? { ...env, JUNKYARD_BUYER_POSTHOG: JSON.stringify(posthog) } : env,
      assets: {
        directory: site.outdir,
        hash: site.hash,
        htmlHandling: "none",
        notFoundHandling: "none",
        runWorkerFirst: true,
      },
    };
  }),
  Effect.gen(function* () {
    const archive = yield* Cloudflare.R2.ReadBucket(dashboardAssets).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const photos = yield* Cloudflare.R2.ReadBucket(donorPhotos).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    // The uploaded module already has its handlers. Bind each independently released
    // service by its recorded name without replanning that service's Worker.
    if (!globalThis.__ALCHEMY_RUNTIME__ && process.env.JUNKYARD_MARKETING_ARTIFACT_DIR) {
      const self = yield* Cloudflare.Worker;

      for (const name of [Account.LogicalId, Api.LogicalId, Dashboard.LogicalId]) {
        const target = yield* Cloudflare.Worker.ref(name);

        yield* self.bind`${name}`({
          bindings: [{ name, type: "service", service: target.workerName }],
        });
      }

      return {};
    }

    const api = yield* Cloudflare.Workers.bindWorker(Api);
    const account = yield* Cloudflare.Workers.bindWorker(Account);
    const dashboard = yield* Cloudflare.Workers.bindWorker(Dashboard);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.originalUrl);
        const requestPath = url.pathname;
        const workerEnv = yield* Cloudflare.WorkerEnvironment;
        const setting = workerEnv.JUNKYARD_READ_INGRESS;

        const stage = readStage(
          Schema.is(Schema.String)(setting) ? setting : undefined,
          url.origin,
        );

        const crawler = isCrawlerUserAgent(request.headers["user-agent"]);

        const edgeGeo = Experiments.extractEdgeGeo(
          Experiments.decodeEdgeGeoEnvelope(request.source),
        );

        const resolvedExperiments = Experiments.resolveRequest({
          cookie: request.headers.cookie,
          dnt: request.headers.dnt,
          secGpc: request.headers["sec-gpc"],
          crawler,
          secure: url.protocol === "https:",
          allowOverride: stage !== "production",
          searchParams: url.searchParams,
          geo: edgeGeo,
        });

        const affiliateConfig = PartsAffiliate.resolveConfig({
          envCampaignId: Schema.is(Schema.String)(workerEnv.JUNKYARD_EBAY_CAMPAIGN_ID)
            ? workerEnv.JUNKYARD_EBAY_CAMPAIGN_ID
            : undefined,
          allowPreviewOverride: stage !== "production",
          searchParams: url.searchParams,
        });

        const response = yield* serve(
          dashboard,
          account,
          api,
          archive,
          photos,
          request,
          url,
          stage,
          resolvedExperiments.assignments,
          affiliateConfig,
        ).pipe(
          Effect.tapCause(reportFailure("marketing.fetch")),
          Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
        );

        const aiBot =
          request.method === "GET" || request.method === "HEAD"
            ? detectAiCrawler(request.headers["user-agent"])
            : null;

        if (aiBot) {
          yield* recordAiCrawlerHit({
            bot: aiBot,
            pathname: requestPath,
            status: response.status,
          }).pipe(Effect.ignore);
        }

        if (
          ((stage === "production" && isPhotoRead(url.pathname)) ||
            url.pathname.startsWith("/api/public/yards/")) &&
          response.headers["cache-control"]
        )
          return response;

        let result = HttpServerResponse.setHeader(
          response,
          "cache-control",
          buyerCacheControl(stage, url.pathname, response.status),
        );

        if (stage === "verification" || killeenDocumentPath(url.pathname)) {
          result = HttpServerResponse.setHeader(result, "x-robots-tag", "noindex, nofollow");
        }

        const hasSession = Boolean(getSessionCookie(new Headers(request.headers)));

        const isHtmlResponse =
          request.method === "GET" &&
          result.status === 200 &&
          (result.headers["content-type"] ?? "").startsWith("text/html");

        if (
          isHtmlResponse &&
          !hasSession &&
          stage !== "private" &&
          // Serving a page can rewrite `url`, so check the path that was requested.
          isRestorableGuestPage(requestPath, documents)
        )
          result = HttpServerResponse.setHeader(result, "cache-control", "private, no-cache");

        const extraCookies: string[] = [];

        if (!hasSession && hasAccountHintCookieInHeader(request.headers.cookie)) {
          extraCookies.push(clearAccountHintSetCookie(url.protocol === "https:"));
        }

        if (isHtmlResponse && resolvedExperiments.setCookie) {
          extraCookies.push(resolvedExperiments.setCookie);
        }

        const isDashboardPath =
          url.pathname === "/search" ||
          url.pathname === "/yard-os" ||
          url.pathname === "/yard-os/demo" ||
          url.pathname.startsWith("/yard-os/invite/") ||
          url.pathname === "/bounties" ||
          url.pathname === "/subscribe" ||
          url.pathname.startsWith("/settings") ||
          url.pathname.startsWith("/saved-searches/") ||
          AuthPage.fromPath(url.pathname) !== null;

        const isStaticHtml = isHtmlResponse && !isDashboardPath;
        let finalWeb: Response | null = null;

        if (isStaticHtml && "HTMLRewriter" in globalThis) {
          const cookieHint = hasSession
            ? parseAccountHintFromCookieHeader(request.headers.cookie)
            : null;

          const edgeSlot: InitialAccountSlot | null = hasSession
            ? cookieHint
              ? { state: "account", account: cookieHint }
              : { state: "pending" }
            : null;

          const slotHtml = edgeSlot ? renderEdgeAccountSlotHtml(edgeSlot) : null;
          const isPricingHtml = hasSession && (requestPath === "/pricing" || requestPath === "/");
          const cookie = isPricingHtml ? sessionCookie(request.headers.cookie) : null;

          const edgeBilling = cookie
            ? yield* account.billingOverview(cookie).pipe(Effect.orElseSucceed(() => null))
            : null;

          const edgePricingViewer: PricingViewer | null = isPricingHtml
            ? edgeBilling !== null
              ? { kind: "account", billing: edgeBilling }
              : { kind: "guest" }
            : null;

          const rewriteContextualAlert =
            resolvedExperiments.assignments.inline_alert_cta_v1 === "contextual_trial";

          const rewriteYardPullerCta =
            resolvedExperiments.assignments.yard_puller_cta_v1 === "contact_row";

          const rewritePricingGeoProof =
            requestPath === "/pricing" &&
            resolvedExperiments.assignments.trial_proof_geo_v1 === "geo_proof_trial";

          const rewritePricingFilterContext =
            requestPath === "/pricing" && url.searchParams.get("from") === "filters";

          let pricingGeoProofHtml: string | null = null;

          if (rewritePricingGeoProof) {
            const proofCatalog = yield* Effect.gen(function* () {
              const siteAssets = yield* decodeBinding(workerEnv.ASSETS);

              const proofAsset = yield* fetchSiteAsset(
                siteAssets,
                url,
                "/build-data/geo-proof.json",
                "GET",
              );

              if (proofAsset.status !== 200) {
                yield* Effect.tryPromise({
                  try: () => proofAsset.body?.cancel() ?? Promise.resolve(),
                  catch: () => new AssetUnavailable(),
                }).pipe(Effect.ignore);

                return null;
              }

              const text = yield* Effect.tryPromise({
                try: () => proofAsset.text(),
                catch: () => new AssetUnavailable(),
              });

              return Option.getOrNull(Experiments.decodeGeoProofJson(text));
            }).pipe(Effect.orElseSucceed(() => null));

            pricingGeoProofHtml = Experiments.renderPricingGeoProofHtml(proofCatalog, edgeGeo);
          }

          const ebayCampaignId = affiliateConfig.ebayCampaignId;

          const injectExperimentsScript =
            !crawler || rewriteContextualAlert || rewritePricingGeoProof || rewriteYardPullerCta;

          if (
            slotHtml ||
            edgePricingViewer ||
            injectExperimentsScript ||
            rewriteContextualAlert ||
            rewriteYardPullerCta ||
            pricingGeoProofHtml ||
            rewritePricingFilterContext ||
            ebayCampaignId
          ) {
            const rewriter = new HTMLRewriter();

            if (slotHtml) {
              rewriter.on("a[data-sign-in]", {
                element(element) {
                  element.replace(slotHtml, { html: true });
                },
              });
            }

            if (pricingGeoProofHtml) {
              const renderedProof = pricingGeoProofHtml;

              rewriter.on('div[data-exp-slot="trial_proof_geo_v1"]', {
                element(element) {
                  element.replace(renderedProof, { html: true });
                },
              });
            }

            if (rewritePricingFilterContext) {
              rewriter.on("div[data-pricing-context]", {
                element(element) {
                  element.replace(
                    '<p class="text-ink mt-4 text-sm font-medium text-pretty">Power filters (Make, State, Salvage yard, Color, Sources) unlock with Full (7-day free trial for first-time subscribers).</p>',
                    { html: true },
                  );
                },
              });
            }

            if (ebayCampaignId) {
              rewriter.on('div[data-affiliate-slot="ebay_motors"]', {
                element(element) {
                  const surface = element.getAttribute("data-affiliate-surface");

                  if (
                    surface !== "model_page" &&
                    surface !== "yard_page" &&
                    surface !== "search_zero" &&
                    surface !== "search_thin"
                  )
                    return;

                  const html = PartsAffiliate.renderModelAffiliateHtml({
                    campaignId: ebayCampaignId,
                    surface,
                    subject: Experiments.decodeHtmlAttribute(
                      element.getAttribute("data-affiliate-subject") ?? "",
                    ),
                  });

                  if (html) element.replace(html, { html: true });
                },
              });
            }

            if (rewriteContextualAlert) {
              rewriter.on('aside[data-exp-cta="inline_alert_cta_v1"]', {
                element(element) {
                  const surface = element.getAttribute("data-exp-surface");

                  if (surface !== "model_page" && surface !== "yard_page") return;

                  const subject = Experiments.decodeHtmlAttribute(
                    element.getAttribute("data-exp-subject") ?? "",
                  );

                  const affiliateFooterHtml =
                    surface === "model_page" && ebayCampaignId
                      ? PartsAffiliate.renderModelAffiliateHtml({
                          campaignId: ebayCampaignId,
                          surface: "model_page",
                          subject,
                        })
                      : null;

                  const rawPlace = element.getAttribute("data-exp-place");
                  const rawCity = element.getAttribute("data-exp-city");

                  const html = Experiments.renderContextualAlertAsideHtml({
                    surface,
                    subject,
                    place:
                      rawPlace !== null ? Experiments.decodeHtmlAttribute(rawPlace) : undefined,
                    city: rawCity !== null ? Experiments.decodeHtmlAttribute(rawCity) : undefined,
                    searchHref: Experiments.decodeHtmlAttribute(
                      element.getAttribute("data-exp-search-href") ?? "/search",
                    ),
                    hasSession,
                    affiliateFooterHtml,
                  });

                  element.setAttribute("data-exp-variant", "contextual_trial");
                  element.setInnerContent(html, { html: true });
                },
              });

              rewriter.on('span[data-exp-yard-header="inline_alert_cta_v1"]', {
                element(element) {
                  const html = Experiments.renderYardHeaderAlertHtml({
                    subject: Experiments.decodeHtmlAttribute(
                      element.getAttribute("data-exp-subject") ?? "",
                    ),
                    hasSession,
                  });

                  element.replace(html, { html: true });
                },
              });
            }

            if (rewriteYardPullerCta) {
              rewriter.on('span[data-exp-yard-puller="yard_puller_cta_v1"]', {
                element(element) {
                  const html = Experiments.renderYardPullerContactRowHtml({
                    yardName: Experiments.decodeHtmlAttribute(
                      element.getAttribute("data-exp-yard-name") ?? "",
                    ),
                    city: Experiments.decodeHtmlAttribute(
                      element.getAttribute("data-exp-yard-city") ?? "",
                    ),
                    state: Experiments.decodeHtmlAttribute(
                      element.getAttribute("data-exp-yard-state") ?? "",
                    ),
                    hasChain: element.getAttribute("data-exp-has-chain") === "true",
                  });

                  element.replace(html, { html: true });
                },
              });
            }

            if (edgePricingViewer) {
              rewriter.on("a[data-pricing-tier]", {
                element(element) {
                  const tier = element.getAttribute("data-pricing-tier");

                  if (tier !== "free" && tier !== "lite" && tier !== "full") return;
                  const action = planAction(edgePricingViewer, tier, "annual");

                  if (action.kind === "link") {
                    element.setAttribute("href", action.href);
                    element.setInnerContent(action.label);
                  } else {
                    const cls = element.getAttribute("class") ?? "";
                    const escapedCls = cls.replaceAll('"', "&quot;");

                    const escapedLabel = action.label
                      .replaceAll("&", "&amp;")
                      .replaceAll("<", "&lt;")
                      .replaceAll(">", "&gt;");

                    element.replace(
                      `<button type="button" disabled class="${escapedCls}" data-pricing-tier="${tier}">${escapedLabel}</button>`,
                      { html: true },
                    );
                  }
                },
              });
            }

            if (edgePricingViewer || injectExperimentsScript) {
              rewriter.on("head", {
                element(element) {
                  if (injectExperimentsScript) {
                    const safeExp = JSON.stringify(resolvedExperiments.assignments).replaceAll(
                      "<",
                      "\\u003c",
                    );

                    element.append(
                      `<script id="jyi-experiments" type="application/json">${safeExp}</script>`,
                      { html: true },
                    );
                  }

                  if (edgePricingViewer) {
                    const safeJson = JSON.stringify(edgePricingViewer).replaceAll("<", "\\u003c");
                    element.append(
                      `<script id="jyi-pricing-viewer" type="application/json">${safeJson}</script>`,
                      { html: true },
                    );
                  }
                },
              });
            }

            finalWeb = rewriter.transform(HttpServerResponse.toWeb(result));
          }
        }

        if (extraCookies.length > 0) {
          const web = finalWeb ?? HttpServerResponse.toWeb(result);
          const nextHeaders = new Headers(web.headers);

          for (const cookieHeader of extraCookies) nextHeaders.append("set-cookie", cookieHeader);

          return HttpServerResponse.fromWeb(
            new Response(web.body, {
              status: web.status,
              statusText: web.statusText,
              headers: nextHeaders,
            }),
          );
        }

        return finalWeb ? HttpServerResponse.fromWeb(finalWeb) : result;
      }),
    };
  }),
);
