# Compare witnessed search renders

The private SSR exporter records the existing successful Algolia transport and the grant issued for a signed-in render. This judge reads its archive and all 48 hourly Algolia log slices from the same December window. It sends zero Algolia requests. Source the existing private Worker and candidate database configuration when running the optional candidate replay. From `edge/packages/oracles` run

```sh
bun run judge:ssr-search "$ssr_export" "$hourly_evidence_directory" "$new_private_output"
```

The judge verifies the log-slice SHA-256 against the original hourly report, checks both time brackets, deduplicates overlapping slices while preserving repeated requests, and counts every compatible physical request in the observation interval. Multiple compatible rows, multiple receipts claiming one row, incomplete reviewed request shapes or contradictory answers withhold attribution. The signed-in server transport can supply the complete response even when Algolia retained only the first VIN.

A confirmed page is compared with the candidate Worker and an independent brute-force SQL membership scan. One repeatable-read snapshot covers the indexed page and complete independent roster. The existing candidate checkpoint must stay stable through the Worker request. Matching ordered pages and exact counts establish parity for the observed answers. A complete exact first page that contains every matching vehicle also establishes matching query membership. Estimated counts and later pages have narrower evidence. Each difference retains the observed and candidate counts, candidate VIN order, missing VINs, extra VINs and the independent membership result. Use source publication history for the affected VINs before attributing a difference to inventory drift. Equality of the two entire historical search index generations remains unverified.

Each day's summary reports matching nonempty pages, complete matching rosters, unsupported queries, missing evidence and capacity loss. The command exits nonzero when the supported witnessed observations have unresolved coverage or differences. The separate browser, URL-state, golden-master, corpus and performance gates still apply to cutover. On the 48-hour maximum, another pass over these receipts uses up to 96 independent candidate roster scans and 768 private Worker searches. Repeated invocations can incur further usage. Incremental fixed cost is $0/month. The existing browser timer and request budget have separate inputs.
