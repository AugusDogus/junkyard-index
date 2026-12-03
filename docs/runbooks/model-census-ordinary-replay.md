# Replay ordinary model censuses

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
short-model re-read. Denton binds KS12 in Carbondale, unions arrivals and
closes its ownership pages, make directory and short model controls. Its
receipt preserves the original slash HTTP 301 body and Location alongside
the separate follow-up when the ordinary connector encounters one. City
Motors and 603 Auto Salvage use browser GETs and carry unchanged donor
records from their accepted predecessor between six-day sweep reads. Replay
checks that selection against the sealed predecessor, plus City Motors'
catalog photo drift and 603's opening contact and closing donor articles.

After production enrollment is authorized, add the intended sources to
`ORDINARY_PROVIDER_RECEIPT_SOURCES` using `aviation`, `scotts`,
`jimsimport`, `oem`, `denton`, `citymotors` and `six03`. The collector observes existing requests and stores winning
checkpoint segments in private Blob. It does not add sends. A timeout,
unavailable document or failed private write can hold the replay while the
ordinary source continues its existing retry behavior. The existing physical
pacing remains in force, including the shared lane gaps and per-provider
completion gaps of 5 seconds for Scott's, 2.5 for Jim's Import and 1.6 for the
other sources. OEM keeps its 40-second request/body deadline. Denton keeps
its 20-second deadline, 2 MiB body cap and 2,048-request ceiling. City Motors
and 603 preserve their existing Kernel session caps, document deadlines and
send routes. For browser document receipts, require unique physical CDP GET
evidence and the ordinary HTML body. The catalog's exact City Motors
pagination query is permitted. The City Motors Cloudflare bootstrap and
603 navigation subresources remain in ordinary traffic accounting outside
the winning inventory document archive.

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
Scott's donors from 259 pages, 3,655 Jim's donors from 371 pages, 2,141
OEM donors from 388 pages, 2,240 Denton donors from 341 pages, 183 City
Motors donors from 40 pages and 973 603 donors from 178 pages. Their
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
Denton's original 39-make directory, 12 Kia controls, 16 arrivals and 21
Forte cards matched the ordinary parser. The synthetic Denton proof verified
two native slash redirects and their follow-ups, rejected changed redirect
evidence, and projected 820 donors through disposable Postgres. The 603
parser matched 1,025 saved original bodies and its independent 973-donor
oracle. A warm replay of those bodies with synthetic browser evidence took
178 physical document receipts and projected all 973 donors. A synthetic
two-page City Motors fixture exercised carried records and closing photo
drift, using 24 documents to project 64 donors. Browser replays reject
duplicate physical request IDs. These offline proofs provide zero qualified
live days.
