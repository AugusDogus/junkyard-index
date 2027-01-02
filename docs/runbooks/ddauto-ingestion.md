# DD Auto & Salvage ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

Status on November 12, 2026: locally qualified for the Logan main parts yard.
The production connector replay emitted 67 unique donors from 68 explicitly
active main-yard rows. One invalid identity was rejected. Shared source
validation accepted this terminal snapshot. No production inventory was written.

## Physical owner and inventory scope

The official [self-service page](https://www.ddautoandsalvage.com/self-service-parts-yard)
identifies DD Auto & Salvage at 1976 West 200 North, Logan UT 84321,
phone 435-787-1204. It links the public
[DD Auto Parts Cars inventory](https://dd-auto-parts-cars.glide.page/dl/17171d)
and describes it as current and upcoming parts cars inventory.

The official Wix SEO context publishes the matching street address and
coordinates together: 41.7355957, -111.8810324. The source and location codes
are `ddauto` and `logan`. Each crawl verifies the official address, coordinates,
phone, inventory claim and Glide destination before accepting inventory.

The native status legend explicitly defines `Parts` as vehicles in the parts
yard that are available to buy parts from. Only that status is admitted.
`Premium Lot` is a separate lot viewed by appointment, so it is excluded from
the qualified main yard. `NOT AVAILABLE` and `Killed` are excluded. Unknown or
missing statuses on nonblank donor rows block the snapshot.

## Native transport and complete enumeration

The public Glide app is `Ws6yVYonyVyaoiyrIvyP`. Its native donor table is
`native-table-hCt5Yx92WXW37h62Gc99`, named `Parts List hotmail`.
Since December 2026 the table lives in Glide Big Tables, which the public browser
reads with `executeQuery`. The GCS baseline and the old Firestore copy miss later
updates and must not be used.

### Transport

Cloudflare answers HTTP 403 to Glide requests made outside a browser, also
through the residential proxy (January 1, 2027). So each crawl opens one
[TinyFish](https://tinyfish.ai) browser (`tinyfishBackup` in
`backup-yard-browser.ts`), loads the Glide app in it, and sends the Glide
requests from inside that page with `fetch`.

- If the Cloudflare check appears, the open script clicks its box 8, 16 and 26
  seconds after the page loaded and waits up to 40 seconds in all. The script is
  the one the [URG backup](kernel-yard-reader.md#the-backup-browser) uses. The
  check did not appear in the tests on January 1, 2027.
- The browser is stopped (`DELETE /<session_id>`) as soon as the read ends, also
  when it fails or is cancelled. If TinyFish does not confirm the stop, the crawl
  logs a warning, and the browser ends by itself after 300 seconds without use.
- The key is `TINYFISH_API_KEY`. Without it, or when TinyFish gives no browser
  (HTTP 402 means that the account has no credit), the crawl fails with that
  reason and the previous inventory stays. The URG backup uses the same account;
  the [Kernel runbook](kernel-yard-reader.md#the-backup-browser) says how to read
  its balance.
- It costs $0.002 a minute, its traffic included: about $0.02 a month at one
  crawl of 21 seconds a day. The rehearsal below used 12 seconds.
- The yard's own page is read with a plain request through `INGESTION_PROXY_URL`,
  and the published app snapshot with a plain request to Google's file store.
- `ddauto` runs only in the crawler container, since the HTTP Worker cannot drive
  a browser. It is in `CONTAINER_ONLY_SOURCES` in both
  `edge/apps/hosted/cloud/src/ingestion/worker-http-sources.ts` and
  `scripts/ingestion-http-worker/container-only-sources.ts`, and the Worker build
  leaves its connector out.

A live rehearsal on January 1, 2027, which published nothing, read 177 donor
rows in 12.5 seconds: 87 admitted, 88 excluded, 2 rejected (2.25% of the 89 main
yard rows) and no duplicate VINs. TinyFish confirmed the stop (HTTP 204).

### Requests

The connector performs five gated requests for one atomic catalog checkpoint,
after the gated opening of the Glide app:

1. Read the official physical-owner page, before any browser is opened.
2. Read Glide's public `getAppSnapshot` metadata and validate the exact native
   table, public access and required field/count-column bindings.
3. Read its source-published app snapshot and validate disabled authentication,
   the all-vehicle view/table binding and explicit availability legend.
4. Query the live Glide Big Table with `executeQuery`, unfiltered and unsorted,
   as the Glide player does.
5. Recheck the public schema/publication signature to block contract drift.

The query requests 501 rows and accepts at most 500. Reaching the extra row
fails closed. A continuation, or a row count other than the table's own, blocks
the snapshot.

The native make directory independently publishes total, main-yard, Premium
Lot, combined-parts and unavailable/killed counts for every make and for
`Total`. All five counts must reconcile for every make and the complete donor
table. Wholly blank presentation rows are ignored. A partial donor row is
never treated as a blank presentation row. The currently inspected public view
has a 300-row limit, so more than 300 nonblank donors requires requalification.

The fresh native Firestore query at `2026-11-12T05:19:49.515828Z` returned 304 native
documents: 264 donor rows and 40 blank presentation documents. Every one of
the 2,376 displayed cells matches the separately saved 264-row browser table.
The browser shows 36 blank rows because its view limit omits four additional
blank native documents. No donor is omitted by that limit in this evidence.

## Field contract and quality

Admission requires a genuine modern VIN or supported older serial, a native
four-digit year from 1886 through 2100, and usable source make/model. The
existing `inventoryVin` contract applies. Source YMM is preserved, including
source-year discrepancies. No VIN-derived year, repaired VIN or guessed model
is substituted.

Color is optional. Valid published values survive normalization; absent or
unusable color becomes null. The native `FYX7j` binding must remain a public,
non-user-specific native string column labeled `Color`. Missing, renamed,
malformed or protected bindings yield null color without rejecting donors.
The inspected table publishes no genuine stock,
yard position or associated donor photo, so these fields remain null. Native
Glide row/document IDs are traversal identities, not stock numbers. Purchased
and estimated available dates are not actual set dates, so `availableDate` is
null. Make logos and Facebook links are not substituted for donor photos or
verified donor details. `detailsUrl` uses the verified all-vehicle inventory.

Duplicate valid active VINs/serials and active/inactive identity contradictions
block the full snapshot. Repeated inactive identities are excluded. A rejected
YMM with an independently valid identity supplies presence evidence only.
The saved invalid 15-character Nissan identity supplies no presence VIN.

The unchanged rejection limit is 10%, measured against active main-yard rows.
Excluded Premium Lot and unavailable/killed rows cannot dilute that denominator.
Shared validation uses a 22-vehicle source minimum and the existing duplicate,
count-drift and reconciliation guards. No partial table can reconcile inventory.

| Native status | Rows | Result                                       |
| ------------- | ---: | -------------------------------------------- |
| Parts         |   68 | 67 admitted, one required-identity rejection |
| Premium Lot   |   20 | Excluded, separate lot unresolved            |
| NOT AVAILABLE |  147 | Excluded                                     |
| Killed        |   29 | Excluded                                     |

## Checkpoints and recovery

The strict cursor has `start` and `complete` phases. The connector validates
the entire read before invoking callbacks and returning a terminal cursor.
A complete cursor performs no requests. Callback failure returns no advanced
checkpoint. A complete catalog reports one processed page.

Requests are gated at 1.6 seconds, with 20-second request/body limits and no
automatic retries of an answered request. Only complete HTTP 200 responses from the verified endpoints
with the expected MIME are accepted. Redirects, partial ranges, invalid UTF-8,
body-length mismatches and bodies over 4 MiB fail closed. The catalog deadline
is three minutes. On failure, retain prior accepted inventory and inspect the
native source before restarting at `start`.

Local qualification must
not write inventory to production.

Focused tests cover required identity, legacy serials, optional nulls, physical
ownership, private or changed app contracts, native counts, read consistency,
query bounds, active duplicates, rejection denominator, callbacks and HTTP/body
boundaries.
