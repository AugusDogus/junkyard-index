# Polar redelivery during rollback

Keep both webhook writers fenced while comparing pending deliveries. Restore the combined account, alert and billing journals to the recovery image and verify their readbacks. Use the read-only admission command with a fresh redelivery envelope and the installed production generation in Postgres. Set `POLAR_ROLLBACK_GENERATION` to the archived production receipt’s `receiptSha256`. Set `POLAR_REDELIVERY_READ_URL` to the recovery Postgres SELECT-only role and `POLAR_FENCED_REPLAY_SIGNER` to the destination webhook’s signing secret. The completion file is optional. The command returns a decision for one delivery. It makes zero calls to Polar, Vercel, PostHog, Google Ads or Discord.

```sh
bun run --cwd edge/apps/hosted/cloud billing:admit-redelivery /private/delivery.json /private/completion.json
```

The completion file is optional. Set `POLAR_REDELIVERY_READ_URL` to a Postgres role with SELECT on the billing schema, and inject the source webhook signer as `POLAR_FENCED_REPLAY_SIGNER`. The command checks the original bytes against the signed delivery ID, signature and delivery timestamp. The JSON envelope uses `bodyBase64` and a `headers` object with `webhook-id`, `webhook-timestamp` and `webhook-signature`. Request a freshly signed Polar redelivery if the original envelope has expired. Preserve the event timestamp in its body.

| Decision | Action |
| --- | --- |
| `suppress` | Acknowledge after verifying the recovery database contains the corresponding committed changes. An authenticated receipt covers every expected effect. |
| `hold` | Keep the delivery queued for reconciliation. The command exits 2 for a ledger or receipt conflict, unknown owner, product or checkout, stale state, or missing evidence. |
| `new` | Offer the event to the active legacy receiver through a transactional delivery and business-identity claim. The read-only result does not reserve the event. |
| `ignore` | The verified event type has no configured Junkyard Index handler. |

A nonzero exit caused by a signature, file, authentication or database error also keeps the delivery on hold. A changed body under a previously recorded delivery ID is a conflict. For creation redeliveries under a different ID, the check looks up the applied subscription and verifies its owner, product and checkout. State redeliveries use the signed event time and complete multiset of product IDs. Matching IDs in the Polar census alone cannot prove that checkout completion, alert cancellation, PostHog or conversion delivery succeeded.

## Independent effect evidence

An independent evidence collector authenticates receipts with a source-specific 32-byte key. Inject the corresponding lowercase hex key into the private verifier using `POLAR_LEGACY_COMPLETION_HMAC_KEY` or `POLAR_CANDIDATE_SETTLEMENT_HMAC_KEY`. Isolate these keys from the webhook signer and both application writers. The collector must first read the source handler's durable operation records and provider acknowledgements, and verify the applicable database state in the recovery image. For each effect it archives the original evidence privately and records its SHA-256. A request log, delivery attempt or outbox intent alone cannot establish completion.

The receipt object contains these fields.

| Field | Contract |
| --- | --- |
| `version`, `source` | Version 1 with source `legacy-completed` or `candidate-settled`. |
| `generation`, `organizationId` | The installed production Polar receipt digest and exact organization ID. |
| `deliveryId`, `digest` | The ID and raw body SHA-256 of the original applied candidate delivery. For a legacy completion these fields bind the incoming redelivery. |
| `effects` | Entries sorted by `kind`, with a `disposition` and private `evidenceSha256`. |
| `mac` | Lowercase hex HMAC-SHA256 over the compact UTF-8 JSON array shown below. Use binary key bytes decoded from hex. |

```text
["junkyard-index/polar-completion/v1",source,generation,organizationId,deliveryId,digest,[[kind,disposition,evidenceSha256],...]]
```

For `subscription.created`, require `checkout_completion`, `conversion` and `subscription_created`. For `customer.state_changed`, require `subscription_state_changed` and also `disable_alerts` whenever the resulting tier is below Full. Require `confirmed` evidence for each effect. The single exception is `conversion`, where `disabled` requires the archived conversion configuration at delivery time. For a checkout completion without a matching local checkout, preserve the source handler's verified no-op and business identity as its evidence.

Use `legacy-completed` only when source evidence establishes completion of that exact payload. Use `candidate-settled` only when all effects from the canonical candidate receipt are accounted for, including disabled conversions and any pending external sends. Hold uncertain outcomes until source and provider records establish a disposition. Neither application issues completion receipts. For a candidate event, archive the exact original body and the independent completion receipt. Set `PG_MIGRATION_URL`, `POLAR_ROLLBACK_GENERATION` and `POLAR_CANDIDATE_SETTLEMENT_HMAC_KEY`, then import the evidence.

```sh
bun run --cwd edge/apps/hosted/cloud billing:settle-polar "$original_body" "$completion"
```

The import authenticates the receipt, compares the original bytes to the canonical applied event and verifies the complete effect set. A successful identical repeat inserts zero rows. The rollback judge can use the stored settlement on later signed deliveries, including new delivery IDs. Preserve the original evidence and its signing key separately from the application.

Before opening Vercel, replay and verify the combined journals and receipt ledger on the recovery copy, then verify its published Turso readback. The active pinned Vercel receiver resolves redeliveries against its restored ledger inside its own write transaction. Use a real signed retry and independent provider acknowledgements to confirm production behavior.

The local rehearsal runs the CLI against a disposable Postgres instance with a SELECT-only role.

```sh
bun run --cwd edge/apps/hosted/cloud check:polar-redelivery
```
