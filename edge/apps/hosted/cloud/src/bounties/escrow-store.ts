import {
  calculateBountyFees,
  DeliveryMethod,
  deliveryMethodFor,
  DeliveryPreference,
  type EscrowStatus,
  type PayoutStatus,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { BountyProblem } from "./store.ts";

function isRealStripeAccountId(value: string | null): value is string {
  return value !== null && /^acct_[a-zA-Z0-9]+$/u.test(value);
}

function realStripeAccountId(value: string | null): string | null {
  return isRealStripeAccountId(value) ? value : null;
}

function parseOnboardingClaim(value: string | null): {
  readonly token: string;
  readonly expiresAtMs: number;
} | null {
  if (!value) return null;
  const match = /^pending:([^:]+):(\d+)$/u.exec(value);

  if (!match?.[1] || !match[2]) return null;
  const expiresAtMs = Number(match[2]);

  return Number.isSafeInteger(expiresAtMs) ? { token: match[1], expiresAtMs } : null;
}

const PullerAccountRow = Schema.Struct({
  display_name: Schema.String,
  stripe_account_id: Schema.NullOr(Schema.String),
  payout_status: Schema.Literals(["not_started", "pending", "enabled", "restricted"]),
});

const CheckoutBountyRow = Schema.Struct({
  id: Schema.String,
  buyer_user_id: Schema.String,
  status: Schema.Literals(["open", "claimed", "pulled", "shipped", "completed", "cancelled"]),
  escrow_status: Schema.Literals([
    "unfunded",
    "checkout_pending",
    "funded_held",
    "ready_for_payout",
    "payout_released",
    "refunded",
  ]),
  part_name: Schema.String,
  year_min: Schema.Int,
  year_max: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  bounty_cents: Schema.Int,
  shipping_cents: Schema.Int,
  platform_fee_bps: Schema.Int,
  platform_fee_cents: Schema.Int,
  delivery_preference: DeliveryPreference,
  offered_delivery: Schema.NullOr(DeliveryMethod),
});

const FundedRow = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["open", "claimed", "pulled", "shipped", "completed", "cancelled"]),
  escrow_status: Schema.Literals([
    "unfunded",
    "checkout_pending",
    "funded_held",
    "ready_for_payout",
    "payout_released",
    "refunded",
  ]),
  claimed_by_user_id: Schema.NullOr(Schema.String),
  part_name: Schema.String,
  make: Schema.String,
  model: Schema.String,
  bounty_cents: Schema.Int,
  shipping_cents: Schema.Int,
  platform_fee_bps: Schema.Int,
});

const PayoutRow = Schema.Struct({
  id: Schema.String,
  buyer_user_id: Schema.String,
  claimed_by_user_id: Schema.NullOr(Schema.String),
  status: Schema.Literals(["open", "claimed", "pulled", "shipped", "completed", "cancelled"]),
  escrow_status: Schema.Literals([
    "unfunded",
    "checkout_pending",
    "funded_held",
    "ready_for_payout",
    "payout_released",
    "refunded",
  ]),
  part_name: Schema.String,
  bounty_cents: Schema.Int,
  shipping_cents: Schema.Int,
  platform_fee_bps: Schema.Int,
  stripe_payment_intent_id: Schema.NullOr(Schema.String),
  stripe_transfer_id: Schema.NullOr(Schema.String),
  claim_expired: Schema.Boolean,
  puller_stripe_account_id: Schema.NullOr(Schema.String),
});

const RefundRow = Schema.Struct({
  id: Schema.String,
  stripe_payment_intent_id: Schema.String,
});

// A cancelled bounty that holds a payment and is not yet marked refunded still owes the buyer. The
// payment can be recorded while escrow is unfunded or checkout_pending, when the buyer pays after
// cancelling.
const refundOwed = (sql: SqlClient.SqlClient) => sql`(status = 'cancelled'
  AND escrow_status IN ('unfunded', 'checkout_pending', 'funded_held', 'ready_for_payout')
  AND stripe_payment_intent_id IS NOT NULL
  AND stripe_transfer_id IS NULL)`;

