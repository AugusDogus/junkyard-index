import type { SqlClient } from "effect/sql";

/**
 * Canonical effective `last_seen_at` resolution for a vehicle row joined
 * against its owning `inventory.yard` row:
 * - missing cars preserve their frozen `v.last_seen_at`
 * - kept cars resolve `GREATEST(v.last_seen_at, v.kept_last_seen_at)` so a
 *   newer `v.last_seen_at` written by an older Worker is never masked by a
 *   stale `kept_last_seen_at`
 * - live cars in census-published yards inherit `GREATEST(v.last_seen_at, y.last_seen_at)`
 * - live cars in non-census yards (`y.last_seen_at IS NULL`) use `v.last_seen_at`
 */
export function effectiveLastSeenAt(input: {
  readonly vehicleLastSeenAt: number;
  readonly keptLastSeenAt: number | null;
  readonly missingSinceAt: number | null;
  readonly yardLastSeenAt: number | null;
}): number {
  if (input.missingSinceAt !== null) return input.vehicleLastSeenAt;

  if (input.keptLastSeenAt !== null) return Math.max(input.vehicleLastSeenAt, input.keptLastSeenAt);

  if (input.yardLastSeenAt !== null) return Math.max(input.vehicleLastSeenAt, input.yardLastSeenAt);

  return input.vehicleLastSeenAt;
}

export function effectiveLastSeenAtSql(
  sql: SqlClient.SqlClient,
  vehicleAlias = "v",
  yardAlias = "y",
) {
  const v = sql(vehicleAlias);
  const y = sql(yardAlias);

  return sql`CASE
    WHEN ${v}.missing_since_at IS NOT NULL THEN ${v}.last_seen_at
    WHEN ${v}.kept_last_seen_at IS NOT NULL THEN GREATEST(${v}.last_seen_at, ${v}.kept_last_seen_at)
    WHEN ${y}.last_seen_at IS NOT NULL THEN GREATEST(${v}.last_seen_at, ${y}.last_seen_at)
    ELSE ${v}.last_seen_at
  END`;
}
