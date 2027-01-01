import { RpcCallError } from "alchemy/Rpc";
import { Effect } from "effect";
import { telemetryBindings } from "../alchemy.telemetry.ts";
import { OgImage } from "./infrastructure/og-image-worker.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { marketingCompatibility, ogImageBuild } from "./infrastructure/worker-build.ts";
import { renderOgCardToPng } from "./og-image/render.ts";
import { reportFailure } from "./telemetry/sentry.ts";

export default OgImage.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      workersDev: false,
      build: ogImageBuild,
      ...(yield* workerArtifact("OG_IMAGE", "og-image.js")),
      env: { ...(yield* telemetryBindings) },
      compatibility: marketingCompatibility,
    };
  }),
  Effect.succeed(
    OgImage.of({
      renderCard: (card) =>
        Effect.tryPromise({
          try: () => renderOgCardToPng(card),
          catch: () =>
            new RpcCallError({
              method: "renderCard",
              cause: "OG image rendering failed.",
            }),
        }).pipe(Effect.tapCause(reportFailure("ogImage.renderCard"))),
    }),
  ),
);
