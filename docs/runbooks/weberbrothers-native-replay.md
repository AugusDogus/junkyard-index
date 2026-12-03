# Replay Weber Brothers' accepted ordinary inventory

The private native Workflow consumes the accepted Vercel archive from [PR #749](https://github.com/AugusDogus/junkyard-index/pull/749). The ordinary connector remains the supplier request owner, with its existing serial GETs, two-second completed gap, and retry rules. The Workflow only reads private R2 objects and writes to the parallel Postgres census ledger.

| Source | Active legacy inventory | Compatible receipt path |
| --- | ---: | --- |
| Weber Brothers | 5,779 across one yard | Bounded HTML, opening pages, donor details and matching closing pages. This Workflow handles Annville. |
| Fenix | 5,602 across four yards | Bounded HTML. Preserve the yard cookie identity, both sort traversals, and resume and closing bookends. |
| BYOT | 5,296 across five yards | Bounded JSON. Preserve each yard's arrival feed, every make/model bucket, and any valid state carried from the last accepted publication. |
| Go Pull It | 4,922 across four yards | A separate receipt adapter must bound the JSON body, sort concurrent result pages, and account for terminal and trailing empty responses. |

Counts are from a December 2, 2026 read of the active Turso inventory. The existing native yard and search projection schemas can represent all four. Each source still needs its own completeness and reconciliation rules. The Weber replay uses the existing source-census migration and the ordinary clock.

## Seal a retained day

Use the accepted source-run row after search publication. Export only the immutable response segments from that run, under their original Blob names. The run directory contains directories named `<pagesBefore>-<pagesAfter>`, each containing the matching `<sha256>-<uuid>.json.gz` object. Do not combine runs or fill gaps with supplier requests.

The accepted-run input has `source`, `day`, `runId`, `startedAt`, `ordinaryClock` (`commitStartedAt` and `publishedAt`), `pages`, `accepted`, `recordsProcessed`, `recordsRejected`, `duplicateVehicles`, and the original `startCursor` and `terminalCursor` strings. Keep the input and exported bodies private.

```sh
cd edge/apps/hosted/cloud
bun run seal:weberbrothers-archive "$ACCEPTED_RUN_JSON" "$RUN_BLOB_EXPORT" "$NEW_PRIVATE_OUTPUT"
```

The command verifies the cursor chain, native UTF-8 size and digest, complete donor membership, and ordinary accepted totals. Copy the verified `archive/` subtree into the existing private parallel CrawlReceipts bucket with immutable object creation. Submit the generated `release.json` as the parameter to the private `WeberbrothersDaily` Workflow with ID `weberbrothers-<day>-<runId>`. This change adds no trigger and no public endpoint.

Before the first publication, import the verified prior source-run receipt and Annville accepted count with the existing `seedSourceCensusBaseline` operator. The imported day must precede the candidate day.

The Workflow verifies each digest before parsing one segment in a durable step. It preserves original listing/detail ownership and rejected VIN presence, retains higher-priority live owners, and stages the entire census before updating inventory and search in one transaction. A missing segment, empty roster, changed closing catalog, or mismatched ordinary totals leaves the previous publication in place.

The saved November 15 inputs include three original donor responses. The complete capture path requires the winning ordinary segment chain from #749. The synthetic full-day fixture covers 162 opening pages, 5,825 donors, and 162 closing pages, with no supplier requests.
