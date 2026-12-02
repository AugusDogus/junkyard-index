# Replay Wrench-A-Part archives on the parallel stack

The legacy crawl runs one location per checkpoint. The native reader accepts one sealed UTC day with a `/locations` response followed by a complete `/v1/vehicles?locationId=<id>` response for each location, in ascending numeric ID order. Each receipt records the exact URL, HTTP status, Content-Range and Link headers (null when absent), decoded body byte length, and SHA-256. Supply the digest retained independently by the day closer. The reader verifies each body before parsing it.

The reader requires a consistent directory roster across all checkpoints. The publisher requires a verified accepted-run baseline and a complete catalog for every baseline yard. A missing yard, ambiguous inventory, or invalid location metadata leaves the last publication active. The complete source still has to meet the legacy 9,000 vehicle floor, 50% prior-count floor, rejection and duplicate limits, and newest-arrival check. The existing source publisher commits inventory, search cards, facets, and immutable yard receipts in one transaction. It can resume staged parts after an interruption.

Run offline with Bun and disposable Postgres from `edge`.

```sh
bun test packages/crawlers/src/wrenchapart
bun run --cwd apps/hosted/cloud check:wrenchapart-publication
```

The parser test uses four original provider records and one original yard metadata record from the checked-in September fixtures. The Postgres check generates 11,330 vehicle rows across seven yards at the live per-yard counts from the November 30 06:24 UTC export. That export contained 11,632 stored rows, including 302 marked missing. The original HTTP bodies for the full day were unavailable for this rehearsal. The 14 retained Vercel dispatches succeeded, with no per-yard request attribution. The offline publisher has no sender or schedule and the test makes zero provider requests. Daily source parity, shared budget attribution and three consecutive accepted Cloudflare publications require live evidence.
