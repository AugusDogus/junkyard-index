# Chesterfield inventory qualification

See the current [source flags and census floors](provider-coverage-go-live.md).

## Required fields

VIN or supported older serial, year/make/model, physical-yard ownership, active
availability, complete native traversal and the existing rejection, duplicate
and reconciliation guards are required. Color, canonical stock, photo, source
date and yard position are optional; missing or invalid values become null.
Chesterfield's twelve-digit native stock remains a traversal and ownership
identifier, independently of nullable canonical stock metadata. Explicit HOLD
or CRUSH positions retain their active-availability exclusion; missing or
unknown positions become null.

A missing or invalid photo reference needs no preservation. A valid published
photo still requires verified bytes and readback before emission. Its transport
or storage failure stops the chunk without accepting an advanced checkpoint.
Photo-backed checkpoints retain their existing shape; photo-free checkpoints
store paired null photo hash and native blob identity. Multiple missing photos
do not count as shared image ownership.

## Native traversal

The official [inventory form](https://chesterfieldauto.com/search-our-inventory-by-location)
uses a public make selector followed by a same-session model search:

```text
GET /search-our-inventory-by-location?SelectedMake.Id=<native make ID>
POST /search-our-inventory-by-location?SelectedMake.Id=<native make ID>

SelectedMake=<native make ID>
BasicSearch.ModelId=<native model ID>
BasicSearch.BeginYear=1962
BasicSearch.EndYear=2026
__RequestVerificationToken=<value from the current public form>
```

The current form declares 1962-2026 as its year-input bounds. All 73 published
make directories were collected, yielding 2,138 exact make/model filters.
This required 72 new directory requests and reused the fresh Honda control.
The directory and its native query traversal are complete. A native model-zero control
returns no rows, while a same-session Accord control returns 73 donors. An empty
broad control must not be treated as an empty catalog or used for enumeration.

Search results contain a server-rendered ten-column table. Donor photo dialogs
bind a native stock number and make-prefixed VIN to the corresponding row.
The collector preserves year/make/model, color, body, engine, yard position,
source set-date and published image URLs. It never invents missing stock or
VIN values when a dialog is absent. Position strings remain intact, without
invented section/row/space subdivisions.

The collector uses one session, current form verification tokens, a 1.6-second
request gate, 30-second request timeouts and an 8 MB response bound. Every result
must retain the requested make/model selection and the expected table shape.
An empty result needs the native no-matches confirmation. Unprocessed pagination,
500 or more result rows, changed year bounds, changed cache hashes and transport
failures stop the audit. The row bound is a conservative audit guard, not a
proven provider limit. No failed page is marked completed.

### Yard metadata, overlap and destination

The official form footer publishes the following metadata. Coordinates come
from its business-place directions links. Fort Lee also has a separate address
pin; do not substitute that pin or the map viewport.

| Native yard | Address                  | City / ZIP             | Phone          | Business pin            |
| ----------- | ------------------------ | ---------------------- | -------------- | ----------------------- |
| Richmond    | 5111 Old Midlothian Tpke | Richmond VA 23224      | (804) 233-5481 | 37.5070309, -77.4922793 |
| Fort Lee    | 4855 Puddledock Rd       | Prince George VA 23875 | (804) 732-9253 | 37.2468736, -77.3669944 |
| Southside   | 12910 Genito Rd          | Midlothian VA 23112    | (804) 744-0716 | 37.4510689, -77.6318571 |

A duplicate screen against all 213 published entries found no matching
normalized address and no published pin within 200 meters. This is a directory
screen, not an independent physical-site census.

A refreshed stock-spread sample of 180 donors, 60 per yard, drawn across the
completed catalog had zero exact-VIN matches in Row52 active inventory or AutoRecycler.
Every filtered batch recovered its fresh positive control. The audit completed
18 batches using 38 public requests. Row52 batches contain ten sample VINs plus
the control; a larger initial filter exceeded its documented 100-node limit.
This proves sample non-overlap only; do not claim catalog-wide exclusivity. The
earlier 644-query sample remains in `overlap-controls-bounded644/`.

No direct vehicle URL or persistent matching-inventory GET URL is established.
The public GET opens an empty form; same-session POST returns matching donors.
The VIN is source-verified in native modal attributes but is absent from visible
result text. Stock is visible in the corresponding Pics dialog title. A future
manual destination must say **Search provider inventory**, with this explanation:

> Select make, model and years, find the matching yard, then open Pics and match
> the stock number.

These are native HTML/form controls, not browser runtime QA. Do not imply a
direct vehicle link or instruct users to match a VIN that the page does not show.

All photo URLs retain the provider's published signatures. Earlier fresh photo
controls returned actual donor images through expiring Rails/S3 URLs. The
application's existing URL cache and image loader do not establish durable
delivery after expiry. Full traversal alone cannot resolve this requirement.
Do not strip signatures, construct alternate URLs or publish these URLs as
durable listing images.

### Local application parser and photo delivery

The local [native parser](../../src/server/ingestion/chesterfield-parser.ts)
now reads form directories, complete result tables and stock-bound photo dialogs.
An independent replay of all 2,138 saved searches and all 120 newest-car controls
matches the collector's fields. Only descriptive layout whitespace is normalized;
VIN, stock and signed image URLs are compared exactly. The replay verifies native
response hashes and makes no source requests. This completes the native parser
replay, not a terminal connector crawl.

The local same-session client maintains anonymous cookies and rotating public
form tokens in memory. It rejects changed year bounds, make directories and
unfulfilled filters. A fresh two-request application control at 22:20 UTC found
73 Accord donors, matching the completed traversal with no added, absent or
conflicting identities. No form state is persisted in a durable cursor.

The [photo preservation path](../../src/server/ingestion/chesterfield-photo.ts)
fetches the published references unchanged, follows at most four hops through
the two verified storage hosts and validates complete JPEG or PNG bodies within 4 MB
and 16 million pixels. It decodes the image before preserving the original bytes.
Native filenames vary; the stable blob and variation identities come from the
published Rails tokens, not a guessed filename or a modified signature.

The [photo store](../../src/server/ingestion/donor-photo-store.ts) uses the
existing private Blob service under `donor-photos/<sha256>`, separate from
disposable ingestion snapshots. A write is accepted only after uncached readback
matches its content hash and original bytes. Its public application route is
`/api/inventory-photos/<sha256>` and reads preserved bytes only. Missing or
unavailable storage returns an error, without an expiring-provider fallback.
The route returns immutable responses with the decoded image MIME after verifying
the stored bytes. JPEG and PNG files remain unmodified.

A separate process served all ten earlier donor-bound sample files through the
application response helper with HTTP and sockets disabled: zero network attempts.
The completed catalog has 2,111 distinct primary native blob identities for its
2,111 field-complete donors, with no missing or shared primary identity.
Native blob identity uniqueness does not prove distinct image content across
the full catalog. Private Blob behavior is tested using an injected SDK double;
no live Blob writes, deployment, production image delivery or catalog-wide image
preservation had been performed at that increment. The source is now registered
locally with pause-only source flags; no production flag was changed.

### Resumable connector

The local connector collects the independent newest controls and all native
make/model directories, then processes exact queries within a 16-request chunk
budget. Serialized cursors retain compact donor identity, description and media
hashes, without cookies, form tokens or expiring photo URLs. A resumed partial
page must match its stable fingerprint and prior-row ownership evidence. Changed
pages, contradictory repeated records, shared VINs, native photo identities or
image content stop the crawl. Each yard must remain within the 10% rejection
limit independently. Completion requires recovery of every saved newest control.

Field-complete donors emit only after byte preservation and readback. The
canonical position remains intact in `row`, and the destination uses the manual
search instructions above. Source registration, durable cursors, fetch dispatch,
validation, reconciliation priority and search labels are integrated locally.

## Passive receipts for the private rewrite

The ordinary Node crawler can retain the responses it already consumes. Coordinate the Vercel release and environment change with the operator before setting `CHESTERFIELD_PASSIVE_CAPTURE=true`. Verify the private CrawlBudget deployment accepts the literal query-qualified form URL for GET and POST, including the donor's immutable POST predecessor. Configure the existing server-only `CRAWL_BUDGET_ORIGIN`, `CRAWL_BUDGET_VERCEL_KEY`, private Blob token, and both ordinary crawl evidence settings. Deploy before the start of the UTC day. Keep source admission and candidate yard sends disabled. Restore the previous flag and redeploy to turn capture off. Already-started Workflows stay pinned to their deployment.

- The chunk journal is private Blob `chesterfield-observations/<chunk start UTC day>/<ingestion run UUID>/<chunk UUID>-<SHA-256>.json`. The journal records the native step ID and attempt, requested and resulting cursor hashes, per-socket dispatch IDs and times, countable storage operations, cache hits and donor bindings. Count a dispatch on its sent day even if its chunk crossed midnight. Failed and losing chunks still count. A failed or missing receipt holds the comparison. Retry an archival operation only from the same retained bytes and metadata. Never repeat a yard request for evidence.
- Each successful native response is submitted once to the private observed endpoint. The shared catalog has an empty yard list. Each photo belongs to one of Richmond, Fort Lee and Southside through the original catalog attempt, signed-target digest and stock. Private redirect headers bind subsequent physical hops. A verified cache hit uses private Blob `donor-photos/<hash>` and sends zero yard requests.
- The guarded source checkpoint keeps the winning journal pointer even on a chunk with zero vehicles. At source validation the producer retains ordinary canonical vehicles, rejected VIN observations, counts and the ordered winning pointers at `chesterfield-accepted/<acceptance UTC day>/<ingestion run UUID>/<SHA-256>.json`. Verify the ingestion run's Turso acceptance, ready time and subsequent inventory publication independently. A missing pointer, cursor gap, stale Workflow deployment or absent publication disqualifies that run.
- Reconcile every ordinary native Workflow invocation against the source journal and the original report plans and terminal outcomes under `rewrite/chesterfield-deliveries/v1/`. Verify the independent evidence sink saw the exact reports, including failures, and the complete deployment and source-run history covers both UTC boundaries. The prefix listing alone cannot establish completeness. Preserve the accepted head and all physical journals, delivery records and response bodies through comparison and rollback review. Remove expired private evidence only after the operator's retention window closes.

The flag adds $0/month in fixed services. Variable usage is one private Worker POST per successfully archived native response, storage and database writes for its receipt, and private Blob put plus get for each physical chunk journal and each accepted head. Report plans and terminal outcomes add small Blob writes. Raw HTML and photos dominate transfer and retained bytes. Use actual response counts, byte sizes, retention days and account rates for the monthly total.
