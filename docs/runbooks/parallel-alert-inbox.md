# Parallel saved-search alert inbox

The private API captures candidate email and Discord messages in `alerts.inbox_receipt`. Vercel owns customer delivery during the parallel run. The candidate reads the copied notification queue and keeps its own matching cursors, leases, retries, cooldowns and receipts.

## Run a shadow tick

Apply the candidate migrations. Import aligned account, alert and billing generations, including the production Polar census and admission base. For new matches, populate the inventory seed, search visibility and searchable publication receipts. Copied pending intents can be rehearsed independently of a new publication.

Set the optional Alchemy secret `PARALLEL_ALERT_TEST_INBOX_KEY` to 32 random bytes encoded as lowercase hexadecimal, distinct from `PARALLEL_ORACLE_KEY`. Call `POST /internal/alerts/test-inbox` on the parallel API with the oracle bearer token, `X-Alert-Inbox-Key` and one JSON body.

- `{"action":"match"}` processes a bounded batch of enabled searches. Continue on `paused`. A positive `deferredSearches` count requires investigation before claiming coverage. An unarmed transfer, a missing publication or a changed snapshot can hold a window.
- `{"action":"deliver"}` attempts one eligible group per channel and returns counts. `captured` counts messages. `claimed`, `retried` and `cancelled` count intents. The receipt records the entitlement digest and as-of time of the copied billing state.

Bodies stay in private Postgres. Delivery history and pending customer intents stay on their source ledger. Missing entitlement evidence retries the shadow group. The inactive key can be removed at any time to disable the route.

## Verification

From `edge/`, run `bun run check` and then `bun run --cwd apps/hosted/cloud check:alert-inbox-worker` on a disposable Linux runner with PostgreSQL installed. The second command starts a private database, exercises simultaneous claims, calls the compiled API Worker over loopback with outbound access disabled, and checks the stored captures.

To repeat the content comparison, run `scripts/rewrite/alert-inbox-project.ts` beside the trusted raw archive with its recorded SHA-256. Review the projection before transfer. Run the legacy capture with the dependency-installed pinned Junkyard Index reference in a loopback-only network namespace, then run the candidate judge. Keep the raw archive, projection, golden messages and result in project-private evidence storage.

At cutover, use the final fenced notification intents, deliveries, subscriptions and preferences for customer delivery. Shadow receipts are excluded from that copy. Rehearse current entitlement lookup, real provider acknowledgements, Discord partial failures, email idempotency and production unsubscribe links with designated test recipients before enabling the customer sender.
