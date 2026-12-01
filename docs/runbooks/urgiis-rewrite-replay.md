# URG IIS offline census replay

Lambert Auto Salvage (MS06, Booneville, MS) and Norb's Auto Salvage (EE91, Denmark, WI) publish separate IIS catalogs. The replay compares the new crawler with the pinned Junkyard Index connector on archived native HTML. Each yard has **0 of 3 consecutive accepted daily runs** on the new stack.

## Reproduce the comparison

Populate the pinned references, install the frozen dependencies in both the legacy reference and `edge`, and set `private_archive` to the original `jyi-urg-qualify` directory. It contains the November 16 request ledger, HTTP headers and bodies, and ordered census files. Use a fresh private output directory.

```sh
umask 077
prepared=$(mktemp -d)
python3 scripts/rewrite/urgiis-dispatches.py "$private_archive" > "$prepared/physical-receipt.json"
bash scripts/rewrite/urgiis-golden.sh "$private_archive" "$prepared"
bun run --cwd edge/packages/oracles judge:urgiis-crawl "$prepared"
```

The first command after setup checks the original HTTP bodies, receipt metadata, and ordered documents against the pinned physical request fixture. The golden generator executes the pinned connector in batches of at most three captured pages with network fetch disabled. The candidate independently reads each expected request in order and rejects missing documents, trailing documents, ownership changes, and incomplete closing controls. The judge verifies SHA-256 for both the complete expected publication and the native input.

| November 16 qualification | Lambert | Norb's |
| --- | ---: | ---: |
| Physical client attempts | 612 | 783 |
| HTTP responses | 612 | 778 |
| HTTP 200 / HTTP 500 / DNS failures | 611 / 1 / 0 | 778 / 0 / 5 |
| Separate bin-proof responses | 0 | 4 |
| Archived census responses | 611 | 774 |
| Completion-to-next-start gaps under 3,500 ms | 25 | 62 |
| Shortest such gap in milliseconds | 3,186.779 | 3,186.747 |

Norb's November 16 directory advertised two broken model links. Its original capture published 8,864 vehicles. The pinned provider requests literal ampersands for the Chrysler Town & Country and Lincoln Town Car model pages. The corrected replay uses two HTTP 200 responses from the separately pinned November 17 probes, adding 86 accepted vehicles. The original stream fails the candidate reader at request 228 because the requested URL differs. The two recovered responses belong to November 17 and earn zero November 16 request or pacing credit.

| Pinned reference and independent candidate | Lambert | Norb's |
| --- | ---: | ---: |
| HTML bytes consumed | 104,708,347 | 119,743,102 |
| Legacy chunks | 545 | 702 |
| Makes / models / arrivals cards | 47 / 512 / 12 | 51 / 667 / 46 |
| Opening-to-closing badge drift, makes / models | 0 / 0 | 0 / 0 |
| Platform-unreachable / advertised | 24 / 9,440 | 16 / 10,258 |
| Records processed | 9,323 | 10,296 |
| Qualified placeholder exclusions | 0 | 400 |
| Rejected observations | 329 | 903 |
| Duplicate observations | 9 | 43 |
| Accepted vehicles, all from model evidence | 8,985 | 8,950 |
| VIN entries protected from removal | 22 | 22 |
| Compared vehicle fields | 224,625 | 223,750 |
| Vehicle, yard, protection-list or accounting mismatches | 0 | 0 |

The judge compares every field of every vehicle in publication order, both complete yard records and both ordered lists of valid VINs observed on rejected records. The previous-count floor, contamination checks and 1% platform-unreachable ceiling apply independently to each yard. The replay measured 655,732 KiB peak RSS for the local Bun judge, including both expected publications. Worker CPU, memory and startup still require live measurements. The archive exercises the full census. Daily incremental refresh, checkpoint recovery, durable publication and independent database counts remain open.

## Physical dispatch budgets

The November 30 production capture from 00:00 to 15:00 UTC records 188 sends to `www.lambertsalvage.com` and 273 to `norbsauto.com`. All 461 lack explicit yard labels. Each host is dedicated to its respective physical yard. The capture records zero 403s, 429s, challenges or unanswered sends for these hosts. It covers part of one day.

Both stacks must charge every physical attempt, including retries, to one shared yard budget per host, respect its cooldown, and allow at least 3,500 ms from response completion to the next send. The legacy incremental estimates project 184.3 and 218.1 requests per day respectively during the first week. Derive daily ceilings from complete production host-day receipts and verify both stacks together before allowing independent yard traffic.

Local replay adds $0/month to Cloudflare, PlanetScale, Vercel, Turso and Algolia. It creates no remote resources.

## Remaining active tenants

