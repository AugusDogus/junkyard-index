# Puller payouts compliance and support

Parts-puller bounties run on Cloudflare (`Account` and `Marketing` Workers) using Postgres (`bounties.puller_profile`, `bounties.bounty`, `bounties.offer`) and Stripe Connect Express. Pullers receive payouts through US individual Express accounts (`business_profile[product_description] = "Salvage yard automotive parts pulling services"` with `transfers` requested). Buyers pay card-only Checkout sessions into platform escrow (`transfer_group = bounty_<bountyId>`), and Junkyard Index transfers net funds (85% of the bounty plus 100% of shipping) after delivery confirmation.

## Prohibited and restricted business check at puller signup

Confirm that every puller is operating within lawful used auto-parts pulling from self-service salvage yards and does not fall under Stripe's prohibited or restricted business categories (for example, unlawful or stolen goods, weapons, non-automotive services, or unrelated money movement).

Review these fields and activity signals before or after Connect creation:

- `bounties.puller_profile`: `display_name`, `home_zip`, `metro_area`, `state_abbr`, `frequent_yards` (verify the named yards are real salvage yards in that area), `can_ship`, and `specialties`.
- `auth."user"` and `auth.account`: account age and email address (`auth."user"`), plus linked sign-in identities (`auth.account`).
- `bounties.offer`, `bounties.bounty`, and Stripe: offered `yard_name`, offer `message`, `offer_cents` / `shipping_cents`, uploaded `proof_photo_url` images, shipping carrier / tracking numbers, prior cancellations (`bounties.bounty`), and payment disputes (in Stripe).

When to decline onboarding or escalate offboarding:

- **No in-product puller pause or ban control exists.** Deleting `bounties.puller_profile` alone does not block a user: `submit_offer` does not require a puller profile, saving the profile form recreates the row, and leaving `unfunded` claims open still lets buyers pay into a held state.
- Before Connect creation (`payout_status = 'not_started'`, no `acct_` ID): if profile text, yards, or offers point to a prohibited category, fake salvage yards, or non-automotive activity, do not encourage Stripe onboarding. Handle pending offers and reopen unpaid (`unfunded`) claims before removing `bounties.puller_profile`, and escalate actual account blocking or suspension to Front Office / owner.
- After Connect creation (`stripe_account_id` starts with `acct_`): hold any manual payout intervention, leave Stripe's compliance checks intact, and escalate to Front Office / owner to reject or offboard the account if confirmed out of policy. While Stripe still reports `enabled`, no separate policy freeze blocks automatic payouts on `confirm_delivery`.

## Payment and payout support ownership

Owner and Back Office support correspondence runs through `augie@junkyardindex.com`, while in-app payout-blocked copy (`service.ts`) directs users to `support@junkyardindex.com`. Both addresses are watched by the owner/Back Office mail watch.

- **Back Office:** triages database state, Stripe Connect account state, webhook delivery, and escrow/transfer status, then drafts the reply.
- **Front Office / owner:** approves and sends all external messages to pullers and buyers.

Check these four items before drafting any reply:

1. **Puller profile in Postgres (`bounties.puller_profile`):** `stripe_account_id`, `payout_status` (`not_started`, `pending`, `enabled`, `restricted`), and `updated_at`. Check for a real `acct_` prefix rather than mere non-null: `pending:<token>:<expiresAtMs>` is a transient onboarding claim placeholder, not a connected account ID.
2. **Stripe Connect account (`acct_...`):** `details_submitted`, `charges_enabled`, `payouts_enabled`, `capabilities.transfers`, `requirements.currently_due`, `requirements.past_due`, and `requirements.disabled_reason`.
3. **Connect webhook delivery:** confirm `account.updated` deliveries succeed on Connect webhook endpoint `we_1Us0p0Gb08kcfnaY6FCRfLI5` (`POST https://junkyardindex.com/api/webhooks/stripe-connect`), signed with `JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET` (API version `2026-11-18.endive`).
4. **Escrow and transfer state (`bounties.bounty` and Stripe):** `status`, `escrow_status` (`unfunded`, `checkout_pending`, `funded_held`, `ready_for_payout`, `payout_released`, `refunded`), `stripe_payment_intent_id`, `stripe_transfer_id`, and the corresponding PaymentIntent, Charge, and Transfer (`transfer_group = bounty_<bountyId>`) in Stripe. Check for a real `tr_` prefix (with `escrow_status = 'payout_released'`) rather than mere non-null: `pending:<token>` is a transient payout-release lock, not a completed transfer.