// Names one checkout attempt. Anything that changes the row afterwards ends the attempt, so a slow
// caller cannot undo a newer one.
const checkoutAttempt = (sql: SqlClient.SqlClient) =>
  sql`(extract(epoch FROM updated_at) * 1000000)::bigint::text`;

// Unix seconds before any checkout session for the bounty can exist: escrow can only be paid once it is
// claimed. The hour allows for Stripe's clock being behind ours.
const checkoutSince = (sql: SqlClient.SqlClient) =>
  sql`(floor(extract(epoch FROM coalesce(claimed_at, created_at))) - 3600)::integer`;

const PendingCheckoutRow = Schema.Struct({
  id: Schema.String,
  attempt: Schema.String,
  since: Schema.Int,
});

interface PendingCheckout {
  readonly bountyId: string;
  readonly attempt: string;
  readonly since: number;
}

export const readPullerStripeAccount = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PullerAccountRow))(
    yield* sql`SELECT display_name, stripe_account_id, payout_status
      FROM bounties.puller_profile
      WHERE user_id = ${userId}`,
  ).pipe(
    Effect.mapError(() => new BountyProblem({ status: 503, message: "Could not load profile." })),
  );

  if (!row)
    return yield* new BountyProblem({
      status: 400,
      message: "Save your Local Puller Profile first before connecting Stripe Express payouts.",
    });

  return {
    displayName: row.display_name,
    stripeAccountId: realStripeAccountId(row.stripe_account_id),
    payoutStatus: row.payout_status satisfies PayoutStatus,
  };
});

type PullerOnboardingClaim =
  | { readonly kind: "no_profile" }
  | {
      readonly kind: "existing";
      readonly accountId: string;
      readonly displayName: string;
      readonly payoutStatus: PayoutStatus;
    }
  | { readonly kind: "in_progress" }
  | { readonly kind: "claimed"; readonly displayName: string };

export const claimPullerStripeOnboarding = Effect.fnUntraced(function* (
  userId: string,
  claimToken: string,
  leaseMs = 60_000,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PullerAccountRow))(
        yield* sql`SELECT display_name, stripe_account_id, payout_status
          FROM bounties.puller_profile
          WHERE user_id = ${userId}
          FOR UPDATE`,
      ).pipe(
        Effect.mapError(
          () => new BountyProblem({ status: 503, message: "Could not load profile." }),
        ),
      );

      if (!row) return { kind: "no_profile" } satisfies PullerOnboardingClaim;

      if (isRealStripeAccountId(row.stripe_account_id)) {
        return {
          kind: "existing",
          accountId: row.stripe_account_id,
          displayName: row.display_name,
          payoutStatus: row.payout_status satisfies PayoutStatus,
        } satisfies PullerOnboardingClaim;
      }

      const activeClaim = parseOnboardingClaim(row.stripe_account_id);

      if (activeClaim && activeClaim.expiresAtMs > now) {
        return { kind: "in_progress" } satisfies PullerOnboardingClaim;
      }

      const sentinel = `pending:${claimToken}:${now + leaseMs}`;

      yield* sql`UPDATE bounties.puller_profile
        SET stripe_account_id = ${sentinel},
            updated_at = now()
        WHERE user_id = ${userId}`;

      return { kind: "claimed", displayName: row.display_name } satisfies PullerOnboardingClaim;
    }),
  );
});

