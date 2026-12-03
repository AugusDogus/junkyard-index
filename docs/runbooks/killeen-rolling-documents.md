# Rolling Killeen buyer documents

The Vercel proxy can serve the two Killeen inventory documents from the private
Marketing Worker. Turso's published public directory supplies the six nearby
counts, including for yards whose Postgres inventory still comes from bootstrap.
The Killeen VINs, arrival text, pagination, and other document content come from
the accepted VinPlus publication in Postgres. This check establishes buyer page
equivalence for the two routes. Provider inventory parity requires separate
verification.

## Stage the reader

1. Confirm that the private Marketing Worker returns both successful
   `/_internal/killeen-document` responses for the existing scoped grant.
   Verify their body hashes, shared native publication, and compiled shell
   against `docs/runbooks/private-killeen-documents.md` on the native branch.
2. Compare the current Turso Killeen summary hash, source and yard clocks,
   latest arrival marker, and accepted run against both documents. Verify all
   six nearby links, names, cities, states and rounded distances in order.
   Verify the two ordered inventory lists, metadata, and compiled asset URLs
   against the incumbent buyer pages.
3. Configure the private Vercel deployment with
   `KILLEEN_MARKETING_BEARER` and `KILLEEN_MARKETING_GRANT_EXPIRES_AT`.
   Use the exact expiry in Unix milliseconds from the existing Marketing grant.
   Keep the secret on the server. Use the project's scoped Redis configuration
   or a loopback Redis fixture for local checks.
4. Call `GET /api/cron/killeen-documents` with the existing cron authorization.
   A 204 with the grant configured means the pair was retained. A 503 means the
   reader could not verify or retain the pair. An unauthenticated call returns 401. The existing ten-minute search-projector cron refreshes the pair in
   background work while the grant is active. The projector can complete its
   own tick without waiting for Killeen.
5. Verify both canonical GET and HEAD responses, their content lengths and
   local compiled assets. Check that the native verification header stays on
   the private transport. Check that session cookies, Flight requests, query
   strings, and other routes retain the regular Next.js response. Compare
   request times from the Vercel runtime with the 350 ms verification budget.
6. After the next ordinary VinPlus publication, check that the private pair
   reports a run ID derived from the accepted legacy run. The December 2
   backfill has its own pinned run, commit and digest. It cannot admit a newer
   generation. Verify both pages on the replacement pair before counting the
   rolling release as live.

Each verified pair has a single Redis record that expires at the earliest of
either wire expiry, either 15-minute rendered age, or the caller grant's expiry.
The proxy checks the current published Killeen generation and nearby digest on
every eligible request. A changed generation or nearby count becomes eligible
after the next verified refresh. The sealed pilot may still serve inside its
original window when its own checks pass. Otherwise the normal Next.js route
handles the request.

Remove either Vercel grant setting to disable rolling reads. Retained records
expire on their own. Verify the normal Next.js fallback after the original seal
expires. Scheduled refreshes add no Vercel cron invocations or new services.
An enabled grant uses up to 288 private Marketing reads and 144 Redis writes
per day. Eligible buyer requests each add one bounded Redis read while the
grant is active.