Common puller questions:

- **Onboarding link expired or retry needed:** have the puller return to `/bounties` and click the Stripe payout setup button (`POST /api/bounties/connect/onboard`). The Worker reuses the saved `acct_` `stripe_account_id` (or matches `metadata[jyi_user_id]` in Stripe) and issues a fresh hosted `account_links` URL. Revisiting `/bounties` while `pending` or `restricted` automatically runs `POST /api/bounties/connect/sync` in the puller's signed-in session.
- **Bank and payout timing:** transfers (`tr_...`) are sent automatically when the buyer confirms delivery (`confirm_delivery`), or on demand when the signed-in puller or buyer triggers payout release (`POST /api/bounties/escrow/release`). Once transferred to the puller's Express account, Stripe pays out to their linked bank account on Stripe's standard US Express schedule (typically 2 business days; first payouts can take longer while Stripe verifies the bank account).
- **Identity verification steps:** all KYC, SSN/TIN, ID upload, and bank entry happen directly on Stripe's hosted Express flow (`connect.stripe.com`). Never ask a puller to email IDs, SSNs, or bank routing numbers to Junkyard Index.

## Handling a Stripe-flagged or restricted account

Stripe sets `requirements.disabled_reason` when an Express account needs attention or is restricted. In `derivePayoutStatus`, any non-null `disabled_reason` after `details_submitted = true` maps to `payout_status = 'restricted'`; before submission it stays `pending`.

If Stripe flags, restricts, or pauses a puller's Connect account:

