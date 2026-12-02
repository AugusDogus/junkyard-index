# Closing an ordinary Row52 day

Enable passive capture on a fresh Vercel workflow after the reviewed native receipt endpoint passes its authenticated write and readback. Record the Vercel deployment ID, Worker version, UTC activation time, and old-run drain. Leave the Cloudflare origin budget at zero while collecting the baseline. Directory GETs charge only `host:api.row52.com`. Each inventory GET charges that host once and each distinct physical yard in the exact location filter once. A vehicle filter has at most 19 source-local IDs.

Use the private operator runner to export one complete, closed UTC baseline day and one subsequent complete candidate day. Read the whole dispatch-report prefix for both stacks. Attribute each ordinary attempt to its physical source and yard set by the original socket observation or admission ledger, including retries, failures, and losing workflow attempts. Aggregate every alias of a physical yard across sources. Reconcile the number of distinct physical attempts with the independent host report. Set `unattributed` to the count of unresolved sends. A host-only report cannot establish grouped yard limits. Preserve the raw report listing, deployment continuity, and ledger independently of this export.

Use a fresh private directory for one run. Collect these inputs before sealing it.

- `source-run.json` contains the accepted Turso `ingestion_source_run` row in database column names with its serialized `next_cursor`. Confirm its enclosing ingestion run committed.
- `ordinary-publication.json` contains that enclosing `runId`, `startedAt` and `publishedAt` in epoch milliseconds, the authenticated previous `prior` with `runId`, `publishedAt` and scoped `accepted` count, plus all `yards`. For each source yard export `code`, its ordinary `disposition` of `accepted` or `preserved`, and `presentVins`. Read the publication before a later commit changes ownership. Include empty and preserved yards.
- `checkpoints/<sha256>.json` contains the byte-for-byte private Blob objects from `row52-native/v1/<day>/<runId>/`. Start at the terminal cursor and follow only its predecessors.
- `archive/` is a byte-exact export of pinned R2 objects at their original keys. The publisher independently joins every object to its PG native physical receipt.
- `traffic.json` uses the schema in `edge/apps/hosted/cloud/src/row52/traffic.ts`. Supply the reviewed source-local to physical yard mapping and both closed windows. The host and each physical yard need separate Vercel and Cloudflare dispatch counts, including zeroes. Use only full-coverage, independently attributed windows.

From `edge/apps/hosted/cloud`, run these on the private runner with the restricted publisher database login and existing PG baseline.

```sh
python3 scripts/seal-row52-day.py "$ROW52_CLOSED_EXPORT"
bun run publish:row52-day
```

The sealer binds the manifest to the ordinary source run and winning cursor. The publisher validates cursor progression, directory and vehicle bytes, first VIN ownership, empty and preserved yards, source counters, and both traffic windows. It verifies the final PG per-yard VIN membership inside the publication transaction. An identical replay is idempotent.

Apply production migrations using the ordered migration release. A rehearsal on a disposable database earns zero production days. The Dec 1 historical report had 98 Row52 sends with no yard attribution. With a clean prospective baseline on Dec 3 UTC, the first comparable full day is Dec 4 and closes after Dec 5 00:00 UTC and receipt drain.
