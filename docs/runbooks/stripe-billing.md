# Stripe billing on Cloudflare

The Account Worker handles checkout, subscription reads, the portal and webhook verification. Marketing forwards requests. Postgres stores a customer binding before checkout and a subscription snapshot for search, saved searches and alert delivery. The signed-in return and verified webhooks both fetch current subscriptions from Stripe. Event payloads never grant access.

## Before enabling sales

1. Apply the edge Postgres migrations through `48_stripe_billing` before deploying the Workers. Verify Account can read and write `billing.stripe_customer`, read `auth` and update alert preferences and pending intents. The alert sender needs read access to the new table.
2. Release Account, the alert sender, Dashboard and Marketing together with the updated assets and terms. Leave `JUNKYARD_STRIPE_BILLING` unset for a Polar-only rollout. Keep the Polar catalog, API token and webhook in place. The token must allow customer, subscription and checkout reads and portal creation.
3. Set up four recurring USD prices in Stripe. Lite costs $3 monthly or $30 annually. Full costs $7 monthly or $60 annually. Use fixed per-unit prices with exclusive tax, one licensed unit and no quantity transformation. The Worker verifies the selected price before creating a customer or checkout. Verify each product tax code. Configure Stripe Tax and review registrations, returns, remittance, customer support, disputes and refunds with whisp labs LLC as seller. Confirm the updated terms and privacy policy before publishing.
4. Enable cards and [limit customers to one subscription](https://docs.stripe.com/payments/checkout/limit-subscriptions). Create a dedicated hosted customer portal configuration for cancellation at period end, payment updates and plan changes limited to the four prices. Save its `bpc_` ID. Keep Stripe's default hosted checkout and portal domains.
5. Create a snapshot event destination at `https://junkyardindex.com/api/webhooks/stripe` for this account. Use API version `2026-11-18.endive`. Subscribe to `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid` and `invoice.payment_failed`. Monitor failed deliveries and redeliver after resolving errors.

## Activation and rollback

Bind `JUNKYARD_STRIPE_BILLING` as a single redacted JSON secret through the Account Worker deployment. It contains `secretKey`, `webhookSecret`, `portalConfiguration` (the dedicated portal ID), a boolean `checkout` and an object `prices` with `liteMonthly`, `liteAnnual`, `fullMonthly` and `fullAnnual` Stripe price IDs. The API key needs customer creation, price and subscription reads, Checkout Sessions and Billing Portal Sessions. Use the signing secret for this specific endpoint. Keep secrets out of the repository and client bundles.

Set `checkout` to false first. This pauses new sales while leaving portals and synchronization on. Production writes require a live key. Use isolated test credentials and a separate database for test-mode API checks. Never point a test checkout at production.

Stripe's temporary sandboxes can verify products, prices, portal sessions and subscription events. They restrict access to Stripe Tax settings. Claim the sandbox, configure its head office and add the relevant test registrations before verifying the subtotal, tax and total at Checkout. Verify live tax settings separately. Keep automatic tax enabled in the application. Checkout fails if the tax setup is incomplete.

Check that a Polar subscriber still gets the correct tier and portal. Drain open and confirmed Polar checkouts. Then set `checkout` to true to direct new purchases to Stripe. An account without a Stripe binding must pass a live Polar check for subscriptions and unfinished checkouts first. Existing Polar renewals stay on Polar. A Stripe customer can retry the same plan for one hour. Changing plans during that window requires waiting for expiry.

To pause sales again, set `checkout` to false. Already issued checkout URLs can still complete until expiry. Keep the Stripe binding, credentials, webhook, prices and compatible Workers in place once customers exist. Rolling back to Polar-only code would lose visibility into Stripe renewals. Before deleting a bound account, reconcile open sessions and stop renewable subscriptions. A foreign key prevents silently orphaning Stripe billing.

## Verification

Run `bun install --frozen-lockfile` and `bun run check` from `edge/`. Run `bun run check:account-worker` from `edge/apps/hosted/cloud/` with Postgres tools on PATH. Verify the four prices, checkout return before webhook delivery, repeated event delivery, portal access, failed payment, cancellation at period end, Full alert eligibility and downgrade. A failed sync returns a retryable error and preserves the last snapshot. An expired paid period requires fresh confirmation.
