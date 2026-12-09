# Dutcher's Heavy Truck Division

See the current [source flags and census floors](provider-coverage-go-live.md).

The `dutchers` source covers supplier 3987345, store 1 at 4495 Cramer Road, Morrisville NY 13408. The native purchased-for-parts page directly links that store. Its Complete Vehicle category is bound to the named operator and yard on every row. The earlier Hollander catalog's quality failure remains held separately.

The November 15 UTC census reconciled 587 distinct native items using both complete year-descending and year-ascending traversals. Since December 5, 2026 any `SortBy` request stops after the top pagination, so each census now reads the unsorted listing and year slices through the shared `HtpStoreCensus` (see the [HeavyTruckParts runbook](heavytruckparts-ingestion.md#enumeration-and-failure-behavior)). The run reads an opening census and a closing census; their rosters, sorted by item, must match exactly, and the store count and native scope must close unchanged. The two listing reads may order items differently.

The listing ends where its own Next links stop: every full page links Next to the following page, and the page without Next ends it (it may be empty only after a full page). Last links follow the listing too: every page except the listing's last page links Last to it. The year slices must hold as many distinct items as the listing has rows. The store page's "Complete Vehicle - N" counter only cross-checks that count. Since December 2 it can lag the listing: on December 3 both orders listed 596 distinct items against a counter of 595, so the counter omits an item and no row repeats; on December 4 HeavyTruckParts West Side, on the same site, listed 627 against 625. Manager decision, December 4 (replacing the December 3 one-item bound): the listing is the authority, and a listing within the larger of 5 items and 2% of the counter (rounded up) is accepted, and the run logs a warning naming both counts and the last page URL. The listing is compared with the counter only after the closing store read matches the opening one; then a larger difference, or a Last link to neither ceil(listing / 25) nor ceil(counter / 25), rejects with both counts. This logic is shared with HeavyTruckParts in `src/server/ingestion/heavytruckparts-listing.ts` and `heavytruckparts-store-census.ts`. Final accounting is 579 accepted donors, seven rejects and one benign duplicate. Four 2020 Freightliner M2 106 items have unresolved overlap with an explicit native retail listing. They remain rejected in the denominator, and their valid VINs remain observed presence. Three other rows have invalid VINs.

The yard point is a Census Public_AR_Current exact-address street-range interpolation, not a rooftop or parcel point. Its actual response is saved in `.scratchpad/provider-coverage/nov14-provider-goal/research/ga_fl_al/refill04/dutchers-census-geocode.*`.

Inventory and yard staging occur only after full opening and closing validation. Durable validation also requires the terminal checkpoint, a 193-donor minimum, and the existing 10% rejection, 25% duplicate and 50% previous-count guards. Optional stock, photos, color, date and position remain nullable. Destinations are native item links restricted to the exact supplier, store and category.

Native GETs have no retries, manual redirects, a 25-second response deadline and a separate 25-second body deadline. The request gate covers the full body and a 4-second completed gap. Durable chunks admit at most eight GETs within the connector's two-minute chunk and one-hour run bounds. Bodies are limited to 2 MiB and serialized checkpoints to 8 MiB. A source failure preserves the previous inventory and checkpoint.

Actual response bytes and closing proof are in `.scratchpad/provider-coverage/nov14-provider-goal/root-dutchers-htp/`. The read-only soak counts and discards inventory and preserves incomplete status at a request cap:

```sh
bun run soak:sources -- --sources=dutchers --cycles=1
```

On November 15, a three-GET check of HTP robots.txt, the store and a
`year_start=2015&year_end=2015` Complete Vehicle search confirmed that year
ranges alone cannot replace pagination for this supplier; the census reads
each slice through its own Next links. The store still reports
587 vehicles. The single-year search already returns the 25-row cap and a
Next link to page 2, so narrowing the year range cannot expose the remainder.
Unlike the smaller C&S store, Dutchers needs pagination to complete its census.
Pagination is retained despite robots.txt disallowing `*?*page=*` because the
year-range route cannot enumerate the full inventory. The client now waits at
least the published four-second crawl delay after each complete response, including failures.
The three requests used the client's existing User-Agent and Accept headers,
with at least 4.1 seconds between completion and the next request. Their full
responses and receipts are replayed offline from
`src/server/ingestion/dutchers-test-fixtures/year-range.json.gz`.
