# River Valley Truck Parts ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

Status on November 12, 2026 UTC: locally qualified from saved public evidence,
unpublished. No production ingestion, index, alert or directory
write is authorized by this qualification.

## Physical yard and active donor scope

The native [Salvage catalog](https://rivervalleytruckparts.com/new-arrivals/?f-condition=nw)
identifies River Valley Truck Parts at 288 W South Tec Drive, Kankakee IL 60901,
phone 815-936-0406. Its source-linked
[business map pin](https://maps.app.goo.gl/nTFtNTPAkUHRpDHS9) resolves to
41.0852855, -87.8751744 in the business `!3d`/`!4d` fields. The map viewport
longitude differs and is not the yard coordinate.

The native `f-condition=nw` filter selects Salvage. The four advertised Complete
retail units use a separate condition and remain outside this traversal. A
source-linked [donor detail](https://rivervalleytruckparts.com/truck-description/?truck=196762)
explicitly says Now Wrecking and repeats the listing VIN, year, make, model,
lot and physical ownership. This is one active-scope control, not a separate
full inventory. The connector verifies a current first-page donor detail at
the start of each crawl.

The shared `truck-parts-catalog` parser handles the fixed TPI card and
pagination grammar also used by White & Bradstreet. Source-owned wrappers
verify River Valley's physical metadata, exact catalog/detail destinations,
and active detail control. Native photos are accepted only from the
`images.truckpartsinventory.com/trucks/24174/` account. Loading images,
placeholders and other accounts become null. No image filename is invented
and the cached replay does not fetch photos.

## Admission and traversal contract

A source-published valid VIN, or genuine pre-1981 serial with an eligible
native year, and native year/make/model are required. VIN decoding does not
fill missing descriptive fields. Required-field rejects retain independently
valid VINs as presence evidence without emitting listings.

Color, stock, photo, source inventory date and yard position are optional.
Missing values and known placeholders stay null. Native lot numbers and valid
photo URLs are preserved. Color, inventory date and yard position are not
published in this catalog and stay null. Lot numbers, CMS IDs and the new
arrivals page name do not establish an arrival date. Engine model is retained
when provided and meaningful.

The first page and active donor detail consume two requests. Each later
nonterminal page must publish the next native Salvage URL. Header and footer
ranges, selected page, page size, native donor links and conditions must agree.
Every card publishes three matching donor-ID links. Each page carries 25
donors except the terminal page, and the terminal raw ID count must equal the
advertised total. Unexpected retail rows, duplicate native IDs, changed totals,
ignored page numbers, partial responses or ownership changes prevent
completion.

Checkpoints retain native IDs, emission/rejection/duplicate outcomes, valid
VINs, canonical YMM identity hashes and semantic page hashes. A resumed chunk
rechecks the previous native page before advancing. A separate terminal
verification phase then re-reads every processed page hash before completion.
Its verification index persists across bounded chunks without emitting donors
again. Changed boundary or prefix evidence requires inspection and a new crawl. Repeated canonical VINs with consistent
YMM emit once and count as duplicates. Conflicting YMM for the same VIN fails
the crawl.

River Valley has one physical yard. Its cumulative terminal rejection limit
remains 10%, and its separate duplicate limit remains 25%. Neither limit is
weakened for incomplete optional fields. Shared validation requires at least
517 unique donors and retains the previous accepted snapshot drift limit.

The default durable chunk permits eight HTTP requests, with an explicit bound
of 2-32. Requests use the shared HTTP client, a 4 MiB complete UTF-8 body
reader, 20-second request/body timeouts, no request retries and a three-minute
chunk timeout. The production request gate permits one request per 1.6
seconds. Native traversal is bounded to 400 pages and 10,000 donors. Callback
failures return no advanced checkpoint.

The count/discard soak driver is `scripts/soak-rivervalley.ts`. A bounded run
that returns `paused` is incomplete and cannot qualify the source. Preserve its
last validated cursor and counters for recovery.
The source runs unless its pause flag serves false.
