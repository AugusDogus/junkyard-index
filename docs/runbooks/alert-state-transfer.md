# Saved-search and alert-state handoff

Run this alongside the Better Auth transfer. The source is a private, verified SQLite backup taken while Vercel and candidate writers are fenced. Reconcile in-flight and ambiguous provider deliveries first. Keep the legacy database, backup and archive key privately available throughout the rollback window. No transfer command calls an email provider, Discord, a yard or Polar.

## Forward handoff

Apply reviewed migrations 24 and 27 to the candidate. Migration 27 comes from the runtime alert-handoff branch. Its publication cursor remains absent until the transfer publishes a generation.

1. Finish or abandon active crawler runs, finish any required rebuild, drain the search projector and settle notification claims. The capture rejects active processing locks, uncertain retry or sending states, orphaned ownership, unpublished outbox changes and cursors beyond the source horizon. A running daily alert check can be copied with its fixed window and last processed search ID.
2. Capture and import Better Auth from the same fenced SQLite backup as described in the auth transfer runbook. Use a private directory, an owner-only archive key and the project's migration connection. [Auth transfer](auth-transfer.md)
3. Run the following commands from the repository root and compare the four per-table counts and digests against a fresh source judge. The capture also fingerprints the full retained run history, every consumer checkpoint and retained outbox rows. It preserves the outbox allocation high-water mark even when higher IDs have already been deleted.

```sh
umask 077
bun run --cwd edge/packages/oracles capture:alert-state "$fenced_sqlite" "$new_alert_archive" > "$source_receipt"
bun run --cwd edge/packages/oracles import:alert-state "$new_alert_archive" > "$postgres_receipt"
cmp "$source_receipt" "$postgres_receipt"
```

The importer locks searchable publications and the auth and alert tables, verifies the account generation, inserts legacy owners before intents and reads all destination rows back before installing the publication floor. An identical retry verifies the same contents. Later writes, another generation, or mismatched prior rows require reconciliation. The importer executes no permanent DDL.

The saved-search configuration watermark is `alerts.current_publication_sequence()`. Its initial value is the old stack's maximum retained ingestion publication sequence. The search-projector change ID and its allocation high-water mark stay separate. Each new searchable publication that commits to `inventory.crawl_publication` receives the next cursor in its transaction. A rollback or retry advances it zero times. Validate that every active publisher commits its search projection together with this publication receipt before enabling the new writer. Keep daily check windows, channel gates, claim deduplication and paid entitlements in force. Existing test-inbox delivery stays isolated during the parallel run.

## Reverse replay

Fence both applications, settle or reconcile external sends, and confirm the final inventory/search recovery image independently. Prepare a verified writable recovery image from the original fenced backup. Keep an active SQLite WAL together with the database using the verified SQLite backup mechanism. Run the combined replay directly on that recovery image.

```sh
bun run --cwd edge/packages/oracles replay:alert-state "$new_alert_archive" "$auth_archive" "$recovery_sqlite" > "$rollback_receipt"
```

Replay verifies the original generations and every legacy dependency digest. It applies alert and auth tombstones, checks ownership and independently reads all four alert tables and auth rows before committing the SQLite transaction. A recovered user can own a newly recovered saved search. A deleted account must have corresponding saved-search and intent tombstones. Delivery history follows the user and survives a saved-search deletion. Recovery markers make a retry idempotent, including a later batch. Conflicting copies remain available for inspection.

A committed candidate publication becomes a terminal legacy ingestion run with a reserved `edge-search-publication/<sequence>` ID. Its source, commit timestamp and publication sequence preserve the old runtime's existing alert-window and next-allocation SQL. This receipt describes inventory that must already have been independently recovered. Compare the recovered image, production Turso readback, paid entitlements and external delivery outcomes before handing writes back. The offline rehearsal does not publish a recovery image, send alerts, transfer billing state or change DNS.

## Disposable verification

Run `bun run --cwd edge/apps/hosted/cloud check:alert-transfer` with PostgreSQL server binaries installed. Before the runtime and offline branches are integrated, set `ALERT_RUNTIME_CLOUD` to the migration-27 checkout's `edge/apps/hosted/cloud` directory. The test starts a disposable Unix-socket-only Postgres cluster and constructs legacy fixtures from the reviewed Turso DDL. It compares copy digests, applies ownership and delivery changes, validates both independent cursors, rejects an ambiguous delivery and a diverged destination, and checks that the original image stays byte-for-byte intact.
