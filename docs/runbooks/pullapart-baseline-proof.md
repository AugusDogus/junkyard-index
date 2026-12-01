# November 30 Pull-A-Part accepted yard counts

The November 30, 2026 production run `bbf84673-9db0-4f1e-97e1-f441f2effc58` accepted 42,973 distinct vehicles across 35 yards. Its private snapshot chunks have been retired. This certificate reconstructs the accepted count for each yard from a single Turso inventory snapshot, the accepted source receipt, its fetched-yard checks, and retained Vercel evidence. Its scope is the accepted VIN and yard membership for this run. It gives no evidence about discarded provider fields, candidate crawls, or subsequent days.

## Reproduce

The verifier requires Python 3.11 or newer. On the capture owner’s machine, point `capture_root` at the directory containing the archived Turso, Vercel and source-run captures. The extractor checks the six capture and receipt hashes pinned in the script. It emits hashed VINs with yard and reconciliation fields, receipt counters, independent log bounds, and one later commit timestamp.

```sh
umask 077
python3 edge/packages/oracles/src/pullapart-projection-baseline.py extract "$capture_root" > evidence.ndjson
```

Transfer only `evidence.ndjson` to the offline verifier. Keep the inventory export and private Vercel logs at their original location. Run the same checked-out verifier on Boat.

```sh
python3 edge/packages/oracles/src/pullapart-projection-baseline.py prove evidence.ndjson > certificate.json
sha256sum certificate.json
```

The required evidence SHA-256 is `5fa7416af2e8a1feab4a238b784eb5295f0f625da8570625dc609f0c5969b920`. Successful verification emits 1,679 bytes including a final newline. The certificate SHA-256 is `3205a2d1eb960b1f661f3d10304a5e84d31e6f244e66c92057dc7d06ed6e68dc`. Use this repository-pinned digest when importing these counts. A hash supplied alongside a proposed certificate cannot authenticate it.

## Why the counts follow

The primary-key lease receipt records exactly one accepted source, `pullapart`, and binds the commit stamp and publication time to this run. The source run and workflow receipts identify one successful, released Pull-A-Part run, with 1,342 pages, 42,973 unique vehicles and 35 fetched yards. The Vercel checkpoint counters report zero duplicates and zero rejections. In production, a scheduled run inserts its single configured source run in the same transaction. Only accepted source snapshots enter reconciliation. Pull-A-Part yields canonical batches and supplies no additional observed-only VINs. The preserved-yard exceptions apply to other named providers. [Source-run initialization](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/durable-ingestion-repository.ts) · [Snapshot selection](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/run-snapshot-inventory.ts) · [Pull-A-Part connector](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/pullapart-connector.ts) · [Fetcher](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/durable-source-fetch.ts)

The primary chain-directory capture uses one Turso statement to read the source’s latest accepted publication time and each yard’s last fetched check. All 35 checks carry the same commit stamp, `1796024121324`. The publication time, `1796024172776`, matches the accepted run receipt. The final missing-scan batch commits these checks and the publication together. [Capture query](../../edge/packages/oracles/src/capture-chains.ts) · [Yard checks](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/yard-check-record.ts) · [Reconciliation](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/durable-reconciliation.ts)

At publication, every fresh Pull-A-Part row had an accepted VIN at its stored yard. The missing scan iterates the source’s VIN primary keys in order and marks every absent row missing or deletes it. Pull-A-Part supplied no observed-only VINs or preserved yards that could keep an absent VIN fresh. A different accepted yard requires an indexed upsert of the location code. Higher-priority ownership can exclude a VIN from Pull-A-Part’s projected rows. This establishes containment of fresh projected membership in accepted membership before comparing their cardinalities. [Source paging](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/reconciled-vehicle-page.ts) · [Reconciliation policy](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/reconciliation-policy.ts)

The production workflow acquires an exclusive commit lease before reconciliation. Each later holder receives a strictly greater stamp. Both a changed ownership or yard upsert and an observed-only restoration write the holder’s stamp to `last_seen_at`. This matters because another source can restore a missing Pull-A-Part row while retaining its stored yard. The taxonomy backfill changes no membership fields. The 17:24 UTC export reads the inventory in one SQLite statement. A different source’s newer vehicle stamp in that same snapshot places it after the Pull-A-Part commit. [Production entry point](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/workflows/vehicle-ingestion.ts) · [Commit clock](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/commit-lease.ts) · [Backfill](https://github.com/AugusDogus/junkyard-index/blob/564e6ffc2515cf14820ade8c9c727e0bf88ec004/src/server/ingestion/vin-backfill.ts) · [Inventory query](../../edge/packages/oracles/src/inventory-query.ts)

The export contains 43,303 distinct Pull-A-Part VINs. Exactly 42,973 have both a null `missing_since_at` and a zero `missing_run_count`. Zero fresh rows carry a stamp later than the Pull-A-Part commit. A later source could remove a member, but any restored or reassigned fresh row would carry its later stamp. Consequently the 42,973 fresh tuples remain a subset of the 42,973 accepted tuples. Equal finite cardinalities prove equality and thus the count at every yard.

The verifier compares each of the 29 independently known yard totals and the per-yard bounds on the remaining six. The three paired totals also match. Yards 7 and 8 sum to 2,965, yards 18 and 19 to 2,307, and yards 27 and 29 to 2,342. The evidence and writer analysis apply to this hash-pinned capture and production workflow only. A later fresh stamp, a held yard, an observed-only VIN, or an untracked writer to membership fields requires a new proof.