1. **Inspect Stripe and DB state:** check `requirements.currently_due`, `requirements.past_due`, `requirements.disabled_reason`, `charges_enabled`, `payouts_enabled`, `capabilities.transfers`, and `details_submitted` in Stripe. Confirm `bounties.puller_profile.payout_status` matches (updated by `account.updated` on `we_1Us0p0Gb08kcfnaY6FCRfLI5`, or when the puller opens `/bounties`). Do not call `POST /api/bounties/connect/sync` or `POST /api/bounties/escrow/release` from Back Office: both endpoints require a signed-in user session (the puller for sync; that bounty's puller or buyer for release) and return HTTP 401 or 403 to anyone else.
2. **Understand automatic payout blocking:** do not send manual transfers or work around Stripe's block. Automated payout release (`executePayoutTransfer`) re-checks live Stripe account status before every transfer (`requirePayoutAccount`), but the block depends only on Stripe's account status (plus disputed or refunded charge checks): no separate policy freeze exists when Stripe reports `enabled`, so `confirm_delivery` will still trigger an automatic payout unless Stripe restricts the account. When Stripe reports `restricted` or `pending`, `confirm_delivery` swallows the payout error (the buyer sees success while money stays held at `escrow_status = 'ready_for_payout'` with no `tr_` `stripe_transfer_id`); only `POST /api/bounties/escrow/release` returns HTTP 409 (including 409 "already in progress" while a concurrent payout claim holds the `pending:<token>` row lock).
3. **Escalate to Front Office / owner immediately:** share the puller `user_id`, `stripe_account_id`, affected bounty IDs and escrow amounts, Stripe `disabled_reason` and `requirements.currently_due`, and a proposed puller outreach draft for owner approval.
4. **Never bypass Stripe verification:** do not switch the puller to another payout rail, create a second Connect account, or collect identity documents over email. Direct the puller to resume Stripe setup from `/bounties` (`POST /api/bounties/connect/onboard`) so they can submit what Stripe requests.
5. **Re-verify and recover once cleared:** confirm in Stripe that `requirements.disabled_reason` is empty, `payouts_enabled = true`, and `capabilities.transfers = active`. Once Stripe clears the account, have the puller open `/bounties` (which automatically syncs their Connect status when `pending` or `restricted`) and trigger payout release there, or have that bounty's puller or buyer trigger release in their signed-in session.
6. **Offboard if permanently rejected:** if Stripe permanently rejects the account (for example, a `rejected.*` `disabled_reason`) or confirms a prohibited business violation, reject or close the connected account in Stripe and settle any active bounties. Refunding in Stripe sets `escrow_status = 'refunded'` without changing the bounty's `status` (only the buyer can cancel, and not once a paid part is pulled). Before removing `bounties.puller_profile`, verify no unsettled escrow rows remain (`checkout_pending`, `funded_held`, and `ready_for_payout` block account deletion in `lockUnsettledBounty`), handle pending offers, and reopen unpaid (`unfunded`) claims so buyers cannot pay into a held state. Because no puller pause or ban control exists and deleting `bounties.puller_profile` alone does not block `submit_offer` or profile recreation, escalate actual account blocking or suspension to Front Office / owner.

## Post-change live payout verification

Before deploying changes to `edge/apps/hosted/cloud/src/bounties/`, run the test-mode verifier (`edge/apps/hosted/cloud/scripts/verify-bounty-stripe-connect.ts` with `STRIPE_TEST_SECRET_KEY`; it refuses live keys and deletes its sandbox account).

After deploying any change to payout or Stripe Connect code to production, run the live smoke check using the dedicated QA account (`~/.cache/junkyard-index/day-one/payout-smoke.ts`). Smoke runs share this single QA account (run one at a time), and Stripe account-creation idempotency keys (`jyi-bounty-acct:<userId>`) are scoped per user so a second run within ~24h may replay the deleted test account.

```sh
# 1. Run the live onboarding smoke check (creates a temporary QA puller profile and Express account)
bun ~/.cache/junkyard-index/day-one/payout-smoke.ts

# 2. Delete the temporary Stripe Connect Express account (acct_...) printed above in Stripe

# 3. Remove the temporary QA puller profile from Postgres
bun ~/.cache/junkyard-index/day-one/payout-smoke.ts clean
```

Confirm step 1 returns HTTP 200 from `/api/bounties/connect/onboard`, redirects to `connect.stripe.com`, and records an `acct_...` `stripe_account_id` with `payout_status = pending`, and confirm step 3 prints `removed profiles 1 left 0`.

## Problems, disputes and stalled deals

While a payment is held, the buyer and the puller can each tell us that something is wrong. Each report is saved in `bounties.problem`, emailed to `CONTACT_EMAIL` with the reporter as the reply address, and sent as a `bounty.event`. The email never includes the buyer's address or phone number. The other person is not told.

| `action` in `bounty.event` | Meaning |
|---|---|
| `problem_<reason>` | The buyer or puller reported a problem. |
| `problem_payment_disputed` | The buyer's bank disputed the payment and took the money back until it decides. The delivery details are closed for both. Answer it in Stripe. |
| `problem_payment_inquiry` | The buyer's bank only asks about the payment. No money has been taken. The delivery details are closed for both. Answer it in Stripe. If it becomes a dispute, `problem_payment_disputed` follows. |
| `stalled_paid` | Paid for 7 days without a photo of the part. |
| `stalled_pulled` | Pulled for 10 days without tracking, or without the buyer confirming a pickup. |
| `stalled_shipped` | Shipped for 10 days without the buyer confirming. |

The hourly job in the `Account` Worker sends an email again until it gets through (`notified_at` is null). Back Office is alerted only the first time. Stalled deals alert once for each step (`bounties.stall_alert`). Nothing pays out, refunds or writes to the buyer or puller by itself.

Only the buyer's open report keeps the delivery details visible past the usual 30 days. Once a report is settled, close it:

```sql
UPDATE bounties.problem SET resolved_at = now() WHERE bounty_id = '<bounty id>' AND source <> 'dispute' AND resolved_at IS NULL;
```

Close a dispute the same way with `source = 'dispute'`, but only once Stripe shows it as won, or the bank's question as closed. That lets the puller release the payout. The delivery details stay closed after any dispute, also a won one. If the part was not shipped yet, support asks the buyer first whether we may give the puller their address again. Only after they agree, open the payment in Stripe, copy the shipping address, and email it to the accepted puller. The payout checks Stripe itself: it goes out only when every dispute is `won` or `warning_closed`. Leave a lost dispute open.

Disputes need `charge.dispute.created` and `charge.dispute.funds_withdrawn` on the platform webhook endpoint (not the Connect one). A bank's question that becomes a dispute sends only the second. The readiness check looks for both twice a day and sends `bounty.connect_unready` when one is missing. No deploy waits for that check.
