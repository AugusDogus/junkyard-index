import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Schema } from "effect";
import { RehearsalOrigin } from "./src/infrastructure/marketing-ingress.ts";

import {
  KilleenReadGrant,
  PricingReadGrant,
  RolloutReadGrant,
} from "./src/infrastructure/rollout-read-grant.ts";

export const ingressBindings = Effect.gen(function* () {
  const stage = yield* Stage;

  if (stage === "parallel") {
    const rollout = yield* Config.option(Config.NonEmptyString("JUNKYARD_ROLLOUT_READ_GRANT"));
    const killeen = yield* Config.option(Config.NonEmptyString("JUNKYARD_KILLEEN_READ_GRANT"));
    const pricing = yield* Config.option(Config.NonEmptyString("JUNKYARD_PRICING_READ_GRANT"));
    const bindings: Record<string, string> = {};

    if (Option.isSome(rollout)) {
      const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RolloutReadGrant))(
        rollout.value,
      );

      bindings.JUNKYARD_ROLLOUT_READ_GRANT = JSON.stringify(value);
    }

    if (Option.isSome(killeen)) {
      const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(KilleenReadGrant))(
        killeen.value,
        { onExcessProperty: "error" },
      );

      bindings.JUNKYARD_KILLEEN_READ_GRANT = JSON.stringify(value);
    }

    if (Option.isSome(pricing)) {
      const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PricingReadGrant))(
        pricing.value,
        { onExcessProperty: "error" },
      );

      bindings.JUNKYARD_PRICING_READ_GRANT = JSON.stringify(value);
    }

    return bindings;
  }

  if (stage === "production") {
    const writes = yield* Config.option(Config.NonEmptyString("JUNKYARD_PRODUCTION_WRITES"));

    if (Option.isSome(writes))
      return { JUNKYARD_READ_INGRESS: "production", JUNKYARD_PRODUCTION_WRITES: writes.value };

    return { JUNKYARD_READ_INGRESS: "production" };
  }

  if (stage.startsWith("pr-")) {
    const previewWrites = yield* Config.option(Config.NonEmptyString("JUNKYARD_PREVIEW_WRITES"));

    if (Option.isSome(previewWrites))
      return {
        JUNKYARD_READ_INGRESS: "preview",
        JUNKYARD_PREVIEW_WRITES: previewWrites.value,
      };

    return { JUNKYARD_READ_INGRESS: "preview" };
  }

  if (stage !== "verification") return {};

  const requested = yield* Config.option(
    Config.NonEmptyString("JUNKYARD_VERIFICATION_READ_ORIGIN"),
  );

  if (Option.isNone(requested)) return {};
  const origin = yield* Schema.decodeUnknownEffect(RehearsalOrigin)(requested.value);

  return { JUNKYARD_READ_INGRESS: origin };
}).pipe(Effect.orDie);
