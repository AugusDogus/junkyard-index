# December candidate search evidence

The candidate observer replays up to 16 effective searches and two predicates per sealed buyer hour. It runs on a separate private Boat VM. The existing collector keeps its original three capabilities. The observer receives one short-lived candidate relay token and one column-scoped database login. The stage Worker bearer stays at the project relay. Neither role grants a yard request, Algolia search or customer account lookup.

## Prepare the database login

Run `edge/packages/oracles/candidate-reader.sql` with psql as the project's SQL role administrator. Use that trusted session to set the selected login's password privately. Run `edge/packages/oracles/candidate-reader-grants.sql` with psql as the migration owner of the application tables. Pass the same window to both scripts. The original invocation defaults to December 1. For December 3, add `-v window_start=2026-12-03T00:00:00Z` to both commands. Each script accepts only these two registered starts. The grant file verifies all 16 effective column privileges and both schema USAGE privileges before it commits and can be rerun. PlanetScale's branch administrator can create the login and commit nominal grants while the database logs warnings and the reader receives no application permissions.

The December 1 window uses `jyi_buyer_witness_dec01.<branch_id>`, expiring December 6 at 00:00 UTC. The December 3 window uses `jyi_buyer_witness_dec03.<branch_id>`, expiring December 8 at 00:00 UTC. Both use the three verified gateway addresses and local PgBouncer on port 6432 at the primary node. Use verified TLS for the existing branch host. The observer checks that its login belongs to the selected window and attests its expiry and effective permissions using the credentials that issue the replay.

The login can read 12 columns on `search.vehicle` and four columns across `inventory.seed`, `inventory.reconciliation`, and `inventory.crawl_publication`. The independent comparison starts a repeatable-read, read-only transaction. A second checkpoint follows all measurements. The observer refuses unexpected effective column reads, application-table writes, user schema creation, sequence privileges, role memberships, administrative role attributes and executable user-schema security-definer routines. It records the effective PUBLIC privileges for temporary objects, large-object creation and notifications. Standard Postgres grants those capabilities to ordinary logins. Keep this credential with the dedicated observer.

On the dedicated VM, create the owned mode-0700 directory `/home/user/candidate-observation-roles`. The mode-0600 file `reader` contains the exact verified branch URL with the SQL-managed login, port 6432, database `postgres`, and only `?sslmode=verify-full`. The mode-0600 file `relay` contains the 64 lower-case hex characters of the candidate token. Both files are newline-free. The observer connects only to `us-east-1.pg.psdb.cloud` and `junkyardindex.com`. Verify the private candidate API version and preview hostname against provider metadata. Record the version alongside the evidence. The relay sends searches only to that version preview. Requests and responses never follow redirects.

## Capture and inspect

From `edge/packages/oracles`, run the command on Boat with an owned mode-0700 evidence directory and the verified Worker version.

```sh
bun run sync:candidate-witness due "$evidence" "$worker_version"
```

The observer fetches the sealed buyer bytes and any previously published supplement from the project. For an hour with eligible queries, it checks the SQL role, persists a private intent and requires a fresh project-wide scan admission. A lost admission acknowledgement leaves the measurement unknown. After a lost supplement acknowledgement, the observer verifies the existing project bytes and each independently retrieved slot digest. It writes the supplement and slot ledger privately. Missing, contradictory and late evidence retains its original provenance and measurement times.

Each wake checks the newest due hour, then rotates through earlier outstanding hours. An explicit two-digit index selects one hour. To additionally pin the expected buyer bytes, use the original manual command. Both commands use the same scan admission.

```sh
bun run capture:candidate-witness "$evidence" "$hour" "$buyer_sha256" "$worker_version"
```

Each candidate reply records a fresh observer challenge, source and normalized request digests, immutable Worker version, measured times, VINs, sources and count. The challenge originates after the SQL snapshot. A previously consumed slot cannot qualify for a different snapshot. The replayed restricted query preserves effective page size, offset and hidden sources. The private receipt reports delays from the source hour close. Later measurements establish the state observed at replay time.

## Arm the candidate wake

