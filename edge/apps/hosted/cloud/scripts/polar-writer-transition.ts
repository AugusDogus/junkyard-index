import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { hold, type LegacyReceipt, type Reservation } from "./polar-writer-scope.ts";
import { verifyLegacyGrant } from "./verify-polar-legacy-grant.ts";

type Change =
  | { action: "close"; environment: string; organizationId: string; candidateGeneration: string }
  | { action: "candidate"; source: Effect.Effect<LegacyReceipt, Error> }
  | { action: "reserve"; source: Effect.Effect<LegacyReceipt, Error>; pins: Reservation };

export const transitionWriter = Effect.fnUntraced(function* (revision: string, change: Change) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('billing.polar_writer',0))`;

      const [owner] = yield* sql<{
        revision: string;
        mode: "legacy" | "candidate" | "fenced";
        grant_id: string | null;
        environment: string | null;
        organization_id: string | null;
        candidate_generation: string | null;
      }>`SELECT revision::text,mode,grant_id,environment,organization_id,candidate_generation
      FROM billing.polar_writer WHERE singleton FOR UPDATE`;

      if (!owner)
        return yield* hold(
          "The writer authority is missing. Verify the migration and target database.",
        );

      if (
        change.action === "reserve" &&
        owner.mode === "legacy" &&
        owner.grant_id === change.pins.grant
      ) {
        yield* verifyLegacyGrant(change.pins);

        return { mode: owner.mode, revision: owner.revision };
      }

      if (owner.revision !== revision)
        return yield* hold("The owner revision changed. Inspect both writers before retrying.");

      if (change.action === "close") {
        if (
          owner.mode !== "candidate" ||
          owner.environment !== change.environment ||
          owner.organization_id !== change.organizationId ||
          owner.candidate_generation !== change.candidateGeneration
        )
          return yield* hold("Closing requires the current candidate release and organization.");
        yield* sql`UPDATE billing.polar_writer SET mode='fenced',revision=revision+1 WHERE singleton`;
      } else {
        const source = yield* change.source;

        if (
          source.mode !== "fenced" ||
          source.unsettledEffects !== 0 ||
          source.grantId !== owner.grant_id ||
          (owner.revision !== "0" &&
            (source.environment !== owner.environment ||
              source.organizationId !== owner.organization_id))
        )
          return yield* hold(
            "Legacy must be fenced and fully settled at the authority's current grant and organization.",
          );

        if (change.action === "reserve") {
          const pins = change.pins;

          if (
            owner.mode !== "fenced" ||
            pins.previous !== source.grantId ||
            pins.environment !== source.environment ||
            pins.organizationId !== source.organizationId ||
            pins.generation !== source.generation ||
            pins.readEnd !== source.readEnd ||
            pins.digest !== source.ledgerSha256 ||
            pins.grant === pins.previous
          )
            return yield* hold(
              "The requested grant differs from the fresh frozen source or the candidate writer is open.",
            );

          if (revision === "0") {
            const prior =
              yield* sql`SELECT 1 FROM billing.polar_admission_base UNION ALL SELECT 1 FROM billing.polar_delivery LIMIT 1`;

            if (prior.length)
              return yield* hold(
                "Initial legacy activation requires a candidate with no imported ledger or deliveries.",
              );
          } else {
            const release = yield* sql`SELECT 1 FROM billing.polar_rollback_release
            WHERE writer_revision=${revision} AND environment=${pins.environment} AND organization_id=${pins.organizationId}
            AND legacy_generation=${pins.generation} AND read_end=${pins.readEnd} AND snapshot_digest=${pins.digest}
            AND previous_grant IS NOT DISTINCT FROM ${pins.previous}::uuid`;

            if (release.length !== 1)
              return yield* hold(
                "Replay and verify the combined rollback ledger at this closed writer revision.",
              );
          }

          const inserted = yield* sql`INSERT INTO billing.polar_legacy_grant
          (grant_id,previous_grant,environment,organization_id,legacy_generation,read_end,snapshot_digest)
          VALUES(${pins.grant},${pins.previous},${pins.environment},${pins.organizationId},${pins.generation},${pins.readEnd},${pins.digest})
          ON CONFLICT(grant_id) DO NOTHING RETURNING grant_id`;

          if (inserted.length !== 1)
            return yield* hold("This grant UUID was already issued. Create a new UUID.");
          yield* sql`UPDATE billing.polar_writer SET mode='legacy',revision=revision+1,grant_id=${pins.grant},
          environment=${pins.environment},organization_id=${pins.organizationId} WHERE singleton`;
        } else {
          if (owner.mode !== "legacy" && revision !== "0")
            return yield* hold(
              "Acquire candidate ownership only from bootstrap or a consumed legacy grant.",
            );

          const baseline = yield* sql<{
            polar_generation: string;
          }>`SELECT b.polar_generation FROM billing.polar_admission_base b
          JOIN billing.polar_generation p ON p.singleton AND p.receipt_digest=b.polar_generation
            AND p.organization_id=b.organization_id AND p.environment=b.environment
          JOIN billing.polar_legacy_record r ON r.relation='polar_admission_generation' AND r.row_key='1'
          WHERE b.singleton AND b.environment=${source.environment} AND b.organization_id=${source.organizationId}
            AND b.legacy_generation=${source.generation} AND b.snapshot_digest=${source.ledgerSha256}
            AND r.row_image->>'mode'='fenced' AND r.row_image->>'generation'=b.legacy_generation
            AND r.row_image->>'environment'=b.environment AND r.row_image->>'organization_id'=b.organization_id
            AND r.row_image->>'read_end'=${source.readEnd} AND r.row_image ? 'grant_id'
            AND r.row_image->>'grant_id' IS NOT DISTINCT FROM ${source.grantId}::text FOR SHARE OF b,p,r`;

          const imported = baseline[0];

          if (!imported)
            return yield* hold(
              "Install and verify the exact frozen legacy ledger against the candidate Polar census.",
            );

          if (owner.mode === "legacy") {
            const consumed =
              yield* sql`SELECT 1 FROM billing.polar_legacy_grant WHERE grant_id=${source.grantId}::uuid
            AND legacy_generation=${source.generation} AND read_end=${source.readEnd}`;

            if (consumed.length !== 1)
              return yield* hold(
                "The fenced source did not consume this generation's reservation.",
              );
          }

          yield* sql`UPDATE billing.polar_writer SET mode='candidate',revision=revision+1,
          environment=${source.environment},organization_id=${source.organizationId},legacy_generation=${source.generation},
          read_end=${source.readEnd},snapshot_digest=${source.ledgerSha256},candidate_generation=${imported.polar_generation} WHERE singleton`;
        }
      }

      const [after] = yield* sql<{
        mode: string;
        revision: string;
      }>`SELECT mode,revision::text FROM billing.polar_writer WHERE singleton`;

      if (!after) return yield* hold("The writer transition did not produce a durable owner.");

      return after;
    }),
  );
});
