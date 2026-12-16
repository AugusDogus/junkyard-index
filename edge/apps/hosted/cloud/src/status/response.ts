import { Clock, Config, Effect, Option, Result } from "effect";
import { HttpServerResponse } from "effect/http";
import { readPausedSources } from "../source-pause.ts";
import { readAlertHealth } from "./alerts.ts";
import type { StatusPath } from "./path.ts";
import { readSearchHealth } from "./search.ts";
import { aggregateSourceHealth, providerHealth, readSourceHealth } from "./sources.ts";

const headers = { "cache-control": "no-store" };

export const statusResponse = (path: StatusPath) =>
  Effect.gen(function* () {
    if (path.kind === "search") {
      const body = yield* readSearchHealth;

      return yield* HttpServerResponse.json(body, {
        status: body.status === "healthy" ? 200 : 503,
        headers,
      });
    }

    const now = yield* Clock.currentTimeMillis;

    if (path.kind === "alerts") {
      const explicitEnabled = yield* Config.option(
        Config.Boolean("JUNKYARD_CUSTOMER_ALERTS_ENABLED"),
      );

      const alertMode = yield* Config.String("ALERT_DELIVERY_MODE").pipe(
        Config.withDefault("capture"),
      );

      const enabled = Option.getOrElse(explicitEnabled, () => alertMode === "live");

      const body = yield* readAlertHealth(now, enabled);

      return yield* HttpServerResponse.json(body, {
        status: body.status === "unhealthy" ? 503 : 200,
        headers,
      });
    }

    if (path.kind === "provider-links") {
      return yield* HttpServerResponse.json(
        {
          status: "healthy",
          checkedAt: new Date(now).toISOString(),
          sources: [],
        },
        { status: 200, headers },
      );
    }

    if (path.kind === "provider") {
      if (path.source === undefined)
        return yield* HttpServerResponse.json(
          { error: "Unknown ingestion source." },
          { status: 404, headers },
        );

      const body = providerHealth(path.source, yield* readSourceHealth(now));

      return yield* HttpServerResponse.json(body, { status: body.fresh ? 200 : 503, headers });
    }

    const paused = yield* readPausedSources(now).pipe(Effect.result);

    if (Result.isFailure(paused))
      return yield* HttpServerResponse.json(
        {
          status: "unavailable",
          error: paused.failure.message,
        },
        { status: 503, headers },
      );

    const body = aggregateSourceHealth(yield* readSourceHealth(now), paused.success);

    return yield* HttpServerResponse.json(body, {
      status: body.status === "stale" ? 503 : 200,
      headers,
    });
  });
