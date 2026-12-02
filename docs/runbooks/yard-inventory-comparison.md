# Compare yard inventory between Turso and Postgres

Run the comparison after ordinary ingestion to find yards that need investigation.
Each database supplies its entire yard catalog and vehicle table from one SELECT
snapshot. The report includes the start and finish time of each read. Independent
crawl acceptance, publication times and per-host request budgets have separate
evidence.

## Capture and compare

Use an empty private directory outside the checkout. Set `TURSO_DATABASE_URL` and
`TURSO_AUTH_TOKEN` for the production read, and `PG_YARD_READ_URL` for the
parallel inventory read over TLS. The latter needs SELECT on `inventory.yard`
and `inventory.vehicle`. From `edge/packages/oracles`, run these commands with
`dir` set to the absolute path of the directory.

```sh
umask 077
bun src/capture-yard-memberships.ts turso "$dir/turso.ndjson" > "$dir/turso.json"
bun src/capture-yard-memberships.ts postgres "$dir/postgres.ndjson" > "$dir/postgres.json"
bun src/judge-yard-memberships.ts "$dir" "$dir/report.json"
```

Each receipt identifies the database, capture interval, number of records and
SHA-256 of the raw file. Keep both receipts and both raw files with the report.
Compressed files can be restored to those filenames and replayed offline.
Use a fresh directory on retry. The judge verifies each digest, rejects duplicate
VINs and yards, and reconciles the catalog, vehicle and active VIN totals against
the database totals in the capture.

## Read the report

A yard is keyed by source and location code. Either catalog or a vehicle record
can introduce a yard. A missing side is `null`. A registered empty yard has a
record with `registered: true` and zero vehicles.

`aboveOnePercent` compares the absolute difference in active counts with 1% of
the Turso active count. A change from zero to a positive count exceeds the
threshold. `equalCountDifferentVins` identifies equal totals with different
active VINs. For each direction, the report counts VINs that the other database
lacks, marks missing, or assigns to another active yard. `shared` counts VINs
active at the same yard in both snapshots. Use the retained memberships and
accepted publication records to attribute changes to a particular crawl.
