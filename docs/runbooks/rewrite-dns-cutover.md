# Rewrite DNS cutover and rollback

Cloudflare is authoritative for `junkyardindex.com`. The apex is a DNS-only
CNAME to `172165563a0f1835.vercel-dns-017.com` with a 60-second TTL. The
DNS-only wildcard points to `cname.vercel-dns-016.com`. Vercel uses it to
redirect `www` to the apex with the original path and query.

The DNS stack uses Cloudflare's proxy and an exact HTTPS Workers Route.
The apex CNAME keeps its Vercel target. The proxied setting sends apex HTTPS
requests through the Marketing Worker, with Cloudflare handling TLS on the
original hostname. Restoring DNS-only sends new connections directly to
Vercel. Cloudflare uses an automatic 300-second TTL for proxied records.
The DNS stack requires an active Cloudflare certificate covering the hostname
before allowing the proxy to be enabled.
Resolvers and open connections can continue using the prior origin during
either transition.

Pointing the apex directly at the private `workers.dev` hostname fails TLS
for the production hostname. In the December 2 loopback rehearsal, the
Vercel target served all four apex reads before the switch and after reversal.
The bare Worker destination failed TLS on all four forward reads.

The same day's Cloudflare rehearsal successfully registered an HTTPS route
while its CNAME still pointed directly at Vercel. The forward and reverse
plans each updated that single CNAME in place. The two authoritative
servers published Cloudflare addresses at 300 seconds on forward and
restored the Vercel CNAME at 60 seconds on reversal. Cloudflare's two IPv4
addresses failed TLS. The zone reported Universal SSL disabled and zero
certificate packs. Vercel served trusted HTTPS from both pinned origins
and a fresh lookup after reversal. The test record, route and Worker were
removed, and the 18 existing DNS records matched their original API copies.

Cloudflare reported its managed Let's Encrypt pack active at 22:41:46 UTC
after the certificate stage enabled Universal SSL. Both tested edge addresses
presented a trusted certificate covering the apex and wildcard, expiring
March 2, 2027 at 21:43:10 UTC. Cloudflare published two A and two AAAA
addresses on both authorities. Both IPv4 addresses and a normal resolver
returned 200 with the synthetic Worker's hostname marker. IPv6 HTTPS could
not be tested from the operator host. Vercel continued serving the apex and
the `www` redirect. After the inverse, both authorities returned the 60-second
Vercel CNAME within seven seconds. Both old Cloudflare addresses continued
serving the Worker with trusted HTTPS while an existing resolver still
cached the proxy addresses. That resolver reached Vercel three minutes
and 53 seconds after reversal. The rehearsal resources were removed after
convergence. Both authorities returned the original wildcard again.

## Prepare the edge certificate

Run from `edge/apps/hosted/cloud` under the project writer slot. Use a
project-scoped credential with zone DNS read and SSL and Certificates Write.
Record all DNS records, route inventory, SSL settings, authoritative CAA
answers and Vercel TLS from the addresses returned by both nameservers.
Keep the apex and wildcard DNS-only.

```sh
JUNKYARD_UNIVERSAL_SSL=true bun run plan --config alchemy.dns.ts --stage certificates --detailed
```

Adopt the current value into the stage on first use. Only `UniversalSsl` in
the Junkyard Index zone should change in the subsequent plan. Replace
`plan` with `deploy` to enable the zone's free Universal SSL. Wait for an
active certificate that covers the apex and first-level subdomains.
Cloudflare can issue the certificate while the current records are
DNS-only. Compare the exact zone records and Vercel HTTPS responses against
the baseline. Cloudflare may add authoritative CAA values for automatic
issuance without exposing them in the record API. On December 2, both
nameservers published new `issue` values for `comodoca.com`,
`digicert.com; cansignhttpexchanges=yes`,
`pki.goog; cansignhttpexchanges=yes` and `ssl.com`, plus `issuewild` for the
same four and `letsencrypt.org`. The parameterized Google value replaced the
plain Google answer on the wire. All 18 configured records remained exact
matches. Cloudflare also published managed TXT answers for domain
validation.

