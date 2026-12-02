# Chesterfield shared archive and daily request comparison

Chesterfield's inventory form serves Richmond, Fort Lee and Southside together. Make one physical request for each required upstream page and give both ingesters the same captured response. Two independent ingesters can parse and compare that archive without making a second request to the operator.

## Prepare the daily handoff

Use a private Linux directory owned by the collector. Supply the prepared native archive described in [the offline replay](./chesterfield-rewrite-replay.md) plus the files below. Use the actual source run and publication timestamps, in Unix milliseconds. The archive catalog's reference date controls the parser's date handling and cannot establish the dispatch day.

| Private file | Source and expected content |
| --- | --- |
| `manifest.json`, `native/`, `photo/` | Immutable native directory, search forms, responses and photo receipts for the completed run. |
| `ordinary-publication.json` | From the ordinary accepted Vercel publication. Fields are `source` (`chesterfield`), `status` (`accepted`), `legacyRunId`, `acceptedAt`, all canonical `vehicles`, `observedVins`, `recordsProcessed`, `recordsRejected`, and `duplicateVehicles`. Do not regenerate this file from the new parser. |
| `baseline-journal.json` | Earlier pre-parallel UTC day, closed by the ordinary dispatch writer. |
| `combined-journal.json` | Entire comparison UTC day, closed independently by both the Vercel and Cloudflare dispatch writers, including idle runs. |
| `day-close.json` | Trusted source closes `version` (1), `source`, `day` (UTC YYYY-MM-DD), distinct v4 UUIDs `legacyRunId` and `candidateRunId`, `sourceStartedAt`, `sourceClosedAt`, `ordinaryAcceptedAt`, and the four SHA-256 hex digests `manifestSha256`, `ordinarySha256`, `baselineJournalSha256`, `combinedJournalSha256`. |

The controlling system must retain the SHA-256 of the exact daily close independently of the input directory. The source identifies which native archive belonged to its run. A digest computed by the replay from its own files supplies no such provenance.

The [journal schema](../../edge/packages/oracles/src/chesterfield-rate.ts) defines writer, run and physical attempt records. Each dispatch must have a unique ID and run ordinal. Record the SHA-256 of each successful native HTML response as `outcome.bodySha256`. Each archived opening form, model directory, newest list and catalog page consumes a distinct HTTP 200 from the named Vercel run with the same method, full URL digest and body digest. Record physical send and finish timestamps at the transport, including retries, failed requests and each redirect. Bind the first YardSmart photo request to the original donor's stock, yard and signed URL digest. Bind subsequent hops to the preceding attempt and its recorded Location digest. A Vercel Blob or API operation needs its original photo-store dispatch ID to qualify as project storage.

From the repository root run the following after both writers close the comparison UTC day.

```sh
bun run --cwd edge/packages/oracles judge:chesterfield-day \
  "$PRIVATE_CHESTERFIELD_DAY" "$TRUSTED_DAY_CLOSE_SHA256" "$PRIVATE_HANDOFF"
```

Exit 0 creates a mode-0600 handoff with canonical rows and a comparison receipt. Repeating a successful operation accepts an existing byte-identical handoff. Exit 2 reports a held comparison. Exit 1 covers invalid evidence or inability to publish. Use a new output filename per day. The receipt holds row counts and full-field differences per yard, per-host and per-yard physical counts, minimum start and idle gaps, unknown attempts, HTTP failures, unanswered attempts and the number of recorded candidate dispatches. The three-yard inventory comparison must be exact to write this handoff. Any unknown attribution, incomplete dispatch timing, increased count, or faster pacing holds the rate verdict.

The handoff is input to a future database writer. It earns zero live gate days. A production writer must capture the ordinary day and close it alongside the zero-egress Cloudflare consumer's own run. Candidate publication to PlanetScale, database count verification, and three consecutive accepted daily runs still need independent evidence.

## Retained production evidence

| Capture | Observation | Limit |
| --- | --- | --- |
| Nov 12 independent native archive | 226 committed chunks, 6,848 counted sends. Golden replay matched 2,237 vehicles and 55,925 fields, with Richmond 1,026, Fort Lee 591 and Southside 620. The parser rejected 7 records and deduplicated 25 vehicles. | Exact inventory for that capture. Historical dispatch start times and a closed physical writer day are unavailable. |
| Nov 12 failed attempt at 02:02:59.660 UTC | The public form timed out. Its checkpoint did not advance. Yard and upstream status are unknown. | Excluded from the committed-chunk subtotal. Never omit failed physical attempts from a live journal. |
| Separate Nov 12 photo catch-up | 69 donors, 138 physical responses over 220.672 seconds, from 05:15:01.814 to 05:18:42.486 UTC. YardSmart 302 and S3 200 counts were Richmond 27/27, Fort Lee 19/19 and Southside 23/23. | Two hops per donor in this separate run. Response times do not establish start pacing. |
| Nov 30 00:00–15:00 UTC dispatch export | 17,025 Chesterfield attempts in 543 reports. Catalog 3,183 HTTP 200, YardSmart 2,307 HTTP 302 and S3 2,307 HTTP 200. Project Blob 2,307 HTTP 404 plus 2,307 HTTP 200 and Vercel API 4,614 HTTP 200. | 0 attached yard labels. The source-wide catalog requests count once. Project Blob misses are separate from yard failures. The capture covers a partial UTC day. |

These captures establish zero complete before-and-after rate comparisons. They cannot be combined into a daily allowance. Incremental recurring cost for this offline judge is $0/month.

### Materialize the ordinary winning checkpoints

After source acceptance, verify the ordinary ingestion run ID, accepted timestamp, previous published count and inventory publication against Turso. Export the independently pinned `chesterfield-accepted` object as `accepted.json` in a private operator directory. Export the selected chunk journals preserving their `chesterfield-observations/<day>/<run>/<chunk>-<hash>.json` paths. For cache hits export verified private Blob objects at `donor-photos/<sha256>`. Use a trusted private workspace for all inputs and outputs. Keep credentials off build and test VMs.

Run from the repository root with a scoped read-only Postgres connection in `PG_READONLY_URL`, the deployed `CRAWL_RECEIPTS_BUCKET` and temporary R2 read credentials in `CRAWL_S3_ACCESS_KEY`, `CRAWL_S3_SECRET` and `CRAWL_S3_SESSION`.

```sh
bun run --cwd edge/apps/hosted/cloud materialize:chesterfield \
  "$PRIVATE_INPUT" "$NEW_PRIVATE_OUTPUT" "$ACCEPTED_HEAD_SHA256" \
  "$ORDINARY_REFERENCE_EPOCH_MS" "$PRIOR_PUBLISHED_COUNT" "$APP_ORIGIN"
```

The command checks the winning cursor chain and original request identities through the common SQL archive reader. Repeated query responses must have the same ordered donor descriptions and native blob identities. It writes the first verified response for each selector, the exact retained photo bytes, the ordinary accepted rows and the manifest in the format consumed by the daily judge. An interrupted materialization may leave an incomplete directory. Retry from the same immutable inputs into a new directory. Use the recorded content digests for custody. Full-day physical counts still require the losing and failed invocations, delivery reports, independent writer closes and the zero-egress candidate run.
