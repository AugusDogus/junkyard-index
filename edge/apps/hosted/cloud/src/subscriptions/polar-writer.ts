import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { PolarConflict } from "./polar-event.ts";

// Call inside the same transaction that applies the delivery. Closing the writer waits for it.
export const requireCandidateWriter = Effect.fnUntraced(function* (organizationId: string) {
  const sql = yield* SqlClient.SqlClient;

  const current = yield* sql`SELECT 1 FROM billing.polar_writer w
    JOIN billing.polar_admission_base b ON b.singleton AND b.environment=w.environment
      AND b.organization_id=w.organization_id AND b.legacy_generation=w.legacy_generation
      AND b.snapshot_digest=w.snapshot_digest AND b.polar_generation=w.candidate_generation
    JOIN billing.polar_generation p ON p.singleton AND p.environment=b.environment
      AND p.organization_id=b.organization_id AND p.receipt_digest=b.polar_generation
    WHERE w.singleton AND w.mode='candidate' AND w.environment='production'
      AND w.organization_id=${organizationId} FOR SHARE OF w,b FOR UPDATE OF p`;

  if (current.length !== 1)
    return yield* new PolarConflict({
      message:
        "Candidate Polar writes require ownership of this production organization's imported ledger.",
    });
});
