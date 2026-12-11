# Buyer read ingress

Marketing authenticates inventory reads through an Alchemy Worker service binding. Dashboard SSR receives a callback for one parameter-free browse read. The browser receives the result. Signed search passes only the session cookie to the private read method. That method accepts the buyer search, filter, browse, sitemap, yard and legacy inventory reads. Oracle HTTP routes use their project bearer. The production API has no workers.dev endpoint.

The parallel stage requires the oracle bearer for buyer reads on every origin. In verification, set `JUNKYARD_VERIFICATION_READ_ORIGIN` to one HTTPS project subdomain or an HTTP loopback origin. Other hosts stay private. A buyer can read without a bearer at that origin. Verification sends account, subscription and contact page navigation to the current Vercel owner. The subscription redirect carries normalized tier and interval. A browser uses its own destination cookies. Marketing rejects writes on the read origin. Telemetry retains its independent stage settings.

The production stage recognizes HTTPS requests for the apex and www. This change creates no host bindings or DNS records. Native production account writes, signed paid access, checkout, portal, opt-outs and webhooks must be integrated and exercised before serving customer traffic. The Vercel handoff is specific to verification while the apex resolves to Vercel. The public read branch adds no usable post-cutover billing owner by itself.

The hosted workspace's `check:saved-search-worker` runs compiled Marketing, Dashboard, API and Account Workers against disposable Postgres and synthetic signed sessions. It checks the public SSR browse data, paid filter access, private oracle controls, refusal of writes and verification checkout handoff.

New fixed cost is $0/month for Cloudflare and PlanetScale. Reads use the existing Worker and database allocations.