Install the shared `scripts/rewrite/boat-window/wake.sh`, the existing `junkyard-observations@.service` and `junkyard-observations@candidate.timer` as described in the buyer collector runbook. The candidate instance uses its own lock, marker, VM and two role files. On the trusted scheduler create `~/.local/state/junkyard-candidate-observations` with mode 0700. Put the dedicated small VM ID in `vm-id` and the verified immutable Worker version in `worker-version`, each on one line and mode 0600.

Prepare a private resumable VM named `junkyard-index-candidate-dec01` with account environment and monitoring disabled. Install the reviewed edge source and frozen dependencies under `/home/user/repo/edge` and Bun 1.4.4 under `/home/user/.bun/bin/bun`. Use `/home/user/candidate-observations` as the owned mode-0700 evidence directory. Restrict outbound to the two exact hostnames `junkyardindex.com` and `us-east-1.pg.psdb.cloud`, plus the database gateway addresses listed below. Use Boat-only inbound with an empty inbound allowlist. Confirm the provider reports the rules as enforced.

On December 1 at 00:28 UTC, a credential-free Boat probe found that the domain entry alone refused PostgreSQL connections on port 6432. Both Google and Cloudflare DNS returned `18.208.36.32`, `34.204.145.167` and `35.153.56.113` for the configured gateway. Each exact IPv4 address accepted a TLS 1.3 connection on 6432 and presented a trusted certificate for the original hostname. The production policy permits these three individual addresses. Both the wake and hourly role loader enforce those pins. If the resolved addresses change, suspend capture, verify the branch hostname on the provider, repeat the DNS and TLS checks on a credential-free VM and update both the schedule and client before continuing.

After the candidate relay and scoped login are deployed, enable the candidate timer. It starts December 1 at 01:16 UTC, four minutes after the first primary capture. The wake resumes with `--no-env`, confirms the enforced policy, runs at most two due hours and confirms the VM has stopped. Following the final hour, a credential-free judge runs with private networking. A complete capture marker records 48 verified hours. Preserve any missing or delayed measurements in the gate report.

For offline evaluation, provide all 48 primary receipts plus whichever `candidate-NN.json` and `slots-NN.json` files were preserved. The latter is an independently fetched array of 16 nulls or immutable stage response digests. Pass the Worker versions whose deployment provenance was verified.

```sh
bun run judge:candidate-witness "$evidence" "$worker_version"
```

The report counts globally corroborated requests, stable replays, missing supplements, changed page order, count differences and cohort mismatches. It separately counts responses matched to a source-owned slot digest. Missing or ambiguous evidence remains unknown. A difference in ordering needs a buyer-relevant explanation. These measurements alone award zero search gate days.

For a future sort-capable Worker, verify the immutable version and its newest tie order before setting `CANDIDATE_RELAY_NEWEST_API_VERSION` to that same version on the relay, observer and offline judge. Retain the approved version with the window. The December 1, 3 and 5 observer pins retain the original primary-order projection. Other pins without verified newest support record the replica as unavailable.

## Verification and retirement

On a clean Boat VM, `bun run check:candidate-witness` starts a disposable loopback Postgres container and applies the real migrations and projection. For each login it repeats the grants, verifies the expiry, rejects the other window's login, checks four denied operations and five excessive grants, and measures a synthetic search over HTTP. The container is removed and its absence checked.

Candidate measurement expires December 6 at 00:00 UTC. Copy the buyer receipts, candidate supplements, independent slot ledgers and final aggregate to the private project archive. Compare the archive digests with the originals and rerun the offline judge. Count any missing hour explicitly. Once retention is verified, disable the candidate schedule, close the observer connection, revoke the candidate relay credential and revoke the explicit SQL grants. Drop only the dedicated witness login and confirm its absence through the trusted branch owner. Delete the dedicated VM and its private resumable snapshots, then verify the Boat deletion operation. No named snapshots are needed.

The implementation adds $0/month in fixed recurring spend. The maximum for 48 completed hours is 768 stage Worker searches and 96 independent SQL predicate scans, exclusive of scoped metadata and receipt operations. The immutable project-side store and disposable compute use the existing service plans.

PlanetScale documents SQL-managed users and local transaction pooling. [Roles](https://planetscale.com/docs/postgres/connecting/roles#creating-roles-via-create-role) and [PgBouncer](https://planetscale.com/docs/postgres/connecting/pgbouncer#local-pgbouncer)
