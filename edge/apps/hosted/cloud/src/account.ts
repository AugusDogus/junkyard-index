import { readMapPreference } from "./account/map-preference.ts";
import { readSavedSearches, writeSavedSearch } from "./account/saved-searches/service.ts";
import {
  sandboxBilling,
  sandboxBillingKey,
  sandboxBillingOverview,
} from "./subscriptions/billing-overview.ts";
import { unsubscribe } from "./subscriptions/unsubscribe.ts";
import { createHmac } from "node:crypto";
import { receiveContact, receiveYard } from "./forms/inbox.ts";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import { RpcCallError } from "alchemy/Rpc";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { accountSession, sessionIdentity } from "./account/session.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { Account } from "./infrastructure/account-worker.ts";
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

    const billingConfig = yield* sandboxBilling.pipe(Effect.orDie);

    const env = {
      ...(yield* telemetryBindings),
      [unsubscribeKey]: yield* emailSigner.pipe(Effect.orDie),
      [keyName]: yield* signer.pipe(Effect.orDie),
    };

    return {
      main: import.meta.url,
      workersDev: false,
      build: accountBuild,
      ...(yield* workerArtifact("ACCOUNT", "account.js")),
      compatibility: marketingCompatibility,
      env: Option.isSome(billingConfig)
        ? { ...env, [sandboxBillingKey]: billingConfig.value }
        : env,
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const unavailable = (method: string) =>
      new RpcCallError({ method, cause: "Private form service unavailable." });

    return Account.of({
      readSavedSearches: (cookie) =>
        signer.pipe(
          Effect.flatMap((secret) => readSavedSearches(cookie, secret)),
          Effect.provide(database),
          Effect.mapError(() => unavailable("readSavedSearches")),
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
            userId === null ? Effect.succeed(null) : sandboxBillingOverview(userId),
          ),
          Effect.provide(database),
          Effect.mapError(() => unavailable("billingOverview")),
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
    });
  }),
);
