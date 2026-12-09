# C&S Truck Sales & Salvage ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

The `cstruck` source adds South Dakota's first provider: C & S Truck Sales, LLC, a self-described truck salvage yard at 24988 350th Ave, Pukwana SD 57370, phone 605-894-4100. Its operator website says it is an auto salvage yard and sells out-of-commission trucks for parts. This is heavy-truck inventory, with limited value for passenger-car searches.

The approved policy admits HeavyTruckParts.net Complete Vehicle listings as donor vehicles for this salvage yard, as for Dutchers. The generic Vehicle For Sale heading does not imply a retail exclusion for this supplier. Most records say CAB & CHASSIS, have no price and show only the supplier logo. Previous research found VIN-linked parts on five of 18 sampled trucks. This catalog is a subset of the yard's vehicle registry; it does not claim to enumerate unpublished registry stock numbers.

The November 15, 2026 live census reconciles 64 distinct supplier 7131988/store 1 items to the store's independent Complete Vehicle count. Two actual passes return 10, 22, 13 and 19 records for 1970-1998, 1999-2003, 2004-2006 and 2007-2027. It accepts 59 vehicles, rejects five (7.8125%), and has zero duplicates or exclusions. Rejects remain in the denominator:

- Item 6130: post-1981 GMC military serial C531-01398.
- Item 6899: truncated 16-character VIN 1XPHDPX1CD155653.
- Item 4763: VIN 1HSHXAHR8SJ049429 fails its check digit and was verified as a wrong-year listing.
- Item 8249: VIN 3C63RRGL9LG210160 was independently verified as a RAM, but the native listing says UD TRUCK UD1200. It is quarantined without repairing the native make/model.
- Item 6692: a Transcraft trailer labeled TRAILER, with description FLATBED.

The valid identities on rejected records protect observed presence. The partial-decode Freightliner 1FUPUXZB51PG05636 has a valid VIN, year and make and remains eligible. Native model wording is preserved. Engine and transmission are retained when present. Logos become null images. Stock, arrival date and yard row remain null. Each vehicle links directly to its native `/item/.../Vehicle-For-Sale/7131988/1/{id}` destination.

Coordinates 43.760066942433, -99.182783487055 come from a unique Census Public_AR_Current match for the published address. This is street-range interpolation on TIGER 199152457, right side, range 24998-24900, not a parcel or rooftop point. The original Census response is saved with the other evidence.

The collector reads the opening store count, an opening census, a closing census and the closing store count. Since December 5, 2026 any `SortBy` request stops after the top pagination, so each census reads the unsorted listing and year slices through the shared `HtpStoreCensus` (see the [HeavyTruckParts runbook](heavytruckparts-ingestion.md#enumeration-and-failure-behavior)). On December 9 the 64-row listing held only 57 distinct items (page 2 repeated seven page 1 items), and three seeded slices of 22, 23 and 19 items held all 64. The opening and closing rosters, sorted by item, must match exactly; the two listing reads may order items differently. The listing's row count is authoritative. The store's Complete Vehicle counter is a cross-check shared with HTP and Dutchers: since December 2026 it can lag the listing, so a roster within the larger of 5 items and 2% of the counter is accepted with a run warning naming both counts and the last listing page, and a larger difference is rejected. The opening and closing counter reads must still match each other. Only exact supplier/store listing and year slice controls are followed; inquiry routes are never requested. Year slices reach placeholder years from 1000 to 9999; an item with no four-digit year stops the run. Missing or unsupported required fields remain individual row rejects under the 10% quality guard.

No vehicles, yard, accounting or presence emit until all closing identities, metadata, destinations, ranges, pagination and store counts match, and the roster sits within the store count tolerance. Checked cursors reconstruct the exact traversal frontier and bind request/byte accounting, supplier scope and previous accepted count. Terminal resume emits nothing and makes no requests. Shared validation enforces a 19-vehicle floor, 10% rejection and 25% duplicate ceilings, plus the previous-count 50% drift guard before reconciliation.

The HTTP client and parser are shared with Dutchers without changing its source key or enumeration policy. A process-wide shared-host semaphore covers complete responses and a completed four-second gap, including failures. Each chunk allows eight serial GETs, a 60-second pause budget checked between requests and a four-minute deadline. Whole-run bounds are 40 requests, one hour, 2 MiB per response and 4 MiB per checkpoint. The December 9 census costs fourteen GETs: two store reads and two censuses of three listing pages and three slices. Requests require unredirected complete HTTP 200 HTML and do not retry. A block, ownership change, unsupported scope, incomplete count or quality failure preserves prior inventory and the last validated checkpoint. Inspect saved evidence before restarting.

`src/server/ingestion/cstruck-test-fixtures/native.json.gz` contains all 16 original public responses. `receipts.json` records their URLs, HTTP statuses and request timestamps. Qualification used 13 HTP requests (including robots, the ascending check and an empty-range check through the production client), two operator requests (robots and homepage), and one Census request. Requests were serial with at least 4.1 seconds after completion; the operator homepage was requested only once, respecting its 60-second crawl delay. Tests replay offline and never contact these services.

The count-only soak discards vehicles and returns a paused checked cursor at its GET cap:

```sh
bun run soak:sources -- --sources=cstruck --cycles=1 --max-pages=40
```

This is a live diagnostic. Do not run it as part of offline tests. `ingestion-source-cstruck` pauses ingestion when it serves false. Qualification does not enable, deploy or merge this provider.

Three additional paced production-client requests verified unfiltered ascending catalog pages 1, 2 and 3 (25, 25 and 14 unique items). Their bodies are saved as `unfiltered-1` through `unfiltered-3`; offline closing replay reuses these bodies. No additional live closing census was requested.
