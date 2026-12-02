# Pull-N-Save native publication

The ordinary Vercel workflow remains the only sender. After the day's request headroom and cooldown are verified, `PULLNSAVE_PASSIVE_CAPTURE=true` on the production workflow retains the same selector GET and catalog POST bodies with socket receipts. Capture adds no provider request. A failed capture leaves ordinary publication available and holds the candidate day.

The legacy inventory commit emits `Retained published Pull-N-Save archive` with the immutable private Blob pathname and SHA-256. The archive contains the accepted run's winning chunk receipts, terminal counts, VIN-to-yard digest, and commit clock. Read the same accepted source run from Turso using its run ID and inventory publication status. Use the parent `commit_started_at` and `inventory_published_at` in milliseconds for the Workflow inputs.

Copy the unchanged approved Blob bytes to private `CrawlReceipts` R2 under `archive/pullnsave/<UTC-day>/<run-id>/ordinary/<sha256>.json`. Verify the copied hash. Start `PullNSaveDaily` on the private `alchemy.pullnsave.ts` parallel stage with instance ID `pullnsave-<UTC-day>-<run-id>` and this payload shape.

```json
{
  "day": "YYYY-MM-DD",
  "runId": "<accepted-run-uuid>",
  "closureSha256": "<approved-archive-sha256>",
  "ordinaryClock": {
    "commitStartedAt": 0,
    "publishedAt": 0
  }
}
```

The Workflow reads R2 and Postgres only. It checks the accepted clocks and each physical GET or POST receipt before comparing the native VIN-to-yard digest and publishing. The preceding accepted source baseline must already be in Postgres. Replaying a closed run returns the same publication receipt.