export const finalizePullerStripeAccount = Effect.fnUntraced(function* (
  userId: string,
  claimToken: string,
  accountId: string,
  payoutStatus: PayoutStatus,
) {
  const sql = yield* SqlClient.SqlClient;

  const updated = yield* sql`UPDATE bounties.puller_profile
    SET stripe_account_id = ${accountId},
        payout_status = ${payoutStatus},
        updated_at = now()
    WHERE user_id = ${userId}
      AND (
        stripe_account_id IS NULL
        OR (
          split_part(stripe_account_id, ':', 1) = 'pending'
          AND split_part(stripe_account_id, ':', 2) = ${claimToken}
        )
      )
    RETURNING stripe_account_id`;

  if (updated.length > 0) return accountId;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PullerAccountRow))(
    yield* sql`SELECT display_name, stripe_account_id, payout_status
      FROM bounties.puller_profile
      WHERE user_id = ${userId}`,
  ).pipe(
    Effect.mapError(
      () => new BountyProblem({ status: 503, message: "Could not save Stripe Connect account." }),
    ),
  );

  if (row && isRealStripeAccountId(row.stripe_account_id)) return row.stripe_account_id;

  return yield* new BountyProblem({
    status: 503,
    message: "Could not save Stripe Connect account.",
  });
});

export const releasePullerStripeOnboardingClaim = Effect.fnUntraced(function* (
  userId: string,
  claimToken: string,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.puller_profile
    SET stripe_account_id = NULL,
        updated_at = now()
    WHERE user_id = ${userId}
      AND split_part(stripe_account_id, ':', 1) = 'pending'
      AND split_part(stripe_account_id, ':', 2) = ${claimToken}`;
});

export const savePullerStripeAccount = Effect.fnUntraced(function* (
  userId: string,
  accountId: string,
  payoutStatus: PayoutStatus,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.puller_profile
    SET stripe_account_id = ${accountId},
        payout_status = ${payoutStatus},
        updated_at = now()
    WHERE user_id = ${userId}`.pipe(
    Effect.mapError(
      () => new BountyProblem({ status: 503, message: "Could not save Stripe Connect account." }),
    ),
  );
});

