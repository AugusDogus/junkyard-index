import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Schema } from "effect";
import { RehearsalOrigin } from "./src/infrastructure/marketing-ingress.ts";

export const ingressBindings = Effect.gen(function* () {
  const stage = yield* Stage;

  if (stage === "production") return { JUNKYARD_READ_INGRESS: "production" };

  if (stage !== "verification") return {};

  const requested = yield* Config.option(
    Config.NonEmptyString("JUNKYARD_VERIFICATION_READ_ORIGIN"),
  );

  if (Option.isNone(requested)) return {};
  const origin = yield* Schema.decodeUnknownEffect(RehearsalOrigin)(requested.value);

  return { JUNKYARD_READ_INGRESS: origin };
}).pipe(Effect.orDie);
