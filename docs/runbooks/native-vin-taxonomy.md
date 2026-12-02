# Refresh VIN taxonomy in native publication

The native publisher reads the versioned VIN cache from Postgres. During the parallel run the bootstrap is immutable, so a later positive decode can be present in the legacy cache and still be missing from native inventory. Use the ordinary native refresh against a pinned, source-scoped legacy capture. Keep this capture in an owner-only directory.

```sh
bun --env-file="$LEGACY_READ_ENV" edge/packages/oracles/src/capture-vin-taxonomy.ts \
  "$SOURCE" "$PRIVATE_CAPTURE"
bun --env-file="$NATIVE_MIGRATION_ENV" edge/apps/hosted/cloud/src/refresh-publication-vin-taxonomy.ts \
  "$PRIVATE_CAPTURE" "$CAPTURE_SHA256"
```

The capture command prints the SHA-256 and record count. The capture is one read-only Turso statement for the current schema marker and positive decodes associated with that source's active rows. The refresh validates the versioned pattern and year, keeps newer positive decodes, and rejects equally dated conflicting decodes. Existing VIN winners are checked by source and year. The refresh updates taxonomy and its search projection in one transaction. It preserves source labels, arrival state and sealed census receipts. An identical run after a successful refresh reports zero changes.

Use the current sealed source archive and an independently captured legacy cohort to verify all six taxonomy fields and active membership before using the source in public pages. Search reads the refreshed card projection and the yard listing reads stored inventory. Existing catalog and directory publishing still govern discovery of new model or yard URLs.

The refresh requires no new service and has $0 incremental fixed monthly cost.
