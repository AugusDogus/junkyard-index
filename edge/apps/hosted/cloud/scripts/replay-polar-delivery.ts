import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { replayFencedPolarEvent } from "../src/subscriptions/polar-apply.ts";
import { PolarConflict } from "../src/subscriptions/polar-event.ts";
import { readSignedPolarEnvelope } from "./polar-redelivery-envelope.ts";

const replay = Effect.gen(function* () {
  const file = process.argv[2];

  if (!file)
    return yield* new PolarConflict({ message: "Pass the private signed delivery envelope." });
  const secret = yield* Config.Redacted("POLAR_FENCED_REPLAY_SIGNER");
  const { event } = yield* readSignedPolarEnvelope(file, secret);

  if (!event) return "ignored";
  const url = yield* Config.Redacted("PG_MIGRATION_URL");

  return yield* replayFencedPolarEvent(event).pipe(
    Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
  );
});

await Effect.runPromise(
  replay.pipe(Effect.flatMap((outcome) => Effect.logInfo("Fenced Polar replay", { outcome }))),
);
