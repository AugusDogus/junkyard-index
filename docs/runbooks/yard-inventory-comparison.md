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

## Attribute differences against a retained inventory revision

Match the parallel capture against the revision receipt and its checksummed
import at the VIN level. Include the registered yards, owners and active or
missing state. Read the parallel publication ledger to establish which native
runs preceded the capture. If any VIN differs from the import, resolve that
change against the parallel publication that produced it.

For a parallel capture that still equals its import, read the disputed Turso
VINs, departure records and source acceptance from one SELECT snapshot. Require
the read-back to agree with the captured state and the publication to fall
between the import and capture. Join by source and the exact
`ingestion_run.commit_started_at` timestamp. Require an accepted source run
included in the parent run's `accepted_sources` and a completed inventory
publication with a sequence.

- A VIN absent from the import with a later `first_seen_at` is a first sighting.
- A VIN absent from the import with an earlier `first_seen_at` needs an
  archived departure from the same yard and sighting within the 30-day relist
  window. Use the later `last_seen_at` to tie the active listing to an accepted
  publication.
- A missing VIN in the import that is now active is a restoration if its owner
  and first sighting agree and an accepted publication stamps its later
  `last_seen_at`.
- A VIN active in the import that is now missing needs a matching departure
  record and a publication stamped with its `missing_since_at`.

Reconcile the classified VINs in each direction against every flagged yard's
membership totals. Record unresolved VINs and yards in the report. Retain the
evidence and its checksums privately.

### December 2, 2026 observation

The captures started at 21:55:03 UTC. Postgres matched the November 30
17:30:30 UTC reconciliation across all 455 yards and 490,128 VINs, including
482,487 active VINs. Its native publication ledger held zero entries at the
22:15 UTC read-back. Turso attributed all 10,066 disputed VINs to 57 accepted
publications from 36 sources between December 1 07:01 and December 2 13:38 UTC.

| Yard difference | Yards | First sightings | Relisted | Restored | Marked missing | Unresolved yards / VINs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Active count differs by more than 1% | 141 | 3,342 | 49 | 8 | 5,279 | 0 / 0 |
| Equal active count with different VINs | 25 | 689 | 0 | 5 | 694 | 0 / 0 |

This comparison credits zero native accepted days. A paired native and legacy
comparison requires independently accepted inventory from both stacks.
