import { CloudflareClient, createTransport, Scope } from "@sentry/cloudflare";
import { Cause, Config, Effect, Option, Schema } from "effect";

import { emitOpsWebhook } from "./ops-webhook.ts";
import { SentrySettings } from "./sentry-settings.ts";

export type Operation =
  | "marketing.fetch"
  | "api.read"
  | "api.search"
  | "snapshots.sync"
  | "snapshots.directoryCheck"
  | "site.refresh"
  | "bounties.storedMatches"
  | "dashboard.render"
  | "ogImage.renderCard"
  | "account.viewer"
  | "account.mapPreference"
  | "account.searchLocationPreference"
  | "account.handleAuth"
  | "account.stripeWebhook"
  | "account.checkoutReturn"
  | "account.createCheckout"
  | "account.createPortal"
  | "account.readPersonalInvite"
  | "account.readBountyBoard"
  | "account.readPublicBountyOg"
  | "account.writeBountyBoard"
  | "account.canUploadBountyProof"
  | "account.readBountyHandoff"
  | "account.startPullerConnectOnboarding"
  | "account.syncPullerConnectStatus"
  | "account.startBountyEscrowCheckout"
  | "account.releaseBountyPayout"
  | "account.bountyStripeWebhook";

const knownFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literals([
      "RpcCallError",
      "SqlError",
      "AssetUnavailable",
      "SchemaError",
      "ConfigError",
      "DashboardRenderFailed",
      "YardsStuck",
      "SnapshotUnavailable",
      "BountyStripeError",
      "TimeoutError",
      "TransferUnconfirmed",
      "BountyProblem",
      "BountyDetailsFailed",
      "SitePagesHeld",
      "DirectoryCountsDiffer",
      "SearchCountsDiffer",
    ]),
  }),
);

// Why a SQL operation failed: Effect's reason name and the driver's error code (a
// SQLSTATE such as 57014, or a name such as CONNECT_TIMEOUT). Both are fixed
// identifiers; a value of any other shape is left out.
const sqlFailureReason = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("SqlError"),
    reason: Schema.Struct({
      _tag: Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,40}$/u)),
    }),
  }),
);

const sqlFailureCode = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("SqlError"),
    reason: Schema.Struct({
      cause: Schema.Struct({
        code: Schema.String.check(Schema.isPattern(/^[A-Z0-9_]{5,40}$/u)),
      }),
    }),
  }),
);

// Fixed Stripe failure identifiers only; error messages stay out of Sentry envelopes.
const stripeFailureStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("BountyStripeError"),
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  }),
);

const stripeFailureType = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("BountyStripeError"),
    type: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,64}$/u)),
  }),
);

const stripeFailureCode = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("BountyStripeError"),
    code: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,64}$/u)),
  }),
);

/** Yards whose snapshot could not be stored. Their paths are public. */
export class YardsStuck extends Schema.TaggedError<YardsStuck>()("YardsStuck", {
  paths: Schema.Array(Schema.String),
}) {}

/** The site-wide pages kept their last version because of these yards. Their paths are public. */
export class SitePagesHeld extends Schema.TaggedError<SitePagesHeld>()("SitePagesHeld", {
  message: Schema.String,
  paths: Schema.Array(Schema.String),
}) {}

/** Yards whose directory count is not their number of live cars. Their paths are public. */
export class DirectoryCountsDiffer extends Schema.TaggedError<DirectoryCountsDiffer>()(
  "DirectoryCountsDiffer",
  { paths: Schema.Array(Schema.String) },
) {}

/** Yards whose cars in search are not their cars in the inventory. Their paths are public. */
export class SearchCountsDiffer extends Schema.TaggedError<SearchCountsDiffer>()(
  "SearchCountsDiffer",
  { paths: Schema.Array(Schema.String) },
) {}

const isAboutYards = Schema.is(
  Schema.Union([YardsStuck, SitePagesHeld, DirectoryCountsDiffer, SearchCountsDiffer]),
);

/** `directory`, `names`, `filters` and `matches` are the site-wide data stored beside the yards. `search` is a yard without a page. */
const publicYardPath =
  /^(?:directory|names|filters|matches|search|\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+)$/u;

