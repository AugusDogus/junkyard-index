import { mutateAdminDashboard, readAdminDashboard } from "./account/admin-service.ts";
import { readBountyHandoff } from "./bounties/handoff.ts";
import {
  authorizeBountyProofUpload,
  readBountyBoard,
  readPublicBountyOg,
  receiveBountyStripeWebhook,
  releaseBountyPayout,
  startBountyEscrowCheckout,
  startPullerConnectOnboarding,
  syncPullerConnectStatus,
  writeBountyBoard,
} from "./bounties/service.ts";
import { scheduleBountyRefunds } from "./bounties/refund-schedule.ts";
import {
  bountyConnectWebhookSecret,
  bountyConnectWebhookSecretKey,
  bountyStripeConnectKey,
  bountyStripeConnectSecret,
} from "./bounties/stripe-connect.ts";
import { readPersonalInviteProfile } from "./account/personal-invite.ts";
import { readMapPreference, readSearchLocationPreference } from "./account/map-preference.ts";
import {
  readNearbyBounties,
  readSavedSearches,
  writeSavedSearch,
} from "./account/saved-searches/service.ts";
import { mutateAccountSettings, readAccountSettings } from "./account/settings-service.ts";
import { sandboxBilling, sandboxBillingKey } from "./subscriptions/billing-overview.ts";
import {
  billingOverview,
  checkout,
  checkoutReturn,
  fullTrialEligible,
  portal,
  receiveStripeWebhook,
} from "./subscriptions/billing-service.ts";
import { stripeSecret, stripeKey } from "./subscriptions/stripe.ts";
import { handleLiveAuthRequest, liveAuthConfig } from "./account/auth-handler.ts";
import { unsubscribe } from "./subscriptions/unsubscribe.ts";
import { createHmac } from "node:crypto";
import { receiveContact, receiveYard } from "./forms/inbox.ts";
import {
  receivePartPullRequest,
  receiveProWaitlist,
  receivePullerApplication,
} from "./forms/demand-inbox.ts";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import { RpcCallError } from "alchemy/Rpc";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { accountSession, sessionIdentity } from "./account/session.ts";
import { dashboardAssets } from "./infrastructure/dashboard-assets-bucket.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { edgeReader } from "./yard-snapshots/edge-reader.ts";
import { snapshotReader } from "./yard-snapshots/stored-object.ts";
import { Account } from "./infrastructure/account-worker.ts";
import { deserializeRequest, serializeResponse } from "./infrastructure/rpc-http.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { accountBuild, marketingCompatibility } from "./infrastructure/worker-build.ts";

const keyName = "PARALLEL_AUTH_SECRET";

const unsubscribeKey = "PARALLEL_UNSUBSCRIBE_SECRET";

const emailSigner = Config.Redacted(unsubscribeKey).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(Schema.Redacted(Schema.String.check(Schema.isMinLength(32)))),
  ),
);

const signer = Config.Redacted(keyName).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(Schema.Redacted(Schema.String.check(Schema.isMinLength(32)))),
  ),
);

