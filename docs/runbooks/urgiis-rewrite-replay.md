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
