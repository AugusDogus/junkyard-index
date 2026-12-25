# Nevada Pic-A-Part ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

Source: `nvpap`. North Las Vegas (`1074`) and Henderson (`1075`) remain
paused only when `ingestion-source-nvpap` serves false. They are separate
physical yards from published Pick-n-Pull Carson City and Sparks.

## Enumeration contract

The official [vehicle availability page](https://nvpap.com/part-interchange.html)
POSTs URL-encoded `makes=0`, `models=0`, `years=<year>`, `beginDate=` and
`store=<1074|1075>` to `/wp-json/pt1/v1/vehicle-stock`. Zero means any.
Responses contain six decimal digits, a newline, exactly that many HTML
characters, then JSON `search_results`. HTML and JSON must agree on row count,
year, VIN, make/model, physical store and stock identity.

Broad results cap at 200 and publish no independent total or next-page token.
The native model directory is incomplete: live inventory includes names such
as `FORD E250 VAN`, `FORD F150 RAPTOR` and `CHEVROLET 10 VAN` that are absent
from its model lookup, as well as year 2026 beyond its directory's year range.
The earlier 361-query make/model crawl found 3,299 records but failed to recover
18 known records. Do not reuse that strategy or guess model aliases.

Enumerate every canonical year, 1886 through 2100, separately for each store.
Fail if a year reaches the 200-row cap. At each yard's start, retain the broad
result's stock/VIN identities as positive controls. Every control must recur in
the year union before that yard can finish. Controls include incomplete donors,
so rejecting their fields does not excuse losing them during enumeration.

A full crawl uses 432 native queries: one broad query and 215 years per yard.
Normal checkpoints contain at most 16 native queries and refresh official yard
contact metadata. Queries are gated at 1.6 seconds. Requests time out after 20
seconds, with at most two retries for retryable statuses/timeouts. HTTP 403 fails
immediately. A checkpoint has a three-minute outer timeout. A failed checkpoint
returns no advanced cursor. Empty years require the native explicit empty-state
markup, not an absent table or empty response.

## Field quality and yard identity

Listings require a validated VIN or genuine pre-1981 serial, year, make, known
model and verified physical yard identity. Color, display stock, photo, set-date
and yard position are optional. Preserve valid published values; absent or
unusable optional values become null without rejecting the donor. Unknown or
burnt colors, invalid dates/positions and placeholder or untrusted images do
not become fabricated replacements. Unknown models and invalid VINs still reject.

Photo URLs must match the trusted origin and the donor's native stock under
`/photos/preview_photos/`. Preserve valid source calendar dates at UTC midnight;
they do not establish acquisition timestamps. Native stock remains required
and yard-prefixed in the HTML/JSON protocol because it identifies broad-query
controls and year-partition parity. Nullable display stock does not permit a
missing, duplicated or contradictory traversal identity. Optional engine, trim,
transmission, section, space and parts/pricing links remain null.

A row whose JSON store id, requested year, store cell, stock format or yard
prefix fails rejects the whole page and fails the source run, because those
prove which yard and year partition the page is. A row whose VIN button count
or value, year cell or model cell contradicts its JSON is withheld as one
rejected donor and the rest of the page is kept; its VIN is presence evidence
only when the VIN button agreed, and it still clears its broad control. The
10% rejection limit fails the yard if such rows spread. Both messages name the
row index, the failed check, the JSON tuple and the raw HTML cells; a withheld
row is logged as a chunk warning. No evidence is saved for this source, so
re-POST the same store and year to see whether the row persists.
A model-cell mismatch that only differs in spelling or spacing points to model
cell normalization; that relaxation needs owner sign-off before it ships.

Required-identity rejects only provide independently valid VIN presence evidence.
Each yard must finish with available listings and at most 10% rejection. Counters
and unmatched broad controls survive checkpoint resumes. Existing shared
duplicate, rejection and prior-run drift safeguards apply, with a minimum of
1,092 complete vehicles for the two-yard source.

Native `?p=<base64 JSON>` links restore the yard's vehicle-stock search with
any manufacturer/model/year. Payload:
`[store,1,"-2",-1,-1,-1]`. The string `"-2"` is the native all-dates choice.
Preserve raw base64 padding: the source uses `atob` on the URL substring and
does not percent-decode it. Browser QA found that these links restore the yard's
form but display no vehicles: `c1RenderInStockVehiclesByType` returns early when
year and model are unset and no begin-date is present. The shared
`VehicleDestination` helper therefore uses **Search provider inventory** with
make/model, VIN and yard matching instructions on cards, emails and Discord.
The action opens the verified search entry point, consistent with existing
manual-search providers. No result list or individual donor link is promised.
Do not combine any manufacturer/model with a specific year in these links:
the site's `c1selectYear` can switch into parts mode and access a nonexistent
make/model directory entry. The supported all-year payload follows the site's
`c1BuildUrlQueryString` and `c1LoadHistoryItem` code. Executing the published
loader and selector methods with UI methods stubbed restored both yard IDs,
vehicle-stock mode and an empty begin-date, but omitted the rendering guard.
Interactive QA also proved that a published Lincoln / `& TOWN CAR` model link
loads actual donor rows. Such links are not available for all source model names,
so they are not assumed for every donor. Native results retain their 200-row cap.

Official address and phone checks use the structured department directory at
[contact.html](https://nvpap.com/contact.html). The official location modal also
publishes `info@nvpap.com`.

| Yard                  | Official address                                | Phone        | Verified business pin    |
| --------------------- | ----------------------------------------------- | ------------ | ------------------------ |
| North Las Vegas, 1074 | 5100 N. Lamb Blvd. #5, North Las Vegas NV 89115 | 702-643-1776 | 36.2527229, -115.0794377 |
| Henderson, 1075       | 110 W. Rolly Str., Henderson NV 89011           | 702-565-1414 | 36.0565206, -115.0027763 |

Pins were verified November 11 against named Google business results with matching
street addresses and phones. Do not use the modal's map viewport centers.
Henderson's official embed contains a malformed place identifier. An address
lookup returned the matching named business instead. Google labels its postcode
89015; preserve the official site's 89011 and do not silently rewrite it.

## Qualification

A quality decline must fail the source instead of silently omitting a yard.

```sh
bun run soak:sources -- --sources=nvpap --cycles=1
bun test src/server/ingestion/nvpap-parser.test.ts src/server/ingestion/nvpap-connector.test.ts
```
