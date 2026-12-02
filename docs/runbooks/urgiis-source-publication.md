# URG source publication

`publishUrgiisArchive(manifestJson, closureSha256, open)` consumes a sealed source run through the shared PostgreSQL publisher. Its caller supplies the canonical manifest digest from the trusted run closure and a repeatable byte stream per tenant. The manifest contains `source` (`urgiis`), `day` (UTC), `runId`, `startedAt` (epoch milliseconds) and `tenants`. Each tenant entry records its tenant code, exact JSONL byte count and SHA-256. Entries follow the pinned connector order, Eagle, Linder's, Chuckran, Ace St. Paul, Chuck's, Higgins, Lambert, Norb's and Stroud. Eagle's publication yard code is `eagle-martinsburg`.

Each UTF-8 JSONL record contains the requested URL and raw HTML. The adapter verifies the complete source before opening its plan. A native 30-card truncation gives that yard a preserved disposition. Malformed archives, missing tenants and failed ownership checks reject the closure. The adapter reopens each accepted archive to stage pages of up to 1,000 vehicles. Its source-wide pass counts rejected VIN observations and first-owner VINs, and the locked publisher checks accepted yard floors and prior live counts after deduplication.

## Historical PostgreSQL rehearsal

The independent legacy connector and the candidate read the same native archives. The mixed-date rehearsal admitted seven yards, 33,853 distinct accepted VINs and 34,166 distinct observations. It counted 37,527 raw records, 882 exclusions, 2,527 rejections and 265 reported duplicates. Eagle and Higgins retained their prior inventory. A retry returned the same receipt. Each of the nine yards has **0 of 3 consecutive actual daily runs**.

Generate all nine raw streams and expected outputs in a new private directory using the archive generator from commit `8bcd8d637` and the legacy checkout at `564e6ffc2515cf14820ade8c9c727e0bf88ec004`. From the candidate worktree on the credential-free offline VM, with both frozen dependency sets installed and the pinned legacy checkout in `.reference/junkyard-index`, run the following commands.

```sh
output=$(mktemp -d)
root=$(git rev-parse --show-toplevel)
for code in eagle linders chuckran ace-st-paul chucks higgins lambert norbs stroud; do
  git show 8bcd8d637:scripts/rewrite/urgiis-active-golden.mjs |
    (cd "$root/.reference/junkyard-index" && bun run - "$output" "$code") || exit 1
done
```

In a disposable socket-only PostgreSQL database, apply migrations 1 through 32 in order, then apply migration 33 from the publisher branch. From `edge/apps/hosted/cloud`, run `bun run verify:urgiis-publication "$output"` inside the `scripts/with-test-postgres.sh` session that owns the database. The verifier checks the pinned legacy hash, every final VIN and yard, search membership, scoped accounting, a protected rejected-only VIN, a higher-priority owner, both held dispositions, archive corruption and retry identity. The dedicated yard-floor and drift regressions run with `check:source-census`.

## Alternate native evidence for the two holds

Eagle's Chevrolet Equinox directory advertised 52 donors. The model returned 30 cards. One matched EE52 stock `GG7618`, a 2019 Equinox with VIN `2GNAXUEV9K6214725`. None of the six arrival cards belonged to any of Eagle's 13 affected models. The earlier Ford Escape probe repeated the same 30 VIN/stock pairs. The captured Atlas retry recovered two Atlas donors, stocks `JE8521` and `JG8627`. Neither supplied a donor from a capped model.

Higgins' Ford Escape directory advertised 34 donors and returned 30 cards. Its 60-card arrivals response included four eligible Escapes, all already present. One was CA22 stock `26871`, a 2014 Escape with VIN `1FMCU0GX2EUB16588`. The eight saved arrivals-only detail pages belonged to other models. The three batch-A cutoff probes targeted F-150, Silverado and Altima. The November 19 wildcard parts response contained “No Results Found” and zero donor cards.

The archived alternate surfaces supplied zero additional eligible rows for the affected models. A badge alone cannot identify the remaining donors or establish whether they are eligible. Both yards need a complete native enumeration attributable to that run before admission.