export const updatePullerPayoutStatusByAccount = Effect.fnUntraced(function* (
  accountId: string,
  payoutStatus: PayoutStatus,
) {
  if (!isRealStripeAccountId(accountId)) return;

  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.puller_profile
    SET payout_status = ${payoutStatus},
        updated_at = now()
    WHERE stripe_account_id = ${accountId}`;
});

export const prepareEscrowCheckout = Effect.fnUntraced(function* (
  userId: string,
  bountyId: string,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(CheckoutBountyRow))(
          yield* sql`SELECT id::text AS id, buyer_user_id, status, escrow_status,
              part_name, year_min, year_max, make, model,
              bounty_cents, shipping_cents, platform_fee_bps, platform_fee_cents,
              delivery_preference,
              (SELECT to_jsonb(o)->>'delivery_method' FROM bounties.offer o
                WHERE o.id = accepted_offer_id) AS offered_delivery
            FROM bounties.bounty
            WHERE id = ${bountyId}::uuid
            FOR UPDATE`,
        ).pipe(
          Effect.mapError(
            () => new BountyProblem({ status: 503, message: "Could not load bounty." }),
          ),
        );

        if (!row) return yield* new BountyProblem({ status: 404, message: "Bounty not found." });

        if (row.buyer_user_id !== userId)
          return yield* new BountyProblem({
            status: 403,
            message: "Only the buyer who posted this bounty can pay for it.",
          });

        if (row.status !== "claimed" && row.status !== "pulled" && row.status !== "shipped")
          return yield* new BountyProblem({
            status: 409,
            message: "Accept a puller offer before you pay.",
          });

        if (row.escrow_status !== "unfunded" && row.escrow_status !== "checkout_pending")
          return yield* new BountyProblem({
            status: 409,
            message: "This bounty has already been paid or closed.",
          });

        const [pending] = yield* Schema.decodeUnknownEffect(
          Schema.NonEmptyArray(PendingCheckoutRow),
        )(
          yield* sql`UPDATE bounties.bounty
            SET escrow_status = 'checkout_pending',
                updated_at = now()
            WHERE id = ${bountyId}::uuid
            RETURNING id::text AS id, ${checkoutAttempt(sql)} AS attempt,
              ${checkoutSince(sql)} AS since`,
        ).pipe(
          Effect.mapError(
            () => new BountyProblem({ status: 503, message: "Could not start the payment." }),
          ),
        );

        const fees = calculateBountyFees(
          row.bounty_cents,
          row.shipping_cents,
          row.platform_fee_bps,
        );

        const years =
          row.year_min === row.year_max ? String(row.year_min) : `${row.year_min}-${row.year_max}`;

        return {
          bountyId: row.id,
          attempt: pending.attempt,
          since: pending.since,
          partName: row.part_name,
          vehicleLabel: `${years} ${row.make} ${row.model}`,
          deliveryMethod: deliveryMethodFor(row.delivery_preference, row.offered_delivery),
          bountyCents: fees.bountyCents,
          shippingCents: fees.shippingCents,
          platformFeeCents: fees.platformFeeCents,
          pullerPayoutCents: fees.pullerPayoutCents,
        };
      }),
    )
    .pipe(
      Effect.catchTag("SqlError", () =>
        Effect.fail(new BountyProblem({ status: 503, message: "Could not start the payment." })),
      ),
    );
});

export const markEscrowFunded = Effect.fnUntraced(function* (
  bountyId: string,
  paymentIntentId: string,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(FundedRow))(
        yield* sql`SELECT id::text AS id, status, escrow_status, claimed_by_user_id,
            part_name, make, model, bounty_cents, shipping_cents, platform_fee_bps
          FROM bounties.bounty
          WHERE id = ${bountyId}::uuid
          FOR UPDATE`,
      );

      if (!row) return null;

      const pullerPayoutCents = calculateBountyFees(
        row.bounty_cents,
        row.shipping_cents,
        row.platform_fee_bps,
      ).pullerPayoutCents;

      if (row.escrow_status !== "unfunded" && row.escrow_status !== "checkout_pending") {
        return {
          newlyFunded: false,
          cancelledNeedsRefund: false,
          claimedByUserId: row.claimed_by_user_id,
          partName: row.part_name,
          make: row.make,
          model: row.model,
          pullerPayoutCents,
        };
      }

      if (row.status === "cancelled") {
        yield* sql`UPDATE bounties.bounty
          SET stripe_payment_intent_id = coalesce(stripe_payment_intent_id, ${paymentIntentId}),
              updated_at = now()
          WHERE id = ${bountyId}::uuid`;

        return {
          newlyFunded: false,
          cancelledNeedsRefund: true,
          claimedByUserId: row.claimed_by_user_id,
          partName: row.part_name,
          make: row.make,
          model: row.model,
          pullerPayoutCents,
        };
      }

      const nextEscrowStatus = row.status === "completed" ? "ready_for_payout" : "funded_held";

      yield* sql`UPDATE bounties.bounty
        SET escrow_status = ${nextEscrowStatus},
            stripe_payment_intent_id = ${paymentIntentId},
            updated_at = now()
        WHERE id = ${bountyId}::uuid`;

      return {
        newlyFunded: true,
        cancelledNeedsRefund: false,
        claimedByUserId: row.claimed_by_user_id,
        partName: row.part_name,
        make: row.make,
        model: row.model,
        pullerPayoutCents,
      };
    }),
  );
});

/** Ends a checkout attempt that left nothing to pay. Does nothing once a newer attempt has started. */
export const abandonCheckout = Effect.fnUntraced(function* (bountyId: string, attempt: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty
    SET escrow_status = 'unfunded',
        updated_at = now()
    WHERE id = ${bountyId}::uuid
      AND escrow_status = 'checkout_pending'
      AND stripe_payment_intent_id IS NULL
      AND ${checkoutAttempt(sql)} = ${attempt}`;
});

