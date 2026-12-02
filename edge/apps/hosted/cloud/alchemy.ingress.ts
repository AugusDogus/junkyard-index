import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Schema } from "effect";
import { RehearsalOrigin } from "./src/infrastructure/marketing-ingress.ts";

import { RolloutReadGrant } from "./src/infrastructure/rollout-read-grant.ts";

export const ingressBindings = Effect.gen(function* () {
  const stage = yield* Stage;

  if (stage === "parallel") {
    const grant = yield* Config.option(Config.NonEmptyString("JUNKYARD_ROLLOUT_READ_GRANT"));

    if (Option.isNone(grant)) return {};

    const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RolloutReadGrant))(
      grant.value,
    );

    return { JUNKYARD_ROLLOUT_READ_GRANT: JSON.stringify(value) };
  }

  if (stage === "production") return { JUNKYARD_READ_INGRESS: "production" };

  if (stage !== "verification") return {};

  const requested = yield* Config.option(
    Config.NonEmptyString("JUNKYARD_VERIFICATION_READ_ORIGIN"),
  );

  if (Option.isNone(requested)) return {};
  const origin = yield* Schema.decodeUnknownEffect(RehearsalOrigin)(requested.value);

  return { JUNKYARD_READ_INGRESS: origin };
}).pipe(Effect.orDie);