export default Account.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const stripe = yield* stripeSecret.pipe(Effect.orDie);
    const bountyConnect = yield* bountyStripeConnectSecret.pipe(Effect.orDie);
    const bountyConnectWebhook = yield* bountyConnectWebhookSecret.pipe(Effect.orDie);
    const billingConfig = yield* sandboxBilling.pipe(Effect.orDie);

    const prodWrites = yield* Config.option(
      Config.NonEmptyString("JUNKYARD_PRODUCTION_WRITES"),
    ).pipe(Effect.orDie);

    const previewWrites = yield* Config.option(
      Config.NonEmptyString("JUNKYARD_PREVIEW_WRITES"),
    ).pipe(Effect.orDie);

    const discordClientId = yield* Config.option(Config.NonEmptyString("DISCORD_CLIENT_ID")).pipe(
      Effect.orDie,
    );

    const discordClientSecret = yield* Config.option(Config.Redacted("DISCORD_CLIENT_SECRET")).pipe(
      Effect.orDie,
    );

    const nightmailApiKey = yield* Config.option(Config.Redacted("NIGHTMAIL_API_KEY")).pipe(
      Effect.orDie,
    );

    const nightmailFromEmail = yield* Config.option(
      Config.NonEmptyString("NIGHTMAIL_FROM_EMAIL"),
    ).pipe(Effect.orDie);

    const nightmailBaseUrl = yield* Config.option(Config.NonEmptyString("NIGHTMAIL_BASE_URL")).pipe(
      Effect.orDie,
    );

    const contactEmail = yield* Config.option(Config.NonEmptyString("CONTACT_EMAIL")).pipe(
      Effect.orDie,
    );

    const discordBotToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN")).pipe(
      Effect.orDie,
    );

    const adminUserIds = yield* Config.option(Config.NonEmptyString("ADMIN_USER_IDS")).pipe(
      Effect.orDie,
    );

    const env = {
      ...(yield* telemetryBindings),
      [unsubscribeKey]: yield* emailSigner.pipe(Effect.orDie),
      [keyName]: yield* signer.pipe(Effect.orDie),
      ...(Option.isSome(stripe) ? { [stripeKey]: stripe.value } : undefined),
      ...(Option.isSome(bountyConnect)
        ? { [bountyStripeConnectKey]: bountyConnect.value }
        : undefined),
      ...(Option.isSome(bountyConnectWebhook)
        ? { [bountyConnectWebhookSecretKey]: bountyConnectWebhook.value }
        : undefined),
      ...(Option.isSome(billingConfig) ? { [sandboxBillingKey]: billingConfig.value } : undefined),
      ...(Option.isSome(prodWrites) ? { JUNKYARD_PRODUCTION_WRITES: prodWrites.value } : undefined),
      ...(Option.isSome(previewWrites)
        ? { JUNKYARD_PREVIEW_WRITES: previewWrites.value }
        : undefined),
      ...(Option.isSome(discordClientId)
        ? { DISCORD_CLIENT_ID: discordClientId.value }
        : undefined),
      ...(Option.isSome(discordClientSecret)
        ? { DISCORD_CLIENT_SECRET: discordClientSecret.value }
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
      ...(Option.isSome(contactEmail) ? { CONTACT_EMAIL: contactEmail.value } : undefined),
      ...(Option.isSome(discordBotToken)
        ? { DISCORD_BOT_TOKEN: discordBotToken.value }
        : undefined),
      ...(Option.isSome(adminUserIds) ? { ADMIN_USER_IDS: adminUserIds.value } : undefined),
    };

    return {
      main: import.meta.url,
      workersDev: false,
      build: accountBuild,
      ...(yield* workerArtifact("ACCOUNT", "account.js")),
      compatibility: marketingCompatibility,
      env,
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const snapshots = yield* Cloudflare.R2.ReadBucket(dashboardAssets).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
      Effect.map((bucket) => edgeReader(snapshotReader(bucket))),
    );

    yield* scheduleBountyRefunds(database);

    const unavailable = (method: string) =>
      new RpcCallError({ method, cause: "Private form service unavailable." });

    return Account.of({
      readSavedSearches: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => readSavedSearches(cookie, secret)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("readSavedSearches")),
        ),
      readNearbyBounties: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => readNearbyBounties(cookie, secret, snapshots)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("readNearbyBounties")),
        ),
      writeSavedSearch: (cookie, command) =>
        signer.pipe(
          Effect.flatMap((secret) => writeSavedSearch(cookie, secret, command)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("writeSavedSearch")),
        ),
      billingOverview: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret)),
          Effect.flatMap((userId) =>
            userId === null ? Effect.succeed(null) : billingOverview(userId),
          ),
          Effect.provide(database),
          Effect.mapError(() => unavailable("billingOverview")),
        ),
      fullTrialEligible: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret)),
          Effect.flatMap((userId) =>
            userId === null ? Effect.succeed(null) : fullTrialEligible(userId),
          ),
          Effect.provide(database),
          Effect.orElseSucceed(() => null),
        ),
      unsubscribe: (input) =>
        emailSigner.pipe(
          Effect.flatMap((secret) => unsubscribe(input, secret)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("unsubscribe")),
        ),
      mapPreference: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret)),
          Effect.flatMap((userId) =>
            userId === null ? Effect.succeed(null) : readMapPreference(userId),
          ),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.mapPreference")),
          Effect.mapError(() => unavailable("mapPreference")),
        ),
      searchLocationPreference: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret)),
          Effect.flatMap((userId) =>
            userId === null ? Effect.succeed(null) : readSearchLocationPreference(userId),
          ),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.searchLocationPreference")),
          Effect.mapError(() => unavailable("searchLocationPreference")),
        ),
      formEmail: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => sessionIdentity(cookie, secret)),
          Effect.map((identity) => identity?.email ?? null),
          Effect.provide(database),
          Effect.mapError(() => unavailable("formEmail")),
        ),
      receiveContact: (input) =>
        receiveContact(input).pipe(
          Effect.provide(database),
          Effect.mapError(() => unavailable("receiveContact")),
        ),
      receiveYard: (input, cookie, ip) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const userId = cookie ? yield* accountSession(cookie, secret) : null;

          const rateKey = createHmac("sha256", Redacted.value(secret))
            .update("yard-request:")
            .update(ip)
            .digest("hex");

          return yield* receiveYard(input, userId, rateKey);
        }).pipe(
          Effect.provide(database),
          Effect.mapError(() => unavailable("receiveYard")),
        ),
      receiveProWaitlist: (input, cookie, ip) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const userId = cookie ? yield* accountSession(cookie, secret) : null;

          const rateKey = createHmac("sha256", Redacted.value(secret))
            .update("pro-waitlist:")
            .update(ip)
            .digest("hex");

          return yield* receiveProWaitlist(input, userId, rateKey);
        }).pipe(
          Effect.provide(database),
          Effect.mapError(() => unavailable("receiveProWaitlist")),
        ),
      receivePartPullRequest: (input, cookie, ip) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const userId = cookie ? yield* accountSession(cookie, secret) : null;

          const rateKey = createHmac("sha256", Redacted.value(secret))
            .update("part-pull-request:")
            .update(ip)
            .digest("hex");

          return yield* receivePartPullRequest(input, userId, rateKey);
        }).pipe(
          Effect.provide(database),
          Effect.mapError(() => unavailable("receivePartPullRequest")),
        ),
      receivePullerApplication: (input, cookie, ip) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const userId = cookie ? yield* accountSession(cookie, secret) : null;

          const rateKey = createHmac("sha256", Redacted.value(secret))
            .update("puller-signup:")
            .update(ip)
            .digest("hex");

          return yield* receivePullerApplication(input, userId, rateKey);
        }).pipe(
          Effect.provide(database),
          Effect.mapError(() => unavailable("receivePullerApplication")),
        ),
      viewer: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret).pipe(Effect.provide(database))),
          Effect.map((userId) => (userId === null ? "guest" : "account")),
          Effect.tapCause(reportFailure("account.viewer")),
          Effect.mapError(
            () =>
              new RpcCallError({
                method: "viewer",
                cause: "Account session verification unavailable.",
              }),
          ),
        ),
      handleAuth: (request) =>
        liveAuthConfig.pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.succeed(
                  Response.json(
                    { ok: false },
                    { status: new URL(request.url).pathname === "/api/auth/ok" ? 200 : 404 },
                  ),
                ),
              onSome: (config) =>
                handleLiveAuthRequest(request, config).pipe(Effect.provide(database)),
            }),
          ),
          Effect.tapCause(reportFailure("account.handleAuth")),
          Effect.mapError(() => unavailable("handleAuth")),
        ),
      handleAuthBuffered: (wire) => {
        const request = deserializeRequest(wire);

        return liveAuthConfig.pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.succeed(
                  Response.json(
                    { ok: false },
                    { status: new URL(request.url).pathname === "/api/auth/ok" ? 200 : 404 },
                  ),
                ),
              onSome: (config) =>
                handleLiveAuthRequest(request, config).pipe(Effect.provide(database)),
            }),
          ),
          Effect.flatMap((response) =>
            Effect.promise(() =>
              serializeResponse(response, { withoutBody: wire.method === "HEAD" }),
            ),
          ),
          Effect.tapCause(reportFailure("account.handleAuth")),
          Effect.mapError(() => unavailable("handleAuthBuffered")),
        );
      },
      stripeWebhook: (body, signature) =>
        receiveStripeWebhook(body, signature).pipe(
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.stripeWebhook")),
          Effect.mapError(() => unavailable("stripeWebhook")),
        ),
      checkoutReturn: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => accountSession(cookie, secret)),
          Effect.flatMap((userId) =>
            userId === null ? Effect.succeed(null) : checkoutReturn(userId),
          ),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.checkoutReturn")),
          Effect.mapError(() => unavailable("checkoutReturn")),
        ),
      createCheckout: (cookie, tier, interval, provider) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const identity = yield* sessionIdentity(cookie, secret).pipe(Effect.provide(database));

          if (identity === null) return { status: 401 as const };

          const url = yield* checkout(identity, provider, { tier, interval }).pipe(
            Effect.provide(database),
          );

          return url ? { status: 200 as const, url } : { status: 503 as const };
        }).pipe(
          Effect.tapCause(reportFailure("account.createCheckout")),
          Effect.mapError(() => unavailable("createCheckout")),
        ),
      createPortal: (cookie) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const userId = yield* accountSession(cookie, secret).pipe(Effect.provide(database));

          if (userId === null) return { status: 401 as const };

          const url = yield* portal(userId).pipe(Effect.provide(database));

          return url ? { status: 200 as const, url } : { status: 503 as const };
        }).pipe(
          Effect.tapCause(reportFailure("account.createPortal")),
          Effect.mapError(() => unavailable("createPortal")),
        ),
      readSettings: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => readAccountSettings(cookie, secret)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("readSettings")),
        ),
      mutateSettings: (cookie, action) =>
        signer.pipe(
          Effect.flatMap((secret) => mutateAccountSettings(cookie, secret, action)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("mutateSettings")),
        ),
      readAdmin: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => readAdminDashboard(cookie, secret)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("readAdmin")),
        ),
      mutateAdmin: (cookie, action) =>
        signer.pipe(
          Effect.flatMap((secret) => mutateAdminDashboard(cookie, secret, action)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("mutateAdmin")),
        ),
      readPersonalInvite: (token) =>
        emailSigner.pipe(
          Effect.flatMap((secret) => readPersonalInviteProfile(token, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.readPersonalInvite")),
          Effect.mapError(() => unavailable("readPersonalInvite")),
        ),
      readBountyBoard: (cookie, filter) =>
        signer.pipe(
          Effect.flatMap((secret) => readBountyBoard(cookie, filter, secret, snapshots)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.readBountyBoard")),
          Effect.mapError(() => unavailable("readBountyBoard")),
        ),
      readPublicBountyOg: (bountyId) =>
        readPublicBountyOg(bountyId).pipe(
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.readPublicBountyOg")),
          Effect.mapError(() => unavailable("readPublicBountyOg")),
        ),
      writeBountyBoard: (cookie, command) =>
        signer.pipe(
          Effect.flatMap((secret) => writeBountyBoard(cookie, command, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.writeBountyBoard")),
          Effect.mapError(() => unavailable("writeBountyBoard")),
        ),
      canUploadBountyProof: (cookie, bountyId) =>
        signer.pipe(
          Effect.flatMap((secret) => authorizeBountyProofUpload(cookie, bountyId, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.canUploadBountyProof")),
          Effect.mapError(() => unavailable("canUploadBountyProof")),
        ),
      resolveOperator: (cookie) =>
        Effect.gen(function* () {
          const secret = yield* signer;
          const identity = yield* sessionIdentity(cookie, secret);

          if (!identity) return null;

          const sql = yield* SqlClient.SqlClient;

          const rows = yield* sql`SELECT name FROM auth."user" WHERE id = ${identity.id} LIMIT 1`;

          const name =
            Option.getOrElse(
              Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ name: Schema.String })))(
                rows,
              ),
              () => [],
            )[0]?.name ?? identity.email;

          const rawAdmins = yield* Config.option(Config.NonEmptyString("ADMIN_USER_IDS"));

          const adminIds = Option.isSome(rawAdmins)
            ? new Set(
                rawAdmins.value
                  .split(",")
                  .map((item) => item.trim())
                  .filter((item) => item.length > 0),
              )
            : new Set<string>();

          return {
            userId: identity.id,
            email: identity.email,
            name,
            isAdmin: adminIds.has(identity.id),
          };
        }).pipe(
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.viewer")),
          Effect.mapError(() => unavailable("resolveOperator")),
        ),
      startPullerConnectOnboarding: (cookie, origin) =>
        signer.pipe(
          Effect.flatMap((secret) => startPullerConnectOnboarding(cookie, origin, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.startPullerConnectOnboarding")),
          Effect.mapError(() => unavailable("startPullerConnectOnboarding")),
        ),
      syncPullerConnectStatus: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => syncPullerConnectStatus(cookie, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.syncPullerConnectStatus")),
          Effect.mapError(() => unavailable("syncPullerConnectStatus")),
        ),
      readBountyHandoff: (cookie, bountyId) =>
        signer.pipe(
          Effect.flatMap((secret) => readBountyHandoff(cookie, bountyId, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.readBountyHandoff")),
          Effect.mapError(() => unavailable("readBountyHandoff")),
        ),
      startBountyEscrowCheckout: (cookie, bountyId, origin) =>
        signer.pipe(
          Effect.flatMap((secret) => startBountyEscrowCheckout(cookie, bountyId, origin, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.startBountyEscrowCheckout")),
          Effect.mapError(() => unavailable("startBountyEscrowCheckout")),
        ),
      releaseBountyPayout: (cookie, bountyId) =>
        signer.pipe(
          Effect.flatMap((secret) => releaseBountyPayout(cookie, bountyId, secret)),
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.releaseBountyPayout")),
          Effect.mapError(() => unavailable("releaseBountyPayout")),
        ),
      bountyStripeWebhook: (body, signature) =>
        receiveBountyStripeWebhook(body, signature).pipe(
          Effect.provide(database),
          Effect.tapCause(reportFailure("account.bountyStripeWebhook")),
          Effect.mapError(() => unavailable("bountyStripeWebhook")),
        ),
    });
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
