# Contact and yard requests during the parallel run

The Marketing Worker serves both forms behind the parallel oracle credential. Its Account binding verifies the secure Better Auth session cookie. The email prefill reads the verified user's email after hydration. The submission handler derives the yard request's user ID from that session.

Migration 22 creates `form_test_inbox.contact` and `form_test_inbox.yard_request`. Give the parallel database role schema usage, insert on both tables and select on the yard table for admission and the returned ID. Each successful acknowledgement has a committed inbox row. The yard limit is three accepted requests per rolling hour per visitor IP. The table retains a keyed digest for that lookup. Use synthetic data on the private stage.

## Cutover dependency

The test receiver returns 503 on the buyer-facing apex and www hosts. Vercel owns live submissions until a customer receiver passes a separate rehearsal. Its acceptance criteria are:

- Contact delivery succeeds with the configured owner recipient, sanitized subject, escaped HTML, plain text and the submitted reply-to email. Resend rejection displays the original failure state.
- A yard suggestion is committed in the customer yard-request table with its verified user ID and optional website and email. An owner notification failure leaves the saved suggestion available. The `yard_request_submitted` event carries the request ID and presence flags, using authenticated identity, browser distinct ID or request ID in that order.
- Counts and checksums cover the legacy customer yard-request table in the final copy. Rollback carries yard requests received after cutover back to Turso by stable ID. Keep both private inbox tables outside all customer imports, notifications, analytics and rollback exports.

The private receiver uses no Resend or PostHog credentials. It records optional synthetic distinct IDs if supplied. Live owner delivery, browser analytics identity and rollback replay require separate cutover receipts.

## Verification

Run `bun install --frozen-lockfile` and `bun run check` in `edge/`. From `edge/apps/hosted/cloud`, run `bun run check:form-inbox` and `bun run check:account-worker` with PostgreSQL binaries on PATH or `PG_BINDIR` set. Both use disposable Postgres. The latter uses compiled Workers with external network access disabled.

Serve the compiled `edge/apps/marketing/dist/` tree through Portless. From the worktree root, run `bun scripts/rewrite/check-submission-pages.mjs <archived-full-production-directory> <printed-portless-origin>` using the browser from the pinned Playwright installation or `CHROMIUM_PATH`. The verifier checks recorded document digests, fields, metadata and sitemap visibility, then exercises editing, pending, rejection, network errors, invalid acknowledgements, success and repeat submission in mobile Chromium. Browser replies use synthetic fixtures. The Workerd check separately verifies real inbox writes over its Hyperdrive binding.
