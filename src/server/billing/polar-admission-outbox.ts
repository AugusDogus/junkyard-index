import { sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import type { PlanTier } from "~/lib/plans";
import {
  evidenceHash,
  polarFence,
  type PolarScope,
} from "./polar-admission-event";
import { oneRow } from "./polar-admission-event";

export type PolarExternalEffect =
  | "subscription_created"
  | "conversion"
  | "subscription_state_changed";
export type PolarEffectClaim =
  | {
      status: "claimed";
      externalId: string;
      tier: PlanTier;
      activeSubscriptionCount: number;
      businessKey: string;
    }
  | {
      status:
        | "absent"
        | "confirmed"
        | "uncertain"
        | "busy"
        | "fenced"
        | "disabled";
    };
type Disposition = {
  status: "confirmed" | "uncertain" | "disabled";
  evidenceSha256: string;
  evidenceJson: string;
};

export async function claimPolarEffect(
  database: LibSQLDatabase,
  scope: PolarScope,
  deliveryId: string,
  kind: PolarExternalEffect,
  token: string,
): Promise<PolarEffectClaim> {
  if (!token) return { status: "fenced" };
  return database.transaction(async (tx) => {
    if ((await polarFence(tx, scope)).status !== "active")
      return { status: "fenced" };
    const row = await oneRow<{
      status: "pending" | "claimed" | "confirmed" | "uncertain" | "disabled";
      external_id: string;
      tier: PlanTier;
      active_count: number;
      business_key: string;
    }>(
      tx,
      sql`
      SELECT e.status,d.tier,d.active_count,d.business_key,json_extract(d.event,'$.externalId') AS external_id
      FROM polar_admission_effect e JOIN polar_admission_delivery d USING(delivery_id)
      WHERE e.delivery_id=${deliveryId} AND e.kind=${kind}`,
    );
    if (!row) {
      const delivery = await oneRow<{ outcome: string; type: string }>(
        tx,
        sql`SELECT outcome,json_extract(event,'$.type') AS type FROM polar_admission_delivery WHERE delivery_id=${deliveryId} AND canonical_delivery_id=delivery_id`,
      );
      if (!delivery) return { status: "fenced" };
      const expected =
        delivery.type === "subscription.created"
          ? kind !== "subscription_state_changed"
          : kind === "subscription_state_changed";
      return {
        status:
          delivery.outcome === "applied" && expected ? "fenced" : "absent",
      };
    }
    // A lost response or crashed issuer may already have sent the effect. Never reclaim on a clock.
    if (row.status === "claimed") return { status: "busy" };
    if (row.status !== "pending") return { status: row.status };
    const update = await tx.run(
      sql`UPDATE polar_admission_effect SET status='claimed',claim_token=${token} WHERE delivery_id=${deliveryId} AND kind=${kind} AND status='pending'`,
    );
    if (update.rowsAffected !== 1) return { status: "busy" };
    return {
      status: "claimed",
      externalId: row.external_id,
      tier: row.tier,
      activeSubscriptionCount: row.active_count,
      businessKey: row.business_key,
    };
  });
}

export async function finishPolarEffect(
  database: LibSQLDatabase,
  scope: PolarScope,
  deliveryId: string,
  kind: PolarExternalEffect,
  token: string,
  settled: Disposition,
) {
  if (
    !settled.evidenceJson ||
    Buffer.byteLength(settled.evidenceJson) > 16384 ||
    evidenceHash(settled.evidenceJson) !== settled.evidenceSha256
  )
    return false;
  try {
    JSON.parse(settled.evidenceJson);
  } catch {
    return false;
  }
  if (
    !token ||
    !/^[0-9a-f]{64}$/u.test(settled.evidenceSha256) ||
    (settled.status === "disabled" && kind !== "conversion")
  )
    return false;
  return database.transaction(async (tx) => {
    if ((await polarFence(tx, scope)).status !== "active") return false;
    const finished =
      await tx.run(sql`UPDATE polar_admission_effect SET status=${settled.status},claim_token=NULL,evidence_sha256=${settled.evidenceSha256},evidence_json=${settled.evidenceJson}
      WHERE delivery_id=${deliveryId} AND kind=${kind} AND status='claimed' AND claim_token=${token}`);
    return finished.rowsAffected === 1;
  });
}
