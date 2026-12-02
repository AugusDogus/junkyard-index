# Bootstrap the legacy Polar writer

Apply the additive legacy admission migration while the original callback configuration is still serving. At the scheduled fence, disable ingress and drain every deployment that can write auth, sessions, checkouts, account deletion, alerts, provider callbacks and billing effects. Include old deployment URLs and in-flight jobs. Hold inventory and other writers as well if switching the entire Turso database. Keep the candidate writer fenced. Record the actual UTC instant when writers have drained.

Take a standalone SQLite backup of the expanded source. Preserve the original in private storage and complete the two fenced Polar census reads against that exact backup, account roster, deployment environment, organization and product IDs. Resolve outstanding checkouts and holds before proceeding. Point `BILLING_RUNTIME_CLOUD` at the verified candidate release's `edge/apps/hosted/cloud` directory. Set `BILLING_FENCED_POLAR_RECEIPT`, `BILLING_WRITERS_FENCED_AT`, `BILLING_POLAR_ENVIRONMENT`, `BILLING_POLAR_ORGANIZATION_ID` and its exact checkout product configuration.

From `edge/packages/oracles`, build the separate recovery image in a private directory.

```sh
bun run bootstrap:polar-admission "$FROZEN_BACKUP" "$NEW_FENCED_IMAGE"
```

Preserve the printed original and new backup hashes, generation, UTC read horizon, seven relation counts and ledger digest. Verify the new image's SHA-256 before restoring it to a separate, fenced project Turso database. Restore and compare the full data and schema against the source backup, including all tables outside the seven admission relations. Keep the original database and its pinned backup for recovery. Install the pinned legacy deployment before allowing any route, job or old deployment to send a callback or write. Configure the release to use the restored database, verified generation, environment, organization and catalog.

Read the restored database using its project deployment's `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Pin its exact HTTPS origin in `POLAR_CONTROL_TURSO_ORIGIN` and the token's SHA-256 in `POLAR_CONTROL_TURSO_TOKEN_SHA256`, using the reviewed release inventory independently of the command input. Also set the emitted `POLAR_INGRESS_GENERATION` and `POLAR_CONTROL_READ_END`.

```sh
bun run control:polar-admission turso read
```

Require the same scope, generation, horizon and digest as the bootstrap output, fenced mode, a null grant and zero unsettled effects. For activation use the candidate writer coordinator to reserve a fresh legacy grant durably in Postgres. Grant SELECT on `billing.polar_writer`, `billing.polar_legacy_grant` and `billing.polar_rollback_release` to the PostgreSQL verifier role. Supply its `PG_ADMISSION_READ_URL`, `POLAR_CONTROL_LEDGER_SHA256`, `POLAR_CONTROL_GRANT` and `POLAR_CONTROL_PREVIOUS_GRANT` (initially `none`). The Turso command independently checks the committed reservation against the pinned generation and exact frozen digest before changing writer mode. Resume only the instrumented legacy deployment after both stores confirm the legacy grant.

```sh
bun run control:polar-admission turso activate
```

Fence the source with the actual current grant in `POLAR_CONTROL_PREVIOUS_GRANT` before transferring ownership. The normal fence refuses pending, claimed and uncertain effects in the same transaction that closes ingress. For an emergency stop, use `bun run control:polar-admission turso emergency-fence` with the same previous grant. This preserves unresolved records and leaves the incoming writer closed. Reconcile every affected claim against independent provider evidence before transfer. If a command times out after a commit could have landed, read both databases and reconcile the exact grant before taking another action.

```sh
bun run control:polar-admission turso fence
bun run control:polar-admission turso read
```

After any period of legacy writes, take a **new backup** and run the fenced Polar census again. Transfer this backup and its new receipt together with auth, alerts, billing operations and the seven admission relations. The initial bootstrap receipt identifies the original image. Later backups and receipts have their own hashes. For rollback, verify the recovered image and fresh census, read the restored Turso ledger, reserve a new coordinator grant and apply the same activation checks.

Rehearse with synthetic data using the actual legacy migration and the runtime verifier.

```sh
python3 edge/apps/hosted/cloud/scripts/polar-admission-bootstrap-test.py "$BILLING_RUNTIME_CLOUD" "$LEGACY_CHECKOUT/drizzle/0038_polar_admission.sql"
```

## Rehearse the signed round trip

Run from the offline release's `edge/apps/hosted/cloud` directory on Linux with Bun, openssl, iproute2, unprivileged network namespaces, a verified local `sqld` executable and PostgreSQL test binaries. Set `LEGACY_POLAR_ROOT` to the pinned old release, `BILLING_RUNTIME_CLOUD` to the candidate release's cloud app, `POLAR_HANDOFF_SQLD` to the executable, and `PG_BINDIR` to the PostgreSQL binary directory.

```sh
bun run check:polar-signed-cutover
```

The isolated namespace has only loopback. The synthetic HTTPS Hrana server and analytics receiver run there. One signed customer snapshot passes through the pinned Next route, both ownership transitions, candidate redelivery, combined rollback and the pinned Next route again. Expect writer revisions 1, 2, 3 and 4, two candidate replay outcomes of `repeated`, one of `duplicate`, one total analytics acknowledgement and zero candidate effects.
