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

### Private candidate publication

Pass a fourth absolute output filename to `judge:chesterfield-day` to also write the candidate's publication. The closer emits its `publicationSha256` after verifying the ordinary accepted rows, native responses, both closed days and the candidate's zero source sends. Keep the close digest and publication digest in the operator's release record. The default three-argument handoff retains its original format.

After provisioning the previous accepted source baseline and publisher migration 33 in the private database, upload the exact publication bytes under `archive/chesterfield/<day>/<candidateRunId>/publication/<publicationSha256>` in CrawlReceipts. Use a create-only write and verify its digest on readback. Run the private Alchemy Workflow `ChesterfieldDaily` with instance ID `chesterfield-<day>-<candidateRunId>` and input fields `source` (chesterfield), `day`, `runId` (candidate UUID), `closureSha256` (trusted day-close digest) and `publicationSha256`. The run reads the immutable object, stages batches of up to 500 vehicles and publishes all three yards through the shared Postgres publisher. A retry uses the same instance, digests and SQL run.

The deployment requires the serialized Alchemy writer and a source-owned capture from the ordinary run. The Workflow is privately invoked after the UTC-day close. A separate candidate run must consume the ordinary archive during the day. Check the live inventory and search projections per yard against the accepted legacy publication, including any higher-priority VIN owners, before issuing daily credit. A local comparison, staged rows or an isolated Postgres test earns zero live days. No new migration or fixed monthly service is required. Meter private R2 reads, Workflow steps and database usage on the real run.

## Retained production evidence

| Capture | Observation | Limit |
| --- | --- | --- |
| Nov 12 independent native archive | 226 committed chunks, 6,848 counted sends. Golden replay matched 2,237 vehicles and 55,925 fields, with Richmond 1,026, Fort Lee 591 and Southside 620. The parser rejected 7 records and deduplicated 25 vehicles. | Exact inventory for that capture. Historical dispatch start times and a closed physical writer day are unavailable. |
| Nov 12 failed attempt at 02:02:59.660 UTC | The public form timed out. Its checkpoint did not advance. Yard and upstream status are unknown. | Excluded from the committed-chunk subtotal. Never omit failed physical attempts from a live journal. |
| Separate Nov 12 photo catch-up | 69 donors, 138 physical responses over 220.672 seconds, from 05:15:01.814 to 05:18:42.486 UTC. YardSmart 302 and S3 200 counts were Richmond 27/27, Fort Lee 19/19 and Southside 23/23. | Two hops per donor in this separate run. Response times do not establish start pacing. |
| Nov 30 00:00–15:00 UTC dispatch export | 17,025 Chesterfield attempts in 543 reports. Catalog 3,183 HTTP 200, YardSmart 2,307 HTTP 302 and S3 2,307 HTTP 200. Project Blob 2,307 HTTP 404 plus 2,307 HTTP 200 and Vercel API 4,614 HTTP 200. | 0 attached yard labels. The source-wide catalog requests count once. Project Blob misses are separate from yard failures. The capture covers a partial UTC day. |

These captures establish zero complete before-and-after rate comparisons. They cannot be combined into a daily allowance. Incremental recurring cost for this offline judge is $0/month.
