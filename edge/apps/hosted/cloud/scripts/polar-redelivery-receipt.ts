import { createHmac, timingSafeEqual } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { PolarConflict } from "../src/subscriptions/polar-event.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const attestation = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Literals(["legacy-completed", "candidate-settled"]),
  generation: sha256,
  organizationId: Schema.NonEmptyString,
  deliveryId: Schema.NonEmptyString,
  digest: sha256,
  effects: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals([
        "checkout_completion",
        "conversion",
        "disable_alerts",
        "subscription_created",
        "subscription_state_changed",
      ]),
      disposition: Schema.Literals(["confirmed", "disabled"]),
      evidenceSha256: sha256,
    }),
  ),
  mac: sha256,
});

type Attestation = typeof attestation.Type;

export const verifyCompletion = Effect.fnUntraced(function* (
  text: string,
  keyFor: (
    source: Attestation["source"],
  ) => Effect.Effect<Redacted.Redacted<string>, PolarConflict>,
) {
  const failure = () =>
    new PolarConflict({ message: "Independent effect receipt authentication failed." });

  const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(attestation))(text, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(failure));

  const key = Redacted.value(yield* keyFor(receipt.source));

  if (!/^[a-f0-9]{64}$/u.test(key)) return yield* failure();

  const claims = receipt.effects.map((e) => [e.kind, e.disposition, e.evidenceSha256]);

  const payload = JSON.stringify([
    "junkyard-index/polar-completion/v1",
    receipt.source,
    receipt.generation,
    receipt.organizationId,
    receipt.deliveryId,
    receipt.digest,
    claims,
  ]);

  const computed = createHmac("sha256", Buffer.from(key, "hex")).update(payload).digest();

  if (!timingSafeEqual(computed, Buffer.from(receipt.mac, "hex"))) return yield* failure();

  if (
    receipt.effects.some(
      (effect, i) =>
        (effect.disposition === "disabled" && effect.kind !== "conversion") ||
        (i > 0 && effect.kind <= (receipt.effects[i - 1]?.kind ?? "")),
    )
  )
    return yield* failure();

  return receipt;
});

export type Completion = Effect.Success<ReturnType<typeof verifyCompletion>>;