Keep the certificate stage available for cutover. If certificate preparation
must be reversed before any host uses the proxy, plan and deploy
`JUNKYARD_UNIVERSAL_SSL=false` in the same stage. This removes Universal SSL
coverage and Cloudflare's managed CAA entries. The stage refuses to disable
SSL while a record is proxied. Destroying it retains the SSL setting.

## Plan and rehearse

Run from `edge/apps/hosted/cloud`. Use a new project-scoped credential with
access to the zone's DNS records, Workers Routes and certificate status.
Rehearsal also needs permission to deploy and delete its Worker. Save plan, provider readback and
HTTPS receipts outside the repository.

```sh
JUNKYARD_DNS_OWNER=vercel bun run plan --config alchemy.dns.ts --stage rehearsal --detailed
```

Expect a Worker with its `workers.dev` endpoint disabled, a CNAME at
`dns-cutover-rehearsal.junkyardindex.com` and an exact HTTPS route on that
hostname. Reserve the project writer slot. Replace `plan` with `deploy` and
apply that plan. Check the directly addressed Vercel endpoint presents a valid
certificate for the rehearsal hostname and returns Vercel's 404 at
`/.well-known/dns-cutover-rehearsal`.

Set `JUNKYARD_DNS_OWNER=cloudflare` and plan again. The plan may only update
`IngressRecord` in place. Deploy and verify the same URL returns 200 with the
rehearsal hostname in the response body, valid TLS and a Cloudflare request
ID. Verify the route still targets the same Worker. Roll back with
`JUNKYARD_DNS_OWNER=vercel`. Check that both authoritative nameservers return
the Vercel target and a fresh resolver reaches Vercel. Verify that clients
pinned to the previous edge addresses still reach the Worker over trusted
HTTPS. Keep it serving until the resolver
used for the forward test returns to Vercel. Destroy the rehearsal stage and
verify that the test record, route and Worker are gone. The hostname should
again inherit the wildcard. Compare the zone's other DNS records and routes
against the baseline, revoke the temporary credential and release the slot.

## Production

1. Wait for every release gate. Record the final copy checksums, writer fences,
   billing webhook owner and alert owner. Keep Vercel and its TLS certificate
   available for the entire rollback window.
2. Use the state store that contains the pinned `production` Marketing deployment.
   Verify its Worker release and TLS readiness. Record the Cloudflare apex
   CNAME ID, target, DNS state, TTL and zone route inventory. Verify the
   apex and wildcard directly on both authoritative nameservers. Run the DNS
   stack with `--stage production` and `JUNKYARD_DNS_OWNER=vercel` to adopt the
   exact DNS-only record and register the route. The first plan must preserve
   the existing record contents and DNS behavior.
3. Post the exact UTC switch time. Replan with
   `JUNKYARD_DNS_OWNER=cloudflare`. Apply only an in-place update to
   `IngressRecord`. Confirm that the record ID and Vercel target stayed
   the same and that Cloudflare serves the selected Marketing release behind
   the production certificate. Verify the `www` redirect, apex HTTP redirect,
   critical read routes, sign-in, billing webhook owner and alert delivery.
4. To roll back, stop candidate writes and deliveries through their fences.
   Plan and deploy `JUNKYARD_DNS_OWNER=vercel`. Recheck both authorities,
   trusted HTTPS at Vercel and the previous proxy addresses. Replay and
   verify candidate writes since handoff with the account, billing and alerts
   rollback runbooks before reopening legacy writes or restoring delivery.
   Keep the candidate fenced through resolver and connection convergence.
5. Watch errors, uptime, search indexing and alert delivery for 24 hours
   after cutover. Keep the old deployment for seven days. Before retiring
   Vercel, establish the permanent Worker ingress and move the legacy HTTP
   and `www` redirects to Cloudflare. Verify both redirects preserve path
   and query, and confirm the Worker remains reachable without the Vercel
   origin.

The DNS stack adds $0 in fixed monthly charges. The production Worker incurs
the request and CPU usage measured in the release cost gate.
