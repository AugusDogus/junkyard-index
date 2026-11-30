# Buyer search load

The November 23–30 archive contains 2,620 successful physical searches and 9,319 subqueries. Only 48 request bodies were complete, covering 31 direct searches and 17 single-query batches. All 2,423 multi-query batches were incomplete. The archive records no effective buyer grants. The 50-entry Vercel sample contains one search-page GET and gives no visibility into browser-to-Algolia requests.

The busiest rolling second, minute and hour contained 27, 70 and 186 physical searches respectively. The archive timestamps have one-second precision. The hourly observer accepts six search templates and up to 64 submissions. Nine historical UTC hours exceeded that limit by a combined 349 requests. The archived data establishes burst sizes. It cannot establish a representative 1x, 10x or 50x replay.

## Prepare a representative window

For a future capture, record the client dispatch time in milliseconds, effective grant, complete query and filter state, and each subquery's position within its physical request. Include page changes, facet and count lookups, and searches that returned no hits. Reconcile the physical request count against an independent archive that brackets the window. Report dropped, truncated, unmatched and ambiguous requests.

For each candidate call, obtain the expected count and ordered visible VINs from an independent behavioral oracle at a fixed inventory revision. Keep the trace and receipts outside Git. Before testing a private Worker, verify the effective grants with test accounts and freeze the deployment and inventory revision. Record cold and warm Worker-side timings, Postgres load and connection counts for the same interval.

## Run the disposable receiver

Start a disposable fixture on a bare IPv4 loopback origin with an explicit port. It must implement `GET /api/dashboard/search`, use the supplied `x-load-fixture-grant`, and return its effective grant, elapsed milliseconds and build identifier in `x-load-effective-grant`, `x-load-receiver-ms` and `x-load-receiver-version`. Its JSON response contains `nbHits` and `hits[].vin`.

Set `corpus` to the physical archive file, `trace` to the paired trace file, and `output` to an existing private directory. The schema in `edge/packages/oracles/src/load-window.ts` defines the trace fields. Each group matches a unique archived timestamp and signature. Its calls cover each source ordinal once. For each call, hash the expected visible VINs in order, joined by a newline, using SHA-256.

    cd edge/packages/oracles
    bun run report:load-traffic "$corpus" "$output/input-census.json"
    bun run measure:load "$corpus" "$trace" "$output" http://127.0.0.1:4100 1 2
    bun run measure:load "$corpus" "$trace" "$output" http://127.0.0.1:4100 10 2
    bun run measure:load "$corpus" "$trace" "$output" http://127.0.0.1:4100 50 2

At 10x or 50x the driver compresses the original intervals by that factor. Calls due together share a timer. The driver measures dispatch lag with a monotonic clock. Each passing level sends every call once. The last argument sets the in-flight limit (1–12). The driver stops when a scheduled request would exceed it, dispatch falls over 10 ms behind schedule, a response exceeds 2 MiB, or a request takes over 15 seconds. It accepts at most 25,000 calls per window of up to 48 hours and checks every response's grant, total count, visible count and ordered VIN digest. A passing level requires one receiver version and a receiver p95 at or below the archived processing-time p95 for the latest UTC search day.

Run levels in order in the same directory. Restarting a completed level reuses its passing receipt with zero sends. A failed receipt or a start marker without a receipt stops that run. Preserve the files, confirm all outstanding receiver work has drained and use a fresh directory for a new sequence. A release change between levels invalidates the comparison.

## Estimated cost

The local fixture costs $0/month. As an example, a 48-hour window of 1,475 physical searches with one candidate call per physical search produces 4,425 calls across the three levels. With two billed Worker invocations per call and 50 ms CPU per invocation, the totals are 8,850 invocations and 442,500 CPU-ms. At $0.30 per million requests and $0.02 per million CPU-ms, the estimated Worker charge is $0.0115 before allowances. Database and telemetry usage require separate measurement on the target deployment.
