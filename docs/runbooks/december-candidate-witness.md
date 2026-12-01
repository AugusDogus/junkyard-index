# December candidate search evidence

The candidate observer replays up to 16 effective searches and two predicates per sealed buyer hour. It runs on a separate private Boat VM. The existing collector keeps its original three capabilities. The observer receives one short-lived candidate relay token and one column-scoped database login. The stage Worker bearer stays at the project relay. Neither role grants a yard request, Algolia search or customer account lookup.

## Prepare the database login

Run `edge/packages/oracles/candidate-reader.sql` through the trusted branch owner. Use that same trusted session to set the SQL-managed login password privately. PlanetScale routes this role through the existing project branch as `jyi_buyer_witness_dec01.<branch_id>`. Its local PgBouncer uses port 6432 and the primary node. Use verified TLS for the existing branch host. The application checks the server-side SQL identity.

The login can read 12 columns on `search.vehicle` and four columns across `inventory.seed`, `inventory.reconciliation`, and `inventory.crawl_publication`. The independent comparison starts a repeatable-read, read-only transaction. A second checkpoint follows all measurements. The observer refuses unexpected effective column reads, application-table writes, user schema creation, sequence privileges, role memberships, administrative role attributes and executable user-schema security-definer routines. It records the effective PUBLIC privileges for temporary objects, large-object creation and notifications. Standard Postgres grants those capabilities to ordinary logins. Keep this credential with the dedicated observer.

Set `CANDIDATE_WITNESS_READER_URL` and `CANDIDATE_RELAY_TOKEN` inside that observer. Verify the private candidate API version and preview hostname against provider metadata before activation. Record the verified version alongside the evidence. Source, relay and receipt endpoints are bound to `https://junkyardindex.com`. The relay sends searches only to the version preview of the allowlisted project API. Requests and responses never follow redirects.

## Capture and inspect

From `edge/packages/oracles`, run the command on Boat with a private, mode-0700 evidence directory, a two-digit hour from 00 to 47, the source SHA-256 and the verified Worker version. The primary source must already be stored in that directory as a regular mode-0600 file named `buyer-NN.json`.

```sh
bun run capture:candidate-witness "$evidence" "$hour" "$buyer_sha256" "$worker_version"
```

Each candidate reply records a fresh observer challenge, source and normalized request digests, immutable Worker version, measured times, VINs, sources and count. The challenge originates after the SQL snapshot. A previously consumed slot cannot qualify for a different snapshot. The replayed restricted query preserves effective page size, offset and hidden sources. The private receipt reports delays from the source hour close. Later measurements establish the state observed at replay time.

For offline evaluation, provide all 48 primary receipts plus whichever `candidate-NN.json` and `slots-NN.json` files were preserved. The latter is an independently fetched array of 16 nulls or immutable stage response digests. Pass the Worker versions whose deployment provenance was verified.

```sh
bun run judge:candidate-witness "$evidence" "$worker_version"
```

The report counts globally corroborated requests, stable replays, missing supplements, changed page order, count differences and cohort mismatches. It separately counts responses matched to a source-owned slot digest. Missing or ambiguous evidence remains unknown. A difference in ordering needs a buyer-relevant explanation. These measurements alone award zero search gate days.

## Verification and retirement

On a clean Boat VM, `bun run check:candidate-witness` starts a disposable loopback Postgres container, applies the real migrations and projection, verifies four denied operations and five privilege regressions, and measures a synthetic search over HTTP. The container is removed and its absence checked.

Candidate measurement expires December 6 at 00:00 UTC. Archive the private files, verify their digests, disable the candidate schedule and close the observer connection. Revoke the candidate relay credential. Revoke the explicit SQL grants and drop only the dedicated witness login from the project branch. Confirm its absence through the trusted branch owner. Do not change shared PUBLIC privileges.

The implementation adds $0/month in fixed recurring spend. The maximum for 48 completed hours is 768 stage Worker searches and 96 independent SQL predicate scans, exclusive of scoped metadata and receipt operations. The immutable project-side store and disposable compute use the existing service plans.

PlanetScale documents SQL-managed users and local transaction pooling. [Roles](https://planetscale.com/docs/postgres/connecting/roles#creating-roles-via-create-role) and [PgBouncer](https://planetscale.com/docs/postgres/connecting/pgbouncer#local-pgbouncer)
