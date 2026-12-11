import { Config, Effect, Schema } from "effect";
import { PolarConflict } from "../src/subscriptions/polar-event.ts";

export const hold = (message: string) => new PolarConflict({ message });
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const Grant = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u), Schema.isUUID(4));

const Scope = Schema.Struct({
  environment: Schema.Literals(["production", "sandbox"]),
  organizationId: Schema.NonEmptyString,
  generation: Hash,
  readEnd: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u)),
});

export const LegacyReceipt = Schema.Struct({
  ...Scope.fields,
  stack: Schema.Literal("legacy"),
  mode: Schema.Literals(["active", "fenced"]),
  grantId: Schema.NullOr(Grant),
  unsettledEffects: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ledgerSha256: Hash,
});

export type LegacyReceipt = typeof LegacyReceipt.Type;

export const scopeConfig = Effect.gen(function* () {
  return yield* Schema.decodeUnknownEffect(Scope)({
    environment: yield* Config.NonEmptyString("BILLING_POLAR_ENVIRONMENT"),
    organizationId: yield* Config.NonEmptyString("BILLING_POLAR_ORGANIZATION_ID"),
    generation: yield* Config.NonEmptyString("POLAR_INGRESS_GENERATION"),
    readEnd: yield* Config.NonEmptyString("POLAR_CONTROL_READ_END"),
  });
});

export const grantConfig = Effect.gen(function* () {
  const previous = yield* Config.NonEmptyString("POLAR_CONTROL_PREVIOUS_GRANT");

  return {
    ...(yield* scopeConfig),
    previous: previous === "none" ? null : yield* Schema.decodeUnknownEffect(Grant)(previous),
    grant: yield* Config.NonEmptyString("POLAR_CONTROL_GRANT").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Grant)),
    ),
    digest: yield* Config.NonEmptyString("POLAR_CONTROL_LEDGER_SHA256").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Hash)),
    ),
  };
});

export type Reservation = Effect.Success<typeof grantConfig>;
