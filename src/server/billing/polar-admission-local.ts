import { sql } from "drizzle-orm";
import {
  evidenceHash,
  type AdmissionTransaction,
  type PolarEvent,
} from "./polar-admission-event";
import { oneRow } from "./polar-admission-event";
import type { PlanTier } from "~/lib/plans";

export class PolarAdmissionConflict extends Error {}

export async function applyPolarLocal(
  tx: AdmissionTransaction,
  event: PolarEvent,
  tier: PlanTier,
) {
  let kind: "checkout_completion" | "disable_alerts";
  let changed: number[];
  if (event.type === "subscription.created") {
    kind = "checkout_completion";
    // A subscription may originate outside a checkout. It must never complete another owner's checkout.
    const binding =
      event.checkoutId === null
        ? null
        : await oneRow<{ user_id: string }>(
            tx,
            sql`SELECT user_id FROM polar_admission_checkout WHERE checkout_id=${event.checkoutId}`,
          );
    if (binding && binding.user_id !== event.externalId)
      throw new PolarAdmissionConflict();
    const current = await oneRow<{ state: string; checkout_id: string | null }>(
      tx,
      sql`SELECT b.state,c.checkout_id FROM billing_operation b LEFT JOIN polar_admission_checkout c ON c.user_id=b.user_id WHERE b.user_id=${event.externalId}`,
    );
    changed = [0];
    if (
      current &&
      ["checkout_claimed", "checkout_open"].includes(current.state)
    ) {
      if (event.checkoutId === null || current.checkout_id !== event.checkoutId)
        throw new PolarAdmissionConflict();
      const completed = await tx.run(
        sql`UPDATE billing_operation SET state=CASE WHEN state='checkout_claimed' THEN 'checkout_completed_claimed' ELSE 'checkout_completed' END WHERE user_id=${event.externalId} AND state=${current.state}`,
      );
      if (completed.rowsAffected !== 1) throw new PolarAdmissionConflict();
      await tx.run(
        sql`DELETE FROM polar_admission_checkout WHERE user_id=${event.externalId}`,
      );
      changed = [1];
    }
  } else {
    if (tier === "full") return;
    kind = "disable_alerts";
    const inFlight = await oneRow<{ id: string }>(
      tx,
      sql`SELECT id FROM search_notification_intent WHERE user_id=${event.externalId} AND delivered_at IS NULL AND cancelled_at IS NULL AND (status!='pending' OR attempts>0 OR claim_token IS NOT NULL) LIMIT 1`,
    );
    if (inFlight) throw new PolarAdmissionConflict();
    const changedAt = Date.now();
    const prefs = await tx.run(
      sql`UPDATE saved_search SET email_alerts_enabled=0,discord_alerts_enabled=0,email_config_version=email_config_version+1,discord_config_version=discord_config_version+1,updated_at=${changedAt} WHERE user_id=${event.externalId}`,
    );
    const cancels = await tx.run(
      sql`UPDATE search_notification_intent SET status='cancelled',cancelled_at=${changedAt},claim_token=NULL,last_error='alert_entitlement_ended' WHERE user_id=${event.externalId} AND delivered_at IS NULL AND cancelled_at IS NULL`,
    );
    changed = [prefs.rowsAffected, cancels.rowsAffected];
  }
  const facts = JSON.stringify([event.digest, kind, ...changed]);
  const proof = evidenceHash(facts);
  await tx.run(
    sql`INSERT INTO polar_admission_effect(delivery_id,kind,status,evidence_sha256,evidence_json) VALUES (${event.deliveryId},${kind},'confirmed',${proof},${facts})`,
  );
}
