# Better Auth transfer and rollback

This procedure covers `user`, `account`, `session` and `verification`. Migration 21 must already be applied. The broader account-copy runbook coordinates the writer fence, alerts, saved searches, dependent deletes, Polar, webhook receipts, DNS and the final Turso publication.

## Fenced forward copy

Fence account writers on both stacks, drain in-flight work and obtain a coherent SQLite backup from the authoritative Turso database. Keep the original backup intact. In an owner-only directory, supply a separately stored random 256-bit hex `AUTH_ARCHIVE_KEY` and the private destination `PG_MIGRATION_URL`. Run these commands from the repository root.

```sh
umask 077
bun run --cwd edge/packages/oracles capture:auth "$fenced_sqlite" "$encrypted_archive" > "$source_receipt"
bun run --cwd edge/packages/oracles import:auth "$encrypted_archive" > "$postgres_receipt"
cmp "$source_receipt" "$postgres_receipt"
```

Capture opens the existing file read-only and reads the four tables in one SQLite transaction. Compare its per-table counts and SHA-256 digests to the fresh fenced source judge as well. Column and primary-key order follow the reviewed Turso schema. Row hashing uses libSQL's JSON, storage classes and `%!.26g` REAL formatting. SQLite engines can differ in the last digit of this format. AES-256-GCM protects the archive. Each capture creates a new mode-0600 file.

An initial import requires empty destination auth tables. It locks those tables, preserves stable IDs, translates integer epoch milliseconds to `timestamptz(3)`, reads back every row and installs the rollback journal in one transaction. An identical retry is accepted while the generation is intact and its journal is empty. A conflicting archive, a preexisting unmanaged copy, a failed constraint or later auth writes require reconciliation. Keep the original archive and its independent key throughout the rollback window.

The journal stores sensitive row images including credentials. Use a migration owner distinct from the application writer. The application role needs its normal auth table permissions. Owner-defined trigger functions serialize auth writers and append changes, including cascading revocations, under the writer's PostgreSQL transaction ID. Truncation is rejected while rollback is armed. Validate sign-in, revocation, the real writer role and the rest of the cutover fences before transferring ownership.

## Fenced rollback

Fence candidate and legacy writers again. Preserve both databases and copy the fenced SQLite baseline into a private, writable recovery image using a verified database backup. An active SQLite WAL requires the SQLite backup mechanism. Coordinate dependent deletes with the transfer owner before replay.

```sh
bun run --cwd edge/packages/oracles replay:auth "$encrypted_archive" "$recovery_sqlite" > "$rollback_receipt"
```

Replay locks the PostgreSQL auth tables against writes while reading the journal and final state. It checks the legacy generation, prior row images and any previous replay watermark. SQLite applies pending transactions in order and commits their replay markers together with the independently verified final contents. A failure rolls back that invocation. A repeat applies zero events. A later invocation can carry forward additional committed events from the same generation.

The supported rollback destination is an existing local SQLite image. Publishing the recovered image to Turso, verifying its remote receipts and foreign-key closure across all copy owners, checking the production signer against real session behavior, restoring writer ownership and switching DNS still require the full cutover procedure. Plain DNS rollback before replay strands candidate-side changes.

## Disposable rehearsal

Install the root and edge dependencies. From the root run `bun run --cwd edge/apps/hosted/cloud check:auth-transfer`. The command starts a Unix-socket-only PostgreSQL instance, runs migration 21 and creates private SQLite fixtures. Set `PG_BINDIR` if the PostgreSQL server binaries are outside the default path. It issues a real signed Better Auth session through the legacy Drizzle adapter, verifies it in Postgres and SQLite, exercises conflicting copies and cascading deletes, checks an application role with restricted journal access, replays a subsequent session revocation and verifies all four digests using the legacy libSQL client. The disposable cluster and its private fixture files are removed on exit.