/** Returns false when the bounty was cancelled or paid meanwhile, so its session must not be used. */
export const keepCheckoutPending = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const kept = yield* sql`UPDATE bounties.bounty
    SET escrow_status = 'checkout_pending',
        updated_at = now()
    WHERE id = ${bountyId}::uuid
      AND status IN ('claimed', 'pulled', 'shipped')
      AND escrow_status IN ('unfunded', 'checkout_pending')
    RETURNING id`;

  return kept.length > 0;
});

const pendingCheckouts = Effect.fnUntraced(function* (rows: readonly unknown[]) {
  const pending = yield* Schema.decodeUnknownEffect(Schema.Array(PendingCheckoutRow))(rows);

  return pending.map(
    ({ id, attempt, since }) => ({ bountyId: id, attempt, since }) satisfies PendingCheckout,
  );
});

export const readPendingCheckout = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [pending] = yield* pendingCheckouts(
    yield* sql`SELECT id::text AS id, ${checkoutAttempt(sql)} AS attempt,
        ${checkoutSince(sql)} AS since
      FROM bounties.bounty
      WHERE id = ${bountyId}::uuid
        AND escrow_status = 'checkout_pending'
        AND stripe_payment_intent_id IS NULL`,
  );

  return pending ?? null;
});

/** A random batch of checkouts nobody is opening right now, so failing ones cannot hold back the rest. */
export const listStaleCheckouts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* pendingCheckouts(
    yield* sql`SELECT id::text AS id, ${checkoutAttempt(sql)} AS attempt,
        ${checkoutSince(sql)} AS since
      FROM bounties.bounty
      WHERE escrow_status = 'checkout_pending'
        AND stripe_payment_intent_id IS NULL
        AND updated_at < now() - interval '5 minutes'
      ORDER BY random()
      LIMIT 25`,
  );
});

/** Returns false when a payout claim holds the bounty, so its transfer may already have been sent. */
export const markEscrowRefundedByPaymentIntent = Effect.fnUntraced(function* (
  paymentIntentId: string,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty
    SET escrow_status = 'refunded',
        updated_at = now()
    WHERE stripe_payment_intent_id = ${paymentIntentId}
      AND stripe_transfer_id IS NULL
      AND (escrow_status IN ('funded_held', 'ready_for_payout') OR ${refundOwed(sql)})`;

  const claimed = yield* sql`SELECT id FROM bounties.bounty
    WHERE stripe_payment_intent_id = ${paymentIntentId}
      AND escrow_status = 'ready_for_payout'
      AND stripe_transfer_id LIKE 'pending:%'`;

  return claimed.length === 0;
});

export const markEscrowRefundedByBounty = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty
    SET escrow_status = 'refunded',
        updated_at = now()
    WHERE id = ${bountyId}::uuid
      AND stripe_transfer_id IS NULL
      AND (escrow_status IN ('funded_held', 'ready_for_payout') OR ${refundOwed(sql)})`;
});

export const readRefundCandidate = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(RefundRow))(
    yield* sql`SELECT id::text AS id, stripe_payment_intent_id
      FROM bounties.bounty
      WHERE id = ${bountyId}::uuid
        AND stripe_payment_intent_id IS NOT NULL
        AND stripe_transfer_id IS NULL
        AND (escrow_status = 'funded_held' OR ${refundOwed(sql)})`,
  );

  return row ? { bountyId: row.id, paymentIntentId: row.stripe_payment_intent_id } : null;
});

const PaidBountyRow = Schema.Struct({ id: Schema.String, status: Schema.String });

export const readBountyByPayment = Effect.fnUntraced(function* (paymentIntentId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PaidBountyRow))(
    yield* sql`SELECT id::text AS id, status
      FROM bounties.bounty
      WHERE stripe_payment_intent_id = ${paymentIntentId}`,
  );

  return row ? { bountyId: row.id, status: row.status } : null;
});

/**
 * Records that a refund came back, so we hold the payment again: a cancelled bounty owes it, and one in
 * progress still needs it for a later cancel. On a completed bounty a person decided the refund instead
 * of the payout, so its escrow stays closed.
 */
