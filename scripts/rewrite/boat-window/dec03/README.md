# December 3 and 4 search observations

These templates cover the 48 UTC hours from December 3, 2026 at 00:00 through December 5 at 00:00. Installation and activation belong to the project release operator. This directory contains no activation hook.

| UTC                   | Scheduled work                                                                         |
| --------------------- | -------------------------------------------------------------------------------------- |
| Dec 3 00:12 and 00:16 | The December 1 buyer and candidate timers can settle their final hour.                 |
| Dec 3 01:12 and 01:16 | The December 3 buyer and candidate timers first collect the hour that closed at 01:00. |
| Dec 5 00:05           | Signed-in SSR capture becomes eligible for its 48 receipts.                            |
| Dec 5 00:12 and 00:16 | The final buyer and candidate hour becomes due.                                        |
| Dec 5 00:35           | Private archival may start once both primary final markers exist.                      |
| Dec 8 00:00           | Source access and candidate measurement expire.                                        |
| Dec 21 12:35          | Last scheduled archive retry. The archive controller closes Dec 22 at 00:00.           |

## Release preflight

1. Pin the reviewed edge collector, source, sink and relay revisions. Verify with synthetic fixtures that the edge selector `JYI_SEARCH_WINDOW_START=2026-12-03T00:00:00Z` selects epoch **1796256000000** in the source POST, receipt keys, candidate admissions, manifests and offline judge. An unset edge selector selects December 1. Verify independent Dec3 project verifiers, bounds, staging, expiry and backup before scheduling. Preserve the Dec1 service versions, capabilities and admission records throughout their recovery interval.
2. Provision two fresh private resumable **small** VMs in the personal project scope. Use no account environment, creator logins, public ports or monitoring. Install the verified application under `/home/user/repo/edge` and its frozen dependencies before restricting egress. Use the following bindings. Each host starts with empty, owned mode-0700 evidence and role directories. Role files are mode 0600 and newline-free. Use independent Dec3 credentials and transfer them privately.

|                                             | Primary                                             | Candidate                                               |
| ------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------- |
| Boat name                                   | `junkyard-index-observation-dec03`                  | `junkyard-index-candidate-dec03`                        |
| Scheduler directory under `~/.local/state/` | `junkyard-observations-dec03`                       | `junkyard-candidate-observations-dec03`                 |
| Binding files                               | `vm-id`                                             | `vm-id`, `worker-version`                               |
| Guest Bun 1.4.4                             | `/home/user/toolchain/node_modules/.bin/bun`        | `/home/user/.bun/bin/bun`                               |
| Guest evidence                              | `/home/user/observations`                           | `/home/user/candidate-observations`                     |
| Guest role files                            | `/home/user/observation-roles/{buyer,ssr,receipts}` | `/home/user/candidate-observation-roles/{reader,relay}` |

3. On each stopped VM verify its distinct ID, exact name, retained snapshot and saved policy. On resume require enforced sandbox egress and Boat-only inbound with an empty inbound allowlist. The primary VM permits only `junkyardindex.com`. The candidate also permits `us-east-1.pg.psdb.cloud` and the three verified database gateway addresses `18.208.36.32`, `34.204.145.167` and `35.153.56.113`. Reconfirm the project endpoint, DNS, TLS and the column-only read grants before arming. A changed gateway requires the reviewed client and controller pins to be updated together. The candidate reader must attest the separate `jyi_buyer_witness_dec03` identity. Verify the immutable stage Worker version and preview in the deployment record.
4. Create the two scheduler directories in the table with mode 0700. Write each binding on one line in an owned mode-0600 regular file. Populate the new directories directly from the Dec3 provisioning record. Keep the old controls, role files, VM IDs and snapshots in place.
5. From `scripts/rewrite/boat-window`, the following stages **only the new files**. Inspect both service command lines, the dates in the table, the private bindings and the stopped VM identities before the release operator arms the four Dec3 timers.

```sh
install -d -m 0700 "$HOME/.local/libexec/junkyard-observations-dec03"
install -m 0700 wake.sh archive.py "$HOME/.local/libexec/junkyard-observations-dec03/"
mkdir -p "$HOME/.config/systemd/user"
install -m 0644 dec03/*.service dec03/*.timer "$HOME/.config/systemd/user/"
systemd-analyze --user verify dec03/*.service dec03/*.timer
```

## Retries and custody

The units pass the registered start directly to the controller. Each capture and isolated judge sets the selector inside its own guest process. A 15-minute service retry and the bounded recovery calendars invoke the normal collector. The primary VM serializes buyer, SSR and archive access on its own `wake.lock`. The candidate has a separate lock. A resume requests at most 900 seconds and each capture command has a 540-second deadline. The controller confirms the stop before writing `<vm-id>-1796256000000-<stream>.verified`.

Recovery reads the immutable receipt or locally staged bytes first. The candidate spends at most one scan admission per hour, checks at most two due slots per wake, and preserves an uncertain scan intent. Leave unverifiable slots missing. Never clear a marker or intent to repeat a physical acquisition. A missing admission acknowledgement requires recovery of the original evidence. The credential-free final judge runs with private networking and inaccessible role files.

The primary archive uses `~/.cache/junkyard-index/rewrite-oracles/boat-observations-1796256000000` (0700). It verifies 96 hours against their window-bound manifests on both sides, restricts judge summaries to numeric evidence and writes the immutable `confirmation.json` after the bound VM stops. Individual files are 0600. A digest conflict preserves the original. The optional retirement filename is `retire-<primary-vm-id>-1796256000000` in the Dec3 primary control directory. Supply the confirmation digest followed by a newline only after all required evidence is retained. A missing delete acknowledgement requires recovery of the original operation.

Retain the candidate VM separately. Under the candidate lock, stage its fixed `buyer-NN.json`, `candidate-NN.json` and `slots-NN.json` from its private evidence directory in an owner-only `boat-candidate-observations-1796256000000` archive alongside the primary archive. Use exclusive creation, preserve the original bytes and independently record and compare the guest and retained SHA-256 for every file. Compare all buyer hashes with the primary manifest. Preserve the original 16-entry slot ledgers and pinned Worker version. Record absent files by index and keep the snapshot on conflict. Exclude role files, raw logs and scan intents from the transfer. Rerun the credential-free candidate judge against this retained directory with the Dec3 selector and pinned version, and retain its report and custody digest before separately retiring that VM. [Candidate evidence and grants](../../../../docs/runbooks/december-candidate-witness.md)

## Rollback and cost

If a preflight fails, leave the new timers unarmed. To roll back an active Dec3 schedule, disable its four named timers and stop their four services, including queued service restarts. Allow their stop handlers to finish. Confirm both bound Dec3 VM IDs are stopped. Preserve evidence, operation IDs and snapshots, and revoke only the Dec3 verifiers, relay and SQL login after custody verification. Verify any authorized deletion to completion. The installed Dec1 units and their controls have separate names.

The templates add **$0/month fixed recurring cost**. For one window the previous estimate of 72 two-minute primary wakes was about $0.05 before included Boat capacity. Adding 48 two-minute candidate wakes gives about **$0.08** total on the same assumption. Recovery, archive transfers and longer SQL measurements add metered time. Record actual usage for each VM with `boat --org personal usage <vm-id>`. The initial envelopes are bounded at 96, plus two final manifests. The candidate admits at most 768 stage Worker searches and 96 independent SQL predicate scans. Vercel requests, private Blob and Redis operations, Worker invocations and PlanetScale compute use the existing project plans and may incur usage charges beyond included capacity. No plan upgrade is part of the schedule. [Primary workload estimate](../README.md)