The pinned legacy source at `564e6ffc2515cf14820ade8c9c727e0bf88ec004` registers nine site-attributed tenants. The seven below retain complete native qualification graphs in `src/server/ingestion/urgiis-test-fixtures`. The legacy generator runs the pinned connector to completion in chunks of at most three reads. The edge collector independently follows opening ownership, native model directories and closing controls. Both read archived HTML. The legacy generator also records the URL and body digest of each later probe used in a replay.

| Tenant | Physical yard | Legacy reads | Legacy accepted | Edge result |
| --- | --- | ---: | ---: | --- |
| Eagle, EE52 | eagle-martinsburg | 364 | 1,450 | Held at response 94, Chevrolet Equinox |
| Linder's, MA09 | linders | 513 | 3,274 | Exact match |
| Chuckran, MA23 | chuckran | 498 | 3,671 | Exact match |
| Ace Auto Parts, MN25 | ace-st-paul | 423 | 3,070 | Exact match |
| Chuck's, PP42 | chucks | 502 | 2,623 | Exact match |
| Higgins, CA22 | higgins | 317 | 1,477 | Held at response 121, Ford Escape |
| R. Stroud's, NC62 | stroud | 529 | 3,280 | Exact match |

The five matching historical censuses contain 15,918 vehicles and 397,950 vehicle fields. The complete yard records, publication order, protected VIN lists and accounting also matched. Repeating the comparison from serialized checkpoints yielded the same results. Ace and Chuck's each use two successful literal-ampersand probes. Eagle's legacy replay includes the original empty Atlas response and its separately captured retry. These probes earn no same-day dispatch credit.

Eagle's Equinox badge advertised 52 donors and its model page returned 30. Twelve other Eagle models also returned exactly 30 against larger badges. Higgins' Escape advertised 34 and returned 30. Both legacy publications passed their own gates. The candidate holds each yard at its first such response and retains the model receipt. A checkpoint retry consumed zero additional native documents. A complete, independently attributable response or enumeration for the affected models is still needed.

Run in a credential-free environment with dependencies installed in both checkouts and network disabled. The output path must be new. The second command exits 1 for the two held yards and reports all seven results.

```sh
bash scripts/rewrite/urgiis-active-golden.sh "$private_output"
bun run --cwd edge/packages/oracles judge:urgiis-crawl "$private_output" \
  eagle linders chuckran ace-st-paul chucks higgins stroud
```

All nine generic yards have **0 of 3 consecutive accepted daily runs** on the new stack. These comparisons use archived qualification data, across multiple collection dates. A daily incremental run, shared dispatch receipts and publication to the independent database still require separate evidence.

## Bespoke IIS source attribution

The pinned active-source registry, the native clients and the physical yard configurations identify seventeen additional source IDs with their own collectors. Sixteen hosts appear in `shared-provider-host.ts`. Washington U-Pull-It also consumes the IIS U-Pull table on `go2upullit.com`. Together these sources own 22 physical yards. The table records code-level attribution only.

| Source ID | Native evidence and physical yard codes |
| --- | --- |
| allied | KK25, weare |
| aplus | QQ91, nicholasville |
| aviation | Tucson owner/contact and stock-bound az30 images, tucson |
| calton | MM28, elkridge |
| central | DD15, franklin |
| chaz | MD08, taneytown |
| denton | KS12, yard KS12. The Autoland alias belongs to the same Carbondale yard. |
| jimsimport | NN38, sebring-import |
| northwest | AK01 and native home declaration, anchorage |
| oem | OH40, bluffton |
| pratt | AR18, hoxie |
| scotts | The native declaration is `CC68,XX00`. Own-yard evidence binds CC68 to fort-collins. |
| alln1 | MO42, Kansas City |
| grandpajohns | WI25, Green Bay |
| midway | MO38 Muncie, MO09 Liberty, OO95 Tulsa. The shared mo06 photo bucket spans yards. |
| pickapartva | TT87 Fredericksburg, UU81 Stafford |
| upullitwa | JJ65 Pasco, UU43 Yakima, UU44 Kennewick |

The 17 separate collectors have their own pagination, donor identity, continuation and closing rules. For example, the Pick-A-Part Virginia archive retains one of six date-tie search responses for its November 12 census. Its test constructs the remaining searches. Those constructed responses cannot establish archived publication parity. Washington's checked-in single-page fixture cannot close its three-yard census.

Chesterfield's Richmond, Fort Lee and Southside catalog and YardSmart photos belong to its separate handoff. Chase N Cars owns the separate Tulsa paired workflow. Midway OO95 is a distinct physical yard. Vander Haag's uses shared HTML helpers with its own inventory-card grammar. The eleven cut generic tenants, including Lentini's former seller-attributed Ringoes and Port Murray yards, are excluded from the active roster.

Monthly recurring cost for these archive replays is $0. The runner provisions no production resources.