export const reopenReturnedRefund = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty
    SET escrow_status = 'funded_held',
        updated_at = now()
    WHERE id = ${bountyId}::uuid
      AND status <> 'completed'
      AND escrow_status = 'refunded'
      AND stripe_payment_intent_id IS NOT NULL
      AND stripe_transfer_id IS NULL`;
});

/** A random batch, so refunds Stripe keeps refusing cannot hold back the rest. */
export const listOwedRefunds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(RefundRow))(
    yield* sql`SELECT id::text AS id, stripe_payment_intent_id
      FROM bounties.bounty
      WHERE ${refundOwed(sql)}
      ORDER BY random()
      LIMIT 25`,
  );

  return rows.map((row) => ({ bountyId: row.id, paymentIntentId: row.stripe_payment_intent_id }));
});

type PayoutReleaseCandidate =
  | {
      readonly kind: "not_eligible";
      readonly status: 400 | 403 | 404 | 409;
      readonly message: string;
    }
  | { readonly kind: "already_released"; readonly transferId: string }
  | { readonly kind: "in_progress" }
  | { readonly kind: "puller_not_onboarded" }
  | {
      readonly kind: "ready";
      readonly bountyId: string;
      readonly destinationAccountId: string;
      readonly amountCents: number;
      readonly paymentIntentId: string;
      readonly pullerUserId: string;
      readonly partName: string;
      /** An earlier release left its claim here without learning whether its transfer was made. */
      readonly tookOverClaim: boolean;
    };

function classifyPayoutRow(
  row: typeof PayoutRow.Type | undefined,
  requesterUserId: string | null,
): PayoutReleaseCandidate {
  if (!row)
    return {
      kind: "not_eligible",
      status: 404,
      message: "Bounty not found.",
    };

  if (
    requesterUserId !== null &&
    requesterUserId !== row.claimed_by_user_id &&
    requesterUserId !== row.buyer_user_id
  )
    return {
      kind: "not_eligible",
      status: 403,
      message: "Only the assigned puller or buyer can trigger payout release.",
    };

  if (row.stripe_transfer_id && (row.escrow_status satisfies EscrowStatus) === "payout_released")
    return {
      kind: "already_released",
      transferId: row.stripe_transfer_id,
    };

  if (row.stripe_transfer_id?.startsWith("pending:") && !row.claim_expired)
    return {
      kind: "in_progress",
    };

  if (row.status !== "completed" || row.escrow_status !== "ready_for_payout")
    return {
      kind: "not_eligible",
      status: 409,
      message: "Payout can only be released after the buyer confirms delivery on a funded bounty.",
    };

  if (!row.claimed_by_user_id || !row.stripe_payment_intent_id)
    return {
      kind: "not_eligible",
      status: 409,
      message: "This bounty does not have a funded Stripe payment intent to release.",
    };

  // The saved payout status may be old, so whoever sends the payout asks Stripe for it.
  const destinationAccountId = realStripeAccountId(row.puller_stripe_account_id);

  if (!destinationAccountId) return { kind: "puller_not_onboarded" };

  const fees = calculateBountyFees(row.bounty_cents, row.shipping_cents, row.platform_fee_bps);

  return {
    kind: "ready",
    bountyId: row.id,
    destinationAccountId,
    amountCents: fees.pullerPayoutCents,
    paymentIntentId: row.stripe_payment_intent_id,
    pullerUserId: row.claimed_by_user_id,
    partName: row.part_name,
    tookOverClaim: row.stripe_transfer_id !== null,
  };
}

// Claiming is the last write to the row until the payout is recorded or the claim is given up, so
// updated_at is when it was claimed. A release makes a few Stripe calls of at most 8 seconds each, so
// after 5 minutes nobody is still working on it. Whoever takes the claim over must look for an
// existing transfer first.
const claimExpired = (sql: SqlClient.SqlClient) =>
  sql`(b.updated_at < now() - interval '5 minutes')`;

export const readPayoutReleaseCandidate = Effect.fnUntraced(function* (
  bountyId: string,
  requesterUserId: string | null,
) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PayoutRow))(
    yield* sql`SELECT
        b.id::text AS id,
        b.buyer_user_id,
        b.claimed_by_user_id,
        b.status,
        b.escrow_status,
        b.part_name,
        b.bounty_cents,
        b.shipping_cents,
        b.platform_fee_bps,
        b.stripe_payment_intent_id,
        b.stripe_transfer_id,
        ${claimExpired(sql)} AS claim_expired,
        p.stripe_account_id AS puller_stripe_account_id
      FROM bounties.bounty b
      LEFT JOIN bounties.puller_profile p ON p.user_id = b.claimed_by_user_id
      WHERE b.id = ${bountyId}::uuid`,
  );

  return classifyPayoutRow(row, requesterUserId);
});

export const claimPayoutRelease = Effect.fnUntraced(function* (
  bountyId: string,
  requesterUserId: string | null,
  claimToken: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const sentinel = `pending:${claimToken}`;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PayoutRow))(
        yield* sql`SELECT
            b.id::text AS id,
            b.buyer_user_id,
            b.claimed_by_user_id,
            b.status,
            b.escrow_status,
            b.part_name,
            b.bounty_cents,
            b.shipping_cents,
            b.platform_fee_bps,
            b.stripe_payment_intent_id,
            b.stripe_transfer_id,
            ${claimExpired(sql)} AS claim_expired,
            p.stripe_account_id AS puller_stripe_account_id
          FROM bounties.bounty b
          LEFT JOIN bounties.puller_profile p ON p.user_id = b.claimed_by_user_id
          WHERE b.id = ${bountyId}::uuid
          FOR UPDATE OF b`,
      );

      const candidate = classifyPayoutRow(row, requesterUserId);

      if (candidate.kind !== "ready") return candidate;

      const updated = yield* sql`UPDATE bounties.bounty
        SET stripe_transfer_id = ${sentinel},
            updated_at = now()
        WHERE id = ${bountyId}::uuid
          AND status = 'completed'
          AND escrow_status = 'ready_for_payout'
          AND stripe_transfer_id IS NOT DISTINCT FROM ${row?.stripe_transfer_id ?? null}
        RETURNING id`;

      if (updated.length === 0) return { kind: "in_progress" } satisfies PayoutReleaseCandidate;

      return candidate;
    }),
  );
});

export const releasePayoutClaim = Effect.fnUntraced(function* (
  bountyId: string,
  claimToken: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const sentinel = `pending:${claimToken}`;

  yield* sql`UPDATE bounties.bounty
    SET stripe_transfer_id = NULL,
        updated_at = now()
    WHERE id = ${bountyId}::uuid
      AND escrow_status = 'ready_for_payout'
      AND stripe_transfer_id = ${sentinel}`;
});

export const recordPayoutReleased = Effect.fnUntraced(function* (
  bountyId: string,
  transferId: string,
  claimToken?: string,
) {
  const sql = yield* SqlClient.SqlClient;

  if (claimToken !== undefined) {
    const sentinel = `pending:${claimToken}`;

    yield* sql`UPDATE bounties.bounty
      SET escrow_status = 'payout_released',
          stripe_transfer_id = ${transferId},
          updated_at = now()
      WHERE id = ${bountyId}::uuid
        AND escrow_status = 'ready_for_payout'
        AND stripe_transfer_id = ${sentinel}`;

    return;
  }

  yield* sql`UPDATE bounties.bounty
    SET escrow_status = 'payout_released',
        stripe_transfer_id = ${transferId},
        updated_at = now()
    WHERE id = ${bountyId}::uuid
      AND escrow_status = 'ready_for_payout'
      AND stripe_transfer_id IS NULL`;
});
