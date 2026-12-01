# Bristol dispatch receipt retention

Ordinary production crawls retain private Blob dispatch plans and terminal outcomes under `rewrite/bristol-deliveries/v1/`. The writer sets no expiration. Keep the originals through the parallel run and the seven days of rollback monitoring. No cleanup job removes these objects.

At day close, the Vercel source derives the expected Blob keys from Turso ingestion run IDs and independently paged native workflow steps. It waits until 00:13:20 UTC after the observation day. An empty source roster, an incomplete page, a missing terminal, a retry or an unverified deployment leaves that day incomplete.

For the finite observation, the project archive controller can supply a short-lived signed PUT and GET for the same `bristol-backups/v1/YYYY-MM-DD.bin` in the existing private crawl-report R2 bucket. Sign the PUT with `If-None-Match: *`. Deliver these two object-only grants directly to the trusted Vercel close operation. The controller retains the bucket credential. Boat receives the signed aggregate outcome.

On Vercel, `backupBristolDeliveries` reads the complete validated source roster, encrypts the sorted pathname and original-byte pairs with a separate 32-byte AES-256-GCM recovery key, and writes through `bristolR2Backup`. It reads the object back independently, authenticates its day and compares every restored pathname and byte. A write acknowledgement alone earns no backup credit. A retry accepts an existing object only after the same verification.

Retain the key in the project recovery secret store and an independently recoverable owner-controlled secret backup. Store the returned plaintext manifest SHA-256, ciphertext SHA-256, object count and byte count in the durable signed close receipt. `restoreBristolArchive` can reconstruct the source objects from the R2 ciphertext, key, day and manifest digest if Vercel Blob is unavailable. A restore drill must compare against the originals before any retirement. This runbook authorizes no deletion.

Each verified daily archive adds one R2 write, one read and at most 4 MiB of storage. The existing bucket and its free monthly allowances cover this volume by itself. No new recurring service is required.
