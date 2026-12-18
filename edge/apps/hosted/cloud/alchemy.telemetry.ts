import { PostHogSettings } from "./src/telemetry/posthog-settings.ts";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Redacted, Schema } from "effect";

import { SentrySettings } from "./src/telemetry/sentry-settings.ts";

const localPort = Config.Number("JUNKYARD_TELEMETRY_LOCAL_PORT").pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  ),
);

const release = Config.NonEmptyString("JUNKYARD_TELEMETRY_RELEASE");

export const telemetryBindings = Effect.gen(function* () {
  const environment = yield* Stage;

  const enabled = yield* Config.Boolean("JUNKYARD_TELEMETRY_ENABLED").pipe(
    Config.withDefault(false),
  );

  if (!enabled || (environment !== "production" && environment !== "verification")) return {};

  const endpoint =
    environment === "verification"
      ? "http://synthetic@127.0.0.1:" + (yield* localPort) + "/1"
      : yield* Config.NonEmptyString("JUNKYARD_PRODUCTION_SENTRY_DSN");

  const settings = yield* Schema.decodeUnknownEffect(SentrySettings)({
    dsn: endpoint,
    environment,
    release: yield* release,
  });

  if (environment === "production") {
    const webhookUrl = yield* Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_URL"));
    const webhookSecret = yield* Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_SECRET"));

    if (Option.isSome(webhookUrl) && Option.isSome(webhookSecret)) {
      const url = Redacted.value(webhookUrl.value).trim();
      const secret = Redacted.value(webhookSecret.value).trim();

      if (url.length > 0 && secret.length > 0) {
        return {
          JUNKYARD_WORKER_SENTRY: JSON.stringify(settings),
          JUNKYARD_OPS_WEBHOOK_URL: url,
          JUNKYARD_OPS_WEBHOOK_SECRET: secret,
        };
      }
    }
  }

  return { JUNKYARD_WORKER_SENTRY: JSON.stringify(settings) };
}).pipe(Effect.orDie);

export const buyerTelemetry = Effect.gen(function* () {
  const environment = yield* Stage;

  const enabled = yield* Config.Boolean("JUNKYARD_TELEMETRY_ENABLED").pipe(
    Config.withDefault(false),
  );

  if (!enabled || (environment !== "verification" && environment !== "production"))
    return undefined;

  const settings = yield* Schema.decodeUnknownEffect(PostHogSettings)({
    environment,
    release: yield* release,
    token:
      environment === "verification"
        ? "phc_testlocal"
        : yield* Config.NonEmptyString("JUNKYARD_PRODUCTION_POSTHOG_TOKEN"),
    host:
      environment === "verification"
        ? "http://127.0.0.1:" + (yield* localPort)
        : yield* Config.NonEmptyString("JUNKYARD_PRODUCTION_POSTHOG_HOST"),
  });

  return settings;
}).pipe(Effect.orDie);
