import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { PolarConflict } from "../src/subscriptions/polar-event.ts";
import { readPrivateText, readSignedPolarEnvelope } from "./polar-redelivery-envelope.ts";
import { verifyCompletion } from "./polar-redelivery-receipt.ts";
import { assessRedelivery } from "./polar-redelivery-ledger.ts";

if (import.meta.main) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const [delivery, attestation] = process.argv.slice(2);

      if (!delivery)
        return yield* new PolarConflict({
          message: "Pass a private Polar redelivery file and optional effect receipt.",
        });

      const signer = yield* Config.Redacted("POLAR_FENCED_REPLAY_SIGNER");
      const wire = yield* readSignedPolarEnvelope(delivery, signer);

      const proof = attestation
        ? yield* verifyCompletion(yield* readPrivateText(attestation), (source) =>
            Config.Redacted(
              source === "legacy-completed"
                ? "POLAR_LEGACY_COMPLETION_HMAC_KEY"
                : "POLAR_CANDIDATE_SETTLEMENT_HMAC_KEY",
            ).pipe(
              Effect.mapError(
                () =>
                  new PolarConflict({
                    message: "Missing independent effect receipt verification key.",
                  }),
              ),
            ),
          )
        : null;

      const url = yield* Config.Redacted("POLAR_REDELIVERY_READ_URL");

      const generation = yield* Config.NonEmptyString("POLAR_ROLLBACK_GENERATION");

      return yield* assessRedelivery(wire, proof, generation).pipe(
        Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      );
    }),
  );

  console.log(JSON.stringify(result));

  if (result.decision === "hold") process.exitCode = 2;
}
