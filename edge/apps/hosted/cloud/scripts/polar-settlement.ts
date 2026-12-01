import { createHash } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { PolarConflict, type PolarEvent } from "../src/subscriptions/polar-event.ts";
import {
  decodeAuthenticatedPolarPayload,
  polarPayload,
} from "../src/subscriptions/polar-shadow.ts";
import { readPrivateText } from "./polar-redelivery-envelope.ts";
import { admission } from "./polar-redelivery-ledger.ts";
import { verifyCompletion, type Completion } from "./polar-redelivery-receipt.ts";

const conflict = (message: string) => new PolarConflict({ message });

const originalEvent = Effect.fnUntraced(function* (path: string, proof: Completion) {
  const bytes = yield* Effect.tryPromise({
    try: async () => {
      const file = Bun.file(path);

      if (file.size > 1024 * 1024) throw new RangeError();

      return file.bytes();
    },
    catch: () => conflict("Original Polar payload is unreadable or exceeds one MiB."),
  });

  if (
    bytes.length > 1024 * 1024 ||
    createHash("sha256").update(bytes).digest("hex") !== proof.digest
  )
    return yield* conflict(
      "Original payload bytes differ from the authenticated completion receipt.",
    );

  const data = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => conflict("Original Polar payload requires UTF-8."),
  });

  const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(polarPayload))(data).pipe(
    Effect.mapError(() =>
      conflict("Original Polar payload requires a valid event type, timestamp and data."),
    ),
  );

  const event = yield* decodeAuthenticatedPolarPayload(payload, {
    deliveryId: proof.deliveryId,
    digest: proof.digest,
  });

  if (!event) return yield* conflict("Only handled Polar events can have effect settlements.");

  return event;
});

const persist = Effect.fnUntraced(function* (
  event: PolarEvent,
  proof: Completion,
  expectedGeneration: string,
) {
  const sql = yield* SqlClient.SqlClient;

  // Candidate intake takes this same lock before applying an event or recording its outbox.
  const generation =
    yield* sql`SELECT 1 FROM billing.polar_generation WHERE singleton AND environment='production'
    AND organization_id=${proof.organizationId} AND receipt_digest=${expectedGeneration} AND read_end < ${event.occurredAt}::timestamptz FOR UPDATE`;

  if (generation.length !== 1 || proof.generation !== expectedGeneration)
    return yield* conflict(
      "Settlement requires the authenticated production organization and rollback generation.",
    );

  const canonical =
    yield* sql`SELECT 1 FROM billing.polar_delivery WHERE delivery_id=${proof.deliveryId}
    AND outcome='applied' AND digest=${proof.digest} AND event=${JSON.stringify(event)}::jsonb FOR UPDATE`;

  if (canonical.length !== 1)
    return yield* conflict(
      "Original payload does not match the canonical applied delivery and normalized event.",
    );

  const decision = yield* admission(
    { event, digest: event.digest, deliveryId: event.deliveryId },
    proof,
    expectedGeneration,
  );

  if (decision.decision !== "suppress" || decision.reason !== "candidate-settled")
    return yield* conflict("Candidate settlement held: " + decision.reason);

  // The admission check already verified every existing claim or proved that none exist.
  const inserted =
    yield* sql`INSERT INTO billing.polar_settlement(delivery_id,kind,disposition,evidence_sha256)
    SELECT ${event.deliveryId},e->>'kind',e->>'disposition',e->>'evidenceSha256'
    FROM jsonb_array_elements(${JSON.stringify(proof.effects)}::jsonb) e
    WHERE NOT EXISTS(SELECT 1 FROM billing.polar_settlement WHERE delivery_id=${event.deliveryId})
    RETURNING kind`;

  return { effects: proof.effects.length, inserted: inserted.length };
});

if (import.meta.main) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const [body, receipt, ...extra] = process.argv.slice(2);

      if (!body || !receipt || extra.length)
        return yield* conflict(
          "Pass an original private Polar payload and its signed candidate completion file.",
        );
      const candidateKey = yield* Config.Redacted("POLAR_CANDIDATE_SETTLEMENT_HMAC_KEY");

      const proof = yield* verifyCompletion(yield* readPrivateText(receipt), (source) =>
        source === "candidate-settled"
          ? Effect.succeed(candidateKey)
          : Effect.fail(
              conflict("Candidate settlement requires a candidate-signed completion receipt."),
            ),
      );

      const event = yield* originalEvent(body, proof);
      const generation = yield* Config.NonEmptyString("POLAR_ROLLBACK_GENERATION");
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      return yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(persist(event, proof, generation)),
      ).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
    }),
  );

  console.log(JSON.stringify(result));
}
