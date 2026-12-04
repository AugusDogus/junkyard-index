# Polar ingress on Vercel

Vercel owns user-facing billing while the stacks run in parallel. The legacy endpoint is `POST /api/auth/polar/webhooks`. Its existing Better Auth callback stays active until the production deployment is pinned to an admission generation. Apply the admission and signup roster migrations to the same database before pinning the receiver.

The signup roster migration adds each new account to the active ledger as Free. After the signup plugin assigns its Polar external ID, Vercel reads the customer by that ID and verifies the organization before linking it. A first signed billing event retries an unresolved link. Before freezing the source, run `bun scripts/reconcile-polar-roster.ts` with the pinned production environment. The command prints aggregate counts and exits successfully only when every account has a verified link. Investigate holds and rerun after Polar makes the customer available. Freeze signups before the final census.

## Prepare the release and its rollback

Record the current production deployment ID, Git commit, Turso target and aliases before staging the new build. Verify the two generated migrations against a disposable copy and preserve the previous deployment. While the admission generation is unarmed, the previous deployment can serve the migrated database because the migrations add only ledger tables, indexes and a roster trigger that runs only for an active grant.

Once the generation is armed, keep the pinned receiver for recovery. Hold deliveries, reconcile any in-flight effects and preserve the current grant and frozen ledger. An unpinned deployment would bypass the journal on queued retries. After candidate ownership, use the combined replay and live libSQL readback from the release paired with this build before restoring legacy ownership. The rollback rehearsal must load both generated migrations, including the signup trigger, and confirm that a fresh grant is required before the restored receiver accepts a retry.

## Arm the legacy ledger

1. Hold webhook deliveries at Polar. Freeze account, checkout, saved search and alert writers for the backup, census and verified installation. Drain invocations already running against the old deployment. Save Polar's queued delivery IDs and securely retain the original request envelopes available for reconciliation.
2. Capture a verified backup and a fenced census for the same Polar environment, organization and read window. Resolve open checkouts and any historical event whose effects are unclear. Bootstrap a private copy, verify its seven table receipts and publish the verified image to the project Turso recovery target. Verify the target identity and read the frozen generation back through the deployed database transport. Preserve the original backup.
3. Deploy with `POLAR_INGRESS_GENERATION` matching the frozen generation, `POLAR_HANDOFF_ORGANIZATION_ID` matching the census, and the organization's existing `POLAR_WEBHOOK_SECRET`. Route all intended production hostnames to this release. Restrict old deployment URLs, previews and aliases that can still reach an unpinned callback with these production credentials. Verify the old invocations drained and all reachable webhook routes use the pinned handler before opening delivery.
4. Reserve a legacy writer grant in the rewrite's Postgres ownership coordinator. Activate its exact grant on the verified Turso target and read it back. A lost response requires a fresh read of both systems. Release the held deliveries only after verifying exactly one writer owns the same scope. Resume the account and alert writers on the verified database.
5. Read back the first real delivery, its customer and checkout or alert changes, and its effect receipts. Match external acknowledgements to independent provider records. Retain the evidence securely.

## Interpret a webhook response

| HTTP       | Action                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 200        | The signed event was ignored, deduplicated or its required effects were acknowledged. Inspect the ledger to distinguish these cases.             |
| 400 or 413 | Inspect the signature, age and body size. Obtain a valid signed redelivery from Polar when needed.                                               |
| 409        | Hold the conflicting customer, checkout, product or event identity for reconciliation.                                                           |
| 503        | Check the generation, database and effect states. Retry the same event after recovering the dependency. A pending effect can still be delivered. |

A claimed or uncertain analytics request may already have reached its destination. Preserve the claim token and evidence hash. Compare the private acknowledgement with PostHog or Google Ads records before resolving the claim. Re-sending an uncertain request can duplicate a conversion. A successful HTTP acknowledgement proves request acceptance. Attribution requires a provider-side readback.

## Transfer ownership

Hold new Polar deliveries while the legacy grant is still active. Drain running handlers, allow owed pending effects to finish and reconcile every claimed or uncertain external request. Require zero unsettled effects before the planned fence. Fence Vercel and confirm that count again. Capture the final verified source image and Polar census. Import and read back the source ledger in Postgres. Before admitting candidate deliveries, verify the latest consumed grant and grant-specific frozen Turso readback through the writer coordinator.

An emergency fence can retain unresolved effects. Keep both writers closed. Preserve the source backup and claim evidence, and obtain an independent provider disposition for each before attempting recovery. Source-side resolution of a frozen uncertain claim requires a separately verified recovery image.

For rollback, first fence the candidate, drain admissions and settle every external effect. Replay the combined account, alert and billing journals into a recovery copy. Verify counts, checksums, the restored webhook ledger and the rollback release bound to that writer revision. Publish the verified image and read it back through Turso before reserving and activating a fresh legacy grant. Keep the receiver pinned across rollback and queued retries.

Production delivery, external readback, exclusive writer ownership and the private recovery image publication each require deployment evidence before cutover.
