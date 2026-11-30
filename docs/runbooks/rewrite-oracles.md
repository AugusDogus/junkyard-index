# Capture the production rewrite oracles

Run these commands from the worktree root. Each capture writes a new private file
after validating the response. The destination belongs outside the repository.
The Algolia capture retains request text and response bodies. The Turso capture
retains schema, counts and digests. Neither command sends alerts.

```sh
umask 077
output_dir="$HOME/.cache/junkyard-index/rewrite-oracles"
install -d -m 700 "$output_dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-algolia.ts "$output_dir/algolia-$stamp.json"
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-turso.ts "$output_dir/turso-$stamp.json"
```

## Search replay

The collector calls Algolia's query log endpoint once for its latest 1,000
entries. Every entry has a disposition. A replayable entry has a complete
successful search request and an observed outer request hit count. Multi-search
requests can contain several index queries. Compare their per-query results
only when the response body includes those results. Keep truncated requests in
the coverage denominator. Capture full requests and answers from real traffic
to cover those shapes. Algolia's logged processing time excludes network latency.

## Turso checksums

Each table scan uses one SELECT and one read snapshot. Counts and hashes
therefore describe the same rows within the table. The manifest records a start
and end time per table. Final user-data reconciliation requires a write fence
across tables during cutover.

Order columns by their schema position and rows by the declared primary key.
For keyless tables, order by all columns. SQLite encodes each row with
`json_array`. Encode blobs as objects containing uppercase hexadecimal and
real values as objects containing the output of SQLite's `printf('%!.26g', value)`.
Hash each UTF-8 row with SHA-256, concatenate the binary digests in row
order and hash the result with SHA-256. An empty table hashes the empty byte
sequence. A truncated stream invalidates the capture.

The first two production captures returned matching digests for all 39 tables.
The archived `vehicle_change` export contained 3,164,343 ordered JSON rows.
Decompressing and hashing the exported rows reproduced the table checksum
`cf83b3f7473cc28a03559f177d13dd6e3ddb681eb7f7c2a651e64ff80590696a`.
