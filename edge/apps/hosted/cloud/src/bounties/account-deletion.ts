import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const OwnBounties = Schema.Array(
  Schema.Struct({
    part_name: Schema.String,
    is_buyer: Schema.Boolean,
    escrow_status: Schema.Literals([
      "unfunded",
      "checkout_pending",
      "funded_held",
      "ready_for_payout",
      "payout_released",
      "refunded",
    ]),
  }),
);

/** Why the user's bounties must outlive their account, or null when no money is involved.
 * Every bounty is locked, settled or not, so a checkout or payment that starts during
 * the deletion waits for it. A cancelled bounty can still be paid until its checkout expires. */
export const lockUnsettledBounty = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const bounties = yield* Schema.decodeUnknownEffect(OwnBounties)(
    yield* sql`SELECT part_name, escrow_status, buyer_user_id = ${userId} AS is_buyer
      FROM bounties.bounty
      WHERE buyer_user_id = ${userId} OR claimed_by_user_id = ${userId}
      ORDER BY id FOR UPDATE`,
  );

  // Accepting an offer locks it, then waits for its puller's account. Without this lock,
  // the final delete could deadlock with that after billing has stopped.
  yield* sql`SELECT id FROM bounties.offer WHERE puller_user_id = ${userId} ORDER BY id FOR UPDATE`;

  const unsettled = bounties.find(
    ({ escrow_status: escrow }) =>
      escrow === "checkout_pending" || escrow === "funded_held" || escrow === "ready_for_payout",
  );

  if (!unsettled) return null;

  if (!unsettled.is_buyer)
    return `You are the puller on the “${unsettled.part_name}” bounty and its payment is not settled. Finish the delivery and release your payout, or contact support to leave the bounty.`;

  if (unsettled.escrow_status === "checkout_pending")
    return `A payment for your “${unsettled.part_name}” bounty can still go through. Try again once its checkout expires, within 24 hours, or contact support.`;

  return `The payment for your “${unsettled.part_name}” bounty is not settled. Confirm delivery once the part arrives, or contact support to cancel the bounty for a refund.`;
});

/** Puts the user's unpaid claims back on the board. A bounty left claimed by nobody could
 * still be paid for. Call it after `lockUnsettledBounty`, which holds the row locks. */
export const reopenUnpaidClaims = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty
    SET status = 'open', claimed_by_user_id = NULL, claimed_by_name = NULL, claimed_at = NULL,
        accepted_offer_id = NULL, proof_photo_url = NULL, proof_notes = NULL, pulled_at = NULL,
        updated_at = now()
    WHERE claimed_by_user_id = ${userId} AND status IN ('claimed', 'pulled')
      AND escrow_status = 'unfunded'`;
});
