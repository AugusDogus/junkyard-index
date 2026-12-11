# Billing operation handoff

Turso stores one billing operation per account. Better Auth stores the Discord ID, installation flag, OAuth link and checkout terms. Polar owns customers, checkouts and subscriptions. Preserve each external customer ID byte for byte. A local billing row alone cannot establish paid access or a successful charge.

Fence both applications' account, billing and alert writers. Keep Polar on the single designated receiver during the transition. Reconcile in-flight checkout creation, account deletion, webhook deliveries and external effects. Production also uses checkout_open to hold a checkout whose creation result is unknown. Expiry alone cannot establish its outcome.

## Copy

1. Capture and import auth and alerts from the same verified SQLite backup. Apply reviewed Postgres migration 28. [Auth handoff](auth-transfer.md) and [alert handoff](alert-state-transfer.md)
2. Record the UTC writer fence time in `BILLING_WRITERS_FENCED_AT` using ISO format with milliseconds. Pin `BILLING_POLAR_ENVIRONMENT` and `BILLING_POLAR_ORGANIZATION_ID` to the billing environment and organization for this handoff. Load its configured app product IDs. Set `BILLING_FENCED_POLAR_RECEIPT` to a new owner-only filename. Capture Polar from the exact frozen SQLite backup. The project collector makes scoped GET requests for its catalog, subscriptions, customers and open or confirmed checkouts. Capture an immutable, standalone SQLite backup using the SQLite backup mechanism first. A live WAL or rollback journal blocks the billing transfer.

```sh
bun run --cwd edge/packages/oracles capture:polar "$BILLING_POLAR_ENVIRONMENT" "$fenced_sqlite" "$BILLING_FENCED_POLAR_RECEIPT"
```

3. Set the private AUTH_ARCHIVE_KEY and PG_MIGRATION_URL as in those runbooks. Run the following commands in a private directory with repository-relative command paths adjusted as appropriate.

```sh
umask 077
bun run --cwd edge/packages/oracles capture:billing-state "$fenced_sqlite" "$billing_archive" > "$source_receipt"
bun run --cwd edge/packages/oracles import:billing-state "$billing_archive" > "$candidate_receipt"
cmp "$source_receipt" "$candidate_receipt"
```

The receipt binds the canonical operation count and digest to the entire auth baseline and the SHA-256 of the physical source backup. A token-free expired checkout_open row transfers with its exact original expiry when the canonical verifier confirms zero open or confirmed project checkouts, the same source file and all account IDs during this fence. An active claim, unexpired hold, observation, different scope, missing receipt or mismatched backup blocks the transfer. Identical retries recheck the contents. Preserve the encrypted archive, keys, original backup and independently verified Polar account reconciliation throughout the rollback window.

## Recover

Fence both applications and settle external checkout and delivery outcomes. Reconcile the candidate's final entitlement state against Polar. Capture a new independent roster from the fenced candidate and collect a fresh Polar receipt. Set `BILLING_WRITERS_FENCED_AT` to the actual rollback fence time, `BILLING_ROLLBACK_ROSTER` and `BILLING_FENCED_POLAR_RECEIPT` to new private file paths. The roster contains only current external account IDs. A source receipt from the forward fence cannot clear a rollback hold.

```sh
bun run --cwd edge/packages/oracles capture:billing-rollback-roster "$BILLING_ROLLBACK_ROSTER"
bun run --cwd edge/packages/oracles capture:polar "$BILLING_POLAR_ENVIRONMENT" "$BILLING_ROLLBACK_ROSTER" "$BILLING_FENCED_POLAR_RECEIPT"
```

Use a verified writable copy of the original backup including its committed WAL. Run the combined replay before restoring writer ownership.

```sh
bun run --cwd edge/packages/oracles replay:alert-state "$alert_archive" "$auth_archive" "$recovery_sqlite" "$billing_archive" > "$recovery_receipt"
```

Billing, auth, alert rows and replay markers commit in one SQLite transaction. Candidate claim tokens in intermediate events stay confined to the private journal. Replay verifies each prior image, all owned rows and exact expiry milliseconds, including deleted accounts. An unsettled final claim blocks publication of the recovery image. Verify the actual Turso restore by fresh counts and digests. Confirm the receiving Polar endpoint owns each verified delivery ID and every external effect has a reconciled outcome before re-enabling billing and alerts. Local replay creates zero subscriptions, checkouts, Discord grants or analytics events.

## Verification

Run `bun run --cwd edge/apps/hosted/cloud check:billing-transfer` with PostgreSQL server binaries. Before integration, set BILLING_RUNTIME_CLOUD to the migration 28 checkout's edge/apps/hosted/cloud directory. The test uses temporary SQLite images and a disposable Unix-socket Postgres instance. It checks repeated imports, active claims, cleared expired holds, changed file digests, stale or observational receipts, combined journal replay, repeat batches, account cascades and exact operation expiry.
