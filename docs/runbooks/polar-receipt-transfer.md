# Transfer Polar delivery and effect receipts

Use the reviewed legacy admission schema and the matching candidate migrations for the Polar ledger, writer authority, effect settlements and delivery sequence. Apply the account, alert, checkout and Polar handoff runbooks in the same fenced window. Keep the immutable backups, encrypted archives, private Polar census and writer receipts in restricted storage through the rollback window.

## Forward transfer

1. Stop new requests to every deployed producer and drain in-flight external effects while their original receiver still owns them. Reconcile each emitted delivery and effect against its actual outcome. A claimed, pending, uncertain or unverifiable effect holds the handoff. Repeating a non-idempotent external request can duplicate a user-visible action.
2. Fence the legacy grant and both writers. Take a new standalone SQLite backup, then capture the independent fenced Polar census from that exact backup. Record the UTC window, scope and SHA-256. The bootstrap backup predates any subsequent legacy deliveries. [Legacy writer bootstrap](polar-admission-bootstrap.md)
3. Copy auth, alerts and checkout state. Import the independent Polar catalog, owners and subscriptions. Configure the private archive key and candidate database URL used for the other transfers. Run these commands from the oracles package in a private shell.

```sh
umask 077
bun run capture:polar-ledger "$fenced_sqlite" "$admission_archive" > "$legacy_receipt"
bun run import:polar-ledger "$admission_archive" > "$candidate_receipt"
cmp "$legacy_receipt" "$candidate_receipt"
```

The receipt includes the count and digest of each of seven relations. The import also checks the independent customer and subscription bindings, source event clocks, catalog and checkout origins before publishing its generation. Archive a successful identical import retry. The durable writer coordinator grants candidate ownership in a separate step after verifying the live fenced source. A previous candidate-to-legacy recovery requires reconciliation of its original external settlements before a subsequent cutover.

## Reverse transfer

1. Fence the candidate writer in the durable coordinator and stop producers on both stacks. Retain its current revision, original grant and Polar generation. Reconcile all candidate effects by the independent settlement process. Keep both writers fenced throughout the restore.
2. Capture the current candidate account roster and run a new fenced Polar census on its exact physical file. Configure the current rollback UTC fence time, environment, organization, product IDs, `BILLING_ROLLBACK_ROSTER` and `BILLING_FENCED_POLAR_RECEIPT`. [Checkout handoff](billing-operation-transfer.md)
3. Start with a writable recovery copy of the original backup. Apply all four domains together.

```sh
bun run replay:alert-state "$alert_archive" "$auth_archive" "$recovery_sqlite" "$billing_archive" "$admission_archive" > "$recovery_receipt"
```

The command verifies the exact active product membership and subscription identity of each account, the signed delivery history, canonical duplicate relationships, settled effects and event clocks. It updates auth, alerts, checkout state and all seven admission relations in one SQLite transaction. It then commits the verified recovery digest and previous grant at the fenced writer revision in Postgres. If the connection drops between those commits, keep the same files and fence, then retry the same command. A matching retry verifies the recovered rows and completes the release. A different release for the same revision fails before the SQLite transaction.

The combined replay accepts the reviewed Polar signup trigger on the legacy `user` table only while both generations are fenced. A modified trigger or an active generation blocks rollback.

4. Compare the recovered counts and digests against the combined receipt, including `admission.digest`. Restore the recovery copy to fenced Turso. Verify the actual restored account, alert, billing and webhook rows there. Use the coordinator's release and the fresh Turso ledger readback to reserve a new legacy grant before enabling the old receiver. Confirm the old grant cannot activate the recovered writer. The transfer commands send zero external effects.

Run the account readback against the recovered SQLite file and the exact Turso database proposed for restored service. Set `ACCOUNT_RESTORE_URL` to the HTTPS origin and `ACCOUNT_RESTORE_READ_TOKEN` to its read-only token. Keep both writers fenced for the read.

```sh
umask 077
bun run verify:account-restore "$recovery_sqlite" > "$restored_receipt"
```

The command independently compares the account, alert, checkout, subscription and webhook ledger tables in a read-only transaction. It also checks the schema, foreign keys, restored publication and outbox allocation state, and the four replay markers. Turso returns row hashes. A missing table, a changed row with the same count, an orphan or a schema difference blocks release. Verify operator settings, yard requests, the inventory image and current external outcomes through their respective recovery procedures.

## Synthetic rehearsal

Set `LEGACY_POLAR_ROOT` to the legacy release checkout containing its generated admission migration and `BILLING_RUNTIME_CLOUD` to the candidate release's `edge/apps/hosted/cloud`. Run the receipt rehearsal with PostgreSQL server binaries installed.

```sh
bun run --cwd edge/apps/hosted/cloud check:polar-receipt-transfer
```

The rehearsal starts a temporary Unix-socket Postgres instance and uses synthetic SQLite images. It checks historical delivery aliases, exact microseconds, active product membership, incomplete effects, account and checkout changes, failed commits, matching retries and successive fenced revisions. Store the resulting counts, digests and refusal count with the release evidence.

With `ACCOUNT_RESTORE_SQLD` set to a local sqld executable, run `bun run --cwd edge/apps/hosted/cloud check:account-restore`. The rehearsal loads the generated admission and signup roster migrations, restores the recovered image to a loopback-only libSQL server, and checks its actual HTTP readback twice. Synthetic post-switch changes cover a provider account update, session creation and revocation, an account deletion, a saved search and its delivery state, a searchable publication and a new subscription. The judge rejects a changed trigger, a changed session, an orphaned saved search and a missing unique index. The rehearsal runs locally and costs $0.
