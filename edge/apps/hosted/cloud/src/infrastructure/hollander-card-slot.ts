import * as Cloudflare from "alchemy/Cloudflare";
import { Config, ConfigProvider, Effect, Schema, Semaphore } from "effect";
import { HttpClientRequest } from "effect/http";
import { observedCardKey } from "@junkyard-index/crawlers/hollander-archive";
import { CardInput, storeBasicPage } from "../hollander/basic-page.ts";
import { hollanderReceipts } from "./hollander-bindings.ts";

class HollanderCardImage extends Cloudflare.Container<HollanderCardImage>()(
  "HollanderCardImage",
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return {};

    const digest = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
      "HOLLANDER_CARD_IMAGE_DIGEST",
    ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()));

    return {
      image:
        "registry.cloudflare.com/2eb48085dd191ee2016d4a0d28498a68/junkyard-index-hollander-card@" +
        digest,
      instanceType: "basic" as const,
      instances: 0,
      maxInstances: 1,
      schedulingPolicy: "default" as const,
    };
  }),
) {}

export class HollanderCardSlot extends Cloudflare.DurableObject<HollanderCardSlot>()(
  "HollanderCardSlot",
  Effect.gen(function* () {
    const image = yield* HollanderCardImage;

    const bucket = yield* hollanderReceipts;

    const mutex = yield* Semaphore.make(1);

    return Effect.succeed({
      parse: (candidate: CardInput) =>
        Effect.gen(function* () {
          const input = yield* Schema.decodeUnknownEffect(CardInput)(candidate, {
            onExcessProperty: "error",
          });

          const state = yield* Cloudflare.Workers.DurableObjectState;
          const container = state.container;

          if (!container)
            return yield* Effect.fail(
              new Error("Hollander card parser Container binding is missing."),
            );
          yield* image.setInactivityTimeout(120_000);
          const healthPort = yield* image.getTcpPort(8080);

          const ready = yield* healthPort.fetch(
            HttpClientRequest.get("http://card.internal/ready"),
          );

          if (ready.status !== 200)
            return yield* Effect.fail(new Error("Hollander card parser did not become ready."));
          const native = yield* bucket.raw;
          const key = observedCardKey(input.runId, input.sentAt, input.attemptId, input.bytes);
          const raw = yield* Effect.tryPromise(() => native.get(key));

          if (!raw || raw.key !== key || raw.size !== input.bytes)
            return yield* Effect.fail(
              new Error("Missing or incomplete Hollander raw roster in the winning archive."),
            );

          // Alchemy's typed port clones Requests for retries. The native port forwards the
          // R2 stream once, so the Worker never tees a 50 MiB roster into its own heap.
          const reply = yield* Effect.tryPromise(() =>
            container.getTcpPort(8080).fetch(`http://card.internal/v1/${input.yard}/card`, {
              method: "POST",
              headers: {
                "content-type": "application/octet-stream",
                "x-roster-bytes": String(input.bytes),
                "x-roster-sha256": input.sha256,
              },
              body: raw.body,
            }),
          );

          return yield* storeBasicPage(bucket, input, reply);
        }).pipe(
          Effect.timeout("150 seconds"),
          Effect.ensuring(image.destroy()),
          mutex.withPermit,
          Effect.orDie,
        ),
    });
  }).pipe(
    Effect.provide(Cloudflare.Containers.layer(HollanderCardImage, { enableInternet: false })),
  ),
) {}
