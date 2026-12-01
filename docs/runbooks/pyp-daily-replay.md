# PYP daily source replay

The November 30 reconciled inventory contained 72,712 PYP vehicles at 60 physical yards. PYP was the largest remaining source by vehicles, above Row52 (48,164), Pull-A-Part (42,973) and AutoRecycler (33,318). The 16 remaining URG source IDs together had 59,083 vehicles. The ordinary PYP crawler was accepted on all eight days from November 23 through November 30. Its November 30 publication recorded 180 logical pages and zero rejected or duplicate vehicles. The partial-day dispatch export contains no PYP curl attempts, so the physical rate remains unknown.

## Source contract

The ordinary Vercel crawler can upload immutable native bodies and checkpoint links to the dedicated `junkyard-index-native-receipts` Worker. Provision the receiver with the parallel stack's named Alchemy profile and `--stage parallel`. The Worker exposes its workers.dev URL when `PYP_NATIVE_ARCHIVE_KEY` is set to a 32-byte lowercase hexadecimal secret. Configure the same secret on the ordinary crawler. An absent key leaves the receiver private.

The upload address is `https://junkyard-index-native-receipts.augusdogus.workers.dev/v1/pyp/<UTC-day>/<ordinary-run-UUID>/<kind>/<sha256>`. Send a bearer-authenticated PUT with the original bytes. The receiver accepts up to 8 MiB for `bodies` and 128 KiB for `checkpoints`. It writes once under `archive/pyp/` in CrawlReceipts, reads the object back and returns 204 with its quoted SHA-256 ETag. A source-owned day close must separately join the winning checkpoint chain to the accepted ordinary publication before it can write a trusted manifest.

The private Alchemy Workflow reads an already captured day from the project crawl-receipts bucket. Its instance ID must be `pyp-<day>-<runId>`. The payload carries the UTC `day`, lower-case UUIDv4 `runId` and independently retained `manifestSha256`. The Worker exposes no HTTP handler for starting a PYP crawl. This stage adds no timers or external yard requests.

Under `archive/pyp/<day>/<runId>/`, store the manifest at `manifest/<manifestSha256>` and each referenced body at `bodies/<sha256>`. The [manifest schema](../../edge/packages/crawlers/src/pyp/daily.ts) requires version 1, source `pyp`, the same day and run ID, millisecond start and close times, and the original ordered chunks. Each chunk has one directory receipt and 1–30 ordered pages. Each page has its store code, zero-based requested page number and body receipt. Every receipt carries a distinct original attempt UUID, receive time, byte length and SHA-256. The directory body is the native location array extracted from that session. Preserve the complete original Filter response bytes for each page. Keep cookies, verification tokens and bootstrap HTML out of the archive.

The ordinary crawler reopens its session every chunk. The Workflow requires at least 20 valid locations, rejects duplicated or changed store membership, and uses that chunk's yard metadata. Its page validator checks the response's one-based page echo, unfiltered request, 500-row page size and vehicle ownership. A full page requires a successor. A short or empty response finishes that yard.

Under `staging/pyp/<day>/<runId>/`, the Workflow claims the manifest, stages the canonical yards and vehicle pages, then creates `result.json` only after every yard's terminal response. Retries reuse matching checkpoints and verify object digests. A conflicting claim or changed object holds the run. Counts in this result describe staged rows before deduplication. Postgres publication still requires source validation, including the original 5,000-unique-vehicle floor and the previous accepted baseline.

## Historical oracle and live gates

Run `bash scripts/rewrite/pyp-sample.sh` from a checkout with the pinned references and frozen dependencies. The dated Riverside fixture preserves one location and two original vehicle rows from the first page. The legacy decoder and candidate agreed on all 13 yard fields and all 50 vehicle fields. The fixture supplies zero complete original pages, zero complete yard censuses and zero accepted live days.

The full original requests, a sealed ordinary day, an independently reconciled per-yard Postgres publication and complete per-yard physical timing remain outstanding. The prospective Workflow can process such a day when its immutable source receipts are available. It was verified offline against a synthetic archive. Incremental fixed cost is $0/month until deployment.
