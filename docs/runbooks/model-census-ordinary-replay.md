# Replay ordinary Aviation, Scott's, Jim's Import and OEM Auto Recyclers censuses

The existing Vercel connectors remain the physical senders. They share their
existing URG host turns and cooldowns. Aviation reads its own owner, arrivals
and two make directories. Scott's binds the Colorado owner and CC68 catalog.
Jim's Import binds the Sebring owner and compares required donor identity
without optional images during closing. All three read the complete published
model graph. Badges require 95% coverage. Recent accepted model card counts
require 97%, after accounting for falling badges. OEM Auto Recyclers binds
the OH40 catalog to Bluffton. It unions arrivals with the full model graph,
requires 82% badge coverage and re-reads its make directory during closing.
The sealed previous census and arrivals identify departures that require a
short-model re-read.

After production enrollment is authorized, add the intended sources to
`ORDINARY_PROVIDER_RECEIPT_SOURCES` using `aviation`, `scotts`,
`jimsimport` and `oem`. The collector observes existing requests and stores winning
checkpoint segments in private Blob. It does not add sends. A timeout,
unavailable document or failed private write can hold the replay while the
ordinary source continues its existing retry behavior. The existing physical
pacing remains in force, including the shared lane gaps and per-provider
completion gaps of 1.6, 5, 2.5 and 1.6 seconds respectively. OEM
keeps its 40-second request/body deadline, with one physical send per read.

Close a published day as follows.

1. Download the selected parent's exact keys under
   `ordinary-provider/v1/<source>/<legacy run UUID>/`, preserving the
   `<pages-before>-<pages-after>/` subdirectories. Use private local storage.
2. With a read-only Turso connection run
   `bun scripts/rewrite/close-model-census.ts <source> <legacy-run-uuid> <local-receipt-dir> <private-output-dir>`.
   It requires an accepted published parent, the previous accepted terminal
   census, every winning cursor link and the original document bytes.
3. Put the sealed manifest and document objects at the emitted keys in the
   parallel crawl receipts bucket. Seed the verified previous accepted source,
   publication time and qualified yard count before the first publication.
4. Invoke the private `ModelCensusDaily` Workflow with `source`, `day`,
   `legacyRunId`, `manifestSha256` and a separate `candidateRunId`. Use
   instance ID `<source>-<day>-<candidateRunId>`. The native parser rederives
   the required opening and closing reads, compares both model and VIN
   fingerprints with the accepted ordinary source, and publishes the yard and
   search projection in one transaction.

Build with `bun run --cwd edge/apps/hosted/cloud build:model-census-publisher <new-directory>`.
The Worker is private, has no schedule and has no transport for supplier calls.
Its Alchemy stack accepts the verified artifact directory through
`JUNKYARD_MODEL_CENSUS_PUBLISHER_ARTIFACT_DIR`. Current fixed cost is $0.
Capture adds one private upload and verification read per winning chunk, plus
closure custody and replay R2 reads. Measure actual bytes before enrollment.

## Evidence boundary

Dec 2 ordinary parents accepted 2,342 Aviation donors from 457 pages, 978
Scott's donors from 259 pages, 3,655 Jim's donors from 371 pages and 2,141
OEM donors from 388 pages. Their
accepted controls and model checkpoints were available in Turso. The private
original response chains for those parents were unavailable.

Retained response samples matched the ordinary Aviation Silverado model page
(52 cards) and Scott's Acura CL model snapshot (two accepted donors). Jim's
saved opening graph reconstructed 394 reads across 334 models and matched
3,649 ordinary canonical donors. The synthetic Aviation end-to-end proof
replayed 15 documents and projected 781 vehicles through disposable Postgres
with zero supplier requests. OEM's original 45-make directory, 27 Ford
model controls, 60 arrivals and 85 F-150 cards matched the ordinary parser.
The synthetic OEM proof exercised departure-triggered closing, replayed
six documents and projected 801 Bluffton donors with zero supplier requests.
These proofs yield zero qualified live days.

Denton requires evidence of native slash HTTP 301s and their follow-up.
City Motors and Six03 need physical browser request readback, with prior
accepted skipped-detail rules. oeM Garage uses distinct owner, donor detail
and closing contracts. Their recent ordinary accepted runs remain independent
of these four replay adapters.
