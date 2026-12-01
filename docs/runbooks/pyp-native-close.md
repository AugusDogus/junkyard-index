# Close an ordinary PYP day

Use the trusted operator to turn the ordinary crawler's winning checkpoints into the manifest consumed by the private PYP Workflow. One invocation checks one UTC source day and one ordinary ingestion run. It generates zero provider requests.

Set `PYP_CLOSE_TURSO_READ_TOKEN` to a read-only token for the production Junkyard Index Turso database. The operator pins the database origin from the production application configuration and the physical bucket `junkyard-index-rewrite-crawlreceipts-parallel-6ismggkdvxg5scdm` from the deployed parallel stack's `CrawlReceipts` resource state.

Use separate, short-lived R2 credentials in the project account. Set `PYP_CLOSE_READ_ACCESS_KEY`, `PYP_CLOSE_READ_SECRET` and `PYP_CLOSE_READ_SESSION` for read access to `archive/pyp/<day>/<runId>/`. Set `PYP_CLOSE_MANIFEST_ACCESS_KEY`, `PYP_CLOSE_MANIFEST_SECRET` and `PYP_CLOSE_MANIFEST_SESSION` for writes restricted to `archive/pyp/<day>/<runId>/manifest/`. Keep all credentials in the operator environment. The ordinary uploader's bearer key has its own write-only endpoint.

From `edge/packages/oracles`, run

```sh
bun run close:pyp-publication "$PYP_DAY" "$PYP_RUN_ID"
```

The operator reads the two exact production primary keys before and after verification. The source row must have succeeded, been accepted, reached its terminal frozen store cursor and retained its winning native receipt head. The parent run must have published inventory. The accepted source completion must fall within the requested UTC day.

The verifier walks backward from that head through content-addressed checkpoints, then decodes each ordinary response in the original forward order. It checks the directory membership, page echoes, timestamps, attempt IDs and terminal pages, hashes the legacy first-winner vehicle rows and yard reports for each checkpoint, and verifies the registered Blob pathname suffix after ordinary cleanup. A private temporary SQLite file tracks exact unique VINs across the run and is removed when the operator exits. Native pages are bounded to 8 MiB, checkpoint objects to 128 KiB, retained link metadata to 32 MiB and the replay Workflow's manifest to 16 MiB.

On success the operator conditionally creates the manifest at `archive/pyp/<day>/<runId>/manifest/<sha256>`, reads it back, and prints the manifest digest and counts. Use that digest with the private replay Workflow. A mismatch withholds publication. If verification fails after the conditional write, repeat the same run to verify the immutable object. This close authenticates ordinary source evidence. Postgres acceptance and consecutive live-day credit use their own gates.