class ExportFailed extends Schema.TaggedError<ExportFailed>()("SentryExportFailed", {}) {}

// Only a boundary name, the failure class, fixed SQL/Stripe failure identifiers and public yard paths cross the transport. DB diagnostics,
// OAuth parameters, cookies, query text and URLs can all occur in a thrown value.
export const reportFailure = (operation: Operation) => (cause: Cause.Cause<unknown>) =>
  Effect.gen(function* () {
    if (Cause.hasInterruptsOnly(cause)) return;
    const settings = yield* Config.String("JUNKYARD_WORKER_SENTRY").pipe(Config.option);

    if (Option.isNone(settings)) return;

    const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SentrySettings))(
      settings.value,
    );

    const error = Cause.squash(cause);
    const failure = knownFailure(error);
    const sqlReason = sqlFailureReason(error);
    const sqlCode = sqlFailureCode(error);
    const stripeStatus = stripeFailureStatus(error);
    const stripeType = stripeFailureType(error);
    const stripeCode = stripeFailureCode(error);

    const yards = isAboutYards(error)
      ? error.paths.filter((path) => publicYardPath.test(path))
      : [];

    const kind = Option.isSome(failure)
      ? failure.value._tag
      : Cause.hasDies(cause)
        ? "WorkerDefect"
        : "WorkerFailure";

    let transportFailed = false;

    const client = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const client = new CloudflareClient({
          ...config,
          integrations: [],
          sendDefaultPii: false,
          tracesSampleRate: 0,
          stackParser: () => [],
          transport: (options) =>
            createTransport(options, async (request) => {
              try {
                const response = await fetch(options.url, {
                  method: "POST",
                  redirect: "manual",
                  signal: AbortSignal.timeout(1500),
                  body: Schema.is(Schema.String)(request.body)
                    ? request.body
                    : new Uint8Array(request.body),
                });

                await response.arrayBuffer();

                if (response.status < 200 || response.status >= 300) {
                  transportFailed = true;
                }

                return {
                  statusCode: response.status,
                  headers: {
                    "x-sentry-rate-limits": response.headers.get("x-sentry-rate-limits"),
                    "retry-after": response.headers.get("retry-after"),
                  },
                };
              } catch (cause) {
                transportFailed = true;
                throw cause;
              }
            }),
        });

        client.init();

        return client;
      }),
      (client) => Effect.sync(() => client.dispose()),
    );

    const scope = new Scope();
    scope.setClient(client);
    client.captureEvent(
      {
        level: "error",
        fingerprint: [operation, kind],
        tags: {
          operation,
          ...(Option.isSome(sqlReason) ? { sql_reason: sqlReason.value.reason._tag } : undefined),
          ...(Option.isSome(sqlCode) ? { sql_code: sqlCode.value.reason.cause.code } : undefined),
          ...(Option.isSome(stripeStatus)
            ? { stripe_status: String(stripeStatus.value.status) }
            : undefined),
          ...(Option.isSome(stripeType) ? { stripe_type: stripeType.value.type } : undefined),
          ...(Option.isSome(stripeCode) ? { stripe_code: stripeCode.value.code } : undefined),
        },
        ...(yards.length > 0 ? { extra: { yards } } : undefined),
        exception: { values: [{ type: kind, value: operation + " failed" }] },
      },
      undefined,
      scope,
    );

    const flushed = yield* Effect.tryPromise({
      try: () => client.flush(2000),
      catch: () => new ExportFailed(),
    });

    if (config.environment === "production") {
      yield* emitOpsWebhook({
        event: "worker.error",
        key: `${operation}:${kind}`,
        data: { operation, kind, release: config.release },
      });
    }

    if (!flushed || transportFailed) return yield* new ExportFailed();
  }).pipe(
    Effect.scoped,
    Effect.catchCause(() => Effect.logWarning("Worker error export failed", { operation })),
  );

class DashboardRenderFailed extends Schema.TaggedError<DashboardRenderFailed>()(
  "DashboardRenderFailed",
  {},
) {}

export const reportDashboardResponse = (response: Pick<Response, "status">) =>
  response.status >= 500
    ? reportFailure("dashboard.render")(Cause.fail(new DashboardRenderFailed()))
    : Effect.void;
