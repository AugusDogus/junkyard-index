import { Stage } from "alchemy/Stage";
import { Config, Effect, Schema } from "effect";

import { SentrySettings } from "./src/telemetry/sentry-settings.ts";

const release = Config.NonEmptyString("JUNKYARD_TELEMETRY_RELEASE");

export const telemetryBindings = Effect.gen(function* () {
  const environment = yield* Stage;

  const enabled = yield* Config.Boolean("JUNKYARD_TELEMETRY_ENABLED").pipe(
    Config.withDefault(false),
  );

  if (!enabled || (environment !== "production" && environment !== "verification")) return {};

  const endpoint =
    environment === "verification"
      ? "http://synthetic@127.0.0.1:" +
        (yield* Config.Number("JUNKYARD_TELEMETRY_LOCAL_PORT").pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
            ),
          ),
        )) +
        "/1"
      : yield* Config.NonEmptyString("JUNKYARD_PRODUCTION_SENTRY_DSN");

  const settings = yield* Schema.decodeUnknownEffect(SentrySettings)({
    dsn: endpoint,
    environment,
    release: yield* release,
  });

  return { JUNKYARD_WORKER_SENTRY: JSON.stringify(settings) };
}).pipe(Effect.orDie);
