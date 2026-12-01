# Polar account and webhook handoff

Polar owns customers, subscriptions and checkout sessions throughout the migration. The stable customer external ID is the Better Auth user ID. Keep the four checkout product IDs and the historical Full product. A customer with any unrecognized active product requires reconciliation. Full wins when the customer also holds Lite. Only Full grants email and Discord alerts. Discord delivery additionally requires the linked Discord ID and verified application installation already copied with the user.

## Parallel run

Vercel owns signups, checkout creation, portal sessions, Discord verification, paid notifications and the registered Polar webhook. Its protected checkout records the current terms, serializes checkout and deletion claims, checks every charge-capable application subscription, reuses a matching open checkout and blocks pending or uncertain creation. The customer portal takes its external ID from the signed session. Discord verification records installation after a successful test DM.

The optional candidate endpoint is `POST /internal/polar/shadow` on the oracle-authenticated API Worker. Its sandbox signer is `PARALLEL_POLAR_SANDBOX_WEBHOOK_SECRET`. An accepted test delivery can change sandbox entitlement rows and append test effect intents. It has no external dispatcher. Checkout and portal remain on the existing billing owner. Keep the signed live webhook URL on Vercel until the ownership gate passes.

## Fenced copy

Reread the rewrite plan. Fence both applications' account, checkout, alert and delivery writers. Drain checkout creation and deletion, record the old webhook backlog and settle uncertain sends. Make a verified, immutable SQLite backup. Keep the original file, the transfer archives and their keys private. Capture twice under the same fence because Polar can change independently of the application.

Run these commands from the repository root. The capture uses the project's configured product IDs, the Polar access token and GET requests to the selected Polar API. A live observation uses the read-only Turso user ID cursor. Fenced capture reads the local backup and refuses active journals or changing bytes. Choose a new output path in a mode-0700 directory.

```sh
umask 077
bun run --cwd edge/packages/oracles capture:polar production --observe-turso "$observation"
bun run --cwd edge/packages/oracles capture:polar production "$sealed_sqlite" "$fenced_receipt"
bun run --cwd edge/packages/oracles verify:polar-fence "$fenced_receipt"
```

Check all five products, exact account and customer IDs, the complete subscription census, active membership and zero outstanding application checkouts. A terminal subscription with a missing external ID remains private unbound history. It must agree with the by-ID customer read, the subscribed product and organization, zero open checkouts and the absence of any active or charge-capable subscription for that customer. An independently confirmed deleted customer may return Polar's typed missing-resource response. Never associate that history with a user by email or name.

Apply reviewed migrations 21, 24, 27 and 28. Import Better Auth, alerts and checkout operations from the identical sealed backup before seeding production entitlements. Expired local checkout rows still need a fence-scoped Polar readback. The separate billing-operation transfer verifies the original row contents and preserves expiration milliseconds.

```sh
bun run --cwd edge/packages/oracles import:polar "$fenced_receipt"
```

Set `POLAR_HANDOFF_ORGANIZATION_ID` to the project organization and load the identical product catalog before import. The importer checks the backup fingerprint, complete destination user roster and all three rollback generations, then reads back accounts, products, subscription identities, statuses and retained unbound customer records in one transaction. The returned content SHA-256 must match the independent source receipt. Observations cannot seed. Identical pre-event retries require the same generation and unchanged data.

## Signed delivery replay

An approved body carries the event timestamp that orders customer state. The signature timestamp establishes the five-minute delivery acceptance window. Polar must deliver old events with fresh signatures. Keep the original body bytes and the three Standard Webhooks headers in a private envelope. Its JSON fields are `headers` and `bodyBase64`. Pass the actual environment-specific signing secret separately.

```sh
bun run --cwd edge/apps/hosted/cloud replay:polar "$signed_envelope"
```

This offline production replay requires `POLAR_FENCED_REPLAY_SIGNER` and the private migration connection. Recheck writer ownership first. The Worker has no live replay route. Postgres serializes deliveries and commits their receipts and mutation intents with the resulting database changes. A duplicate ID with different signed bytes fails. Multiple deliveries for the same creation cannot complete another checkout. A live checkout owner must record the Polar checkout ID on its current local operation before any replay can complete it. Every operation update clears that binding. New customers require independently verified external-ID registration before replay.

A downgrade disables both alert channels, increments both configuration versions and cancels open intents. A pending or uncertain delivery must settle first. Restoring Full preserves the buyer's current channel choices. The auth, alert and checkout journals supply the rows needed for SQLite recovery. The candidate records PostHog and optional Google Ads intents for independent settlement. A database intent alone proves no external delivery.

Events before or within the production census interval require independent legacy completion evidence. Equal-time conflicting state, unknown products, unexpected customer mappings and delayed downgrades that could cross a later Full grant require reconciliation. Keep the endpoint on the existing owner when a gate fails.

## Rollback

Freeze both writers and the external effect dispatchers. Preserve Postgres, its event and effect ledgers, the original source backup and every reconciliation receipt. Reconcile current Polar membership against the final candidate account roster and compare the complete recovered SQLite image. Use the combined billing, alert and auth replay described in the billing-operation transfer runbook. [Billing operation transfer](billing-operation-transfer.md) Verify the remote Turso readback before transferring writes.

Run the rollback redelivery admission judge on signed deliveries. Keep the single ingress owner until the legacy handler consults the same receipts atomically with its own replay claims. Verify unfinished conversions, PostHog events and pending notifications with their respective providers. An ambiguous external send holds redelivery. Keep the seven-day rollback database and receipts available. [Rollback redelivery](polar-redelivery.md)

## Verification

Run `bun run --cwd edge/apps/hosted/cloud check:polar-handoff` with PostgreSQL server binaries available. The disposable Unix-socket cluster exercises migration retry, stable readback, ten concurrent deliveries, legacy products, stale and equal-time events, duplicate IDs, cross-owner conflicts, checkout correlation, alert cancellation and rollback journals. Run the separate redelivery rehearsal before switching webhook ownership. The live checkout, portal, Discord DM and production webhook ownership gates require their own end-to-end evidence.
