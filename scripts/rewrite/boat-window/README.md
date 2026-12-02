# December buyer and SSR observations

The 48 UTC hours starting December 1, 2026 have independent buyer and signed-in SSR receipts. A dedicated Boat small VM captures reviewed envelopes from the two fixed project endpoints on junkyardindex.com. The owner-side timers resume the VM, invoke the collector and confirm a completed stop after each wake. The collector accepts no origin, query, SQL, simulated clock or arbitrary object path on the command line.

## Provision and arm

1. Start a private, resumable small project VM with no account environment, monitoring or public ports. Bootstrap the pinned repository and frozen edge dependencies from public package and repository origins using Bun 1.4.4. Set the VM network allowlist to junkyardindex.com with boat-only inbound and wait for enforcement.
2. On the VM, create owned mode-0700 directories /home/user/observation-roles and /home/user/observations. Create independent private files named buyer, ssr and receipts inside the role directory. Each contains 64 lowercase hex characters from 32 random bytes and no newline. Install only their SHA-256 verifiers in the project services. A lost VM requires new roles and verifier rotation. The receipt store survives that rotation.
3. Install wake.sh in ~/.local/libexec/junkyard-observations and the service and timer files in ~/.config/systemd/user. Put the VM ID on one line in ~/.local/state/junkyard-observations/vm-id, mode 0600, in a mode-0700 directory. The shell invokes ~/.local/bin/boat. The VM expects the repository under /home/user/repo and Bun at /home/user/toolchain/node_modules/.bin/bun.
4. After source and sink deployment, verify the sink's synthetic create, conflicting conditional create and exact readback on the dedicated VM. Enable the buyer and SSR timers. Disable the previous buyer and SSR timers and point their old services at the wake-only controller to prevent a manual start of a legacy collector. Retain all earlier evidence.
5. Check the loaded ExecStart and UTC next activations. Buyer collection starts December 1 at 01:12 UTC. SSR collection starts December 3 at 00:05 UTC. A failed capture retries after 15 minutes, subject to provider admission limits. Receipt writes close December 6 at 00:00 UTC.

## Read and recover

Each hour is identified by stream, zero-padded index and window start. Local staging preserves an acquired response before the first sink write. A sink GET retrieves a committed hour after lost local state. Conditional PUT and exact readback prevent replacement or false success. A missing or contradictory receipt leaves that hour incomplete. The collector prioritizes the newest eligible buyer hour while rolling log pages are still available, then catches up missing earlier hours. The service's private last-capture log identifies failed indices and redacted failure categories.

A final manifest contains 48 ordered SHA-256 hashes. The separate judge verifies the manifest and every local file while its network and role directory are inaccessible; it writes aggregate counts and the SSR archive on the VM. The source-only buyer report records missing candidate comparisons. An absent browser or SSR observation, an incomplete log bracket or a later inventory checkpoint cannot establish historical search parity.

The two streams make at most 96 initial source envelope downloads and 98 immutable sink objects including manifests. Source retries are capped by the admitting project. The VM stops between wakes. At 72 wakes of two minutes each the equivalent Boat usage is approximately $0.05 before included capacity. New recurring cost is $0 per month.

## Retention and retirement

Install archive.py next to wake.sh and install the archive service and timer in the same user-systemd directory. This controller only transfers the fixed reviewed hour files, two manifests and two numeric summaries using the Boat CLI. It takes the same VM lock as capture. It starts December 3 at 00:35 UTC, waits for both verified stream markers, and resumes incomplete transfers.

The archive lives in the mode-0700 project cache directory ~/.cache/junkyard-index/rewrite-oracles/boat-observations-1796083200000. It checks each extracted hour against its manifest, checks all 96 again on the VM, and writes confirmation.json after the VM has stopped. Missing files, conflicts or checksum failures keep the VM recoverable. No source or sink request is needed during this transfer.

When outstanding candidate work has finished, the project operator writes the SHA-256 of confirmation.json followed by a newline into the mode-0600 control file retire-<vm-id>-1796083200000. The archive job rechecks the retained data, the bound VM identity and its stopped state before requesting deletion. It records and verifies the deletion operation. A lost deletion acknowledgement requires locating the original Boat operation. The script preserves its submitted intent to avoid reissuing deletion.

The production project retires the three verifier roles December 6 at 00:00 UTC. Retention for the 288 separate source-stage keys and the 99 receipt-store keys runs inside the trusted project environment. Those Blob capabilities stay with the project. Each object present gets a private verified backup before the project's December 10 cleanup.

The separate candidate instance uses its own Boat VM, role files, host allowlist and control directory. Its hourly timer starts at 01:16 UTC. [Candidate setup, capture and retention](../../../docs/runbooks/december-candidate-witness.md)

The next 48 hours have separate installation, credentials, VM bindings and calendars. [December 3 and 4 observation templates](dec03/README.md)
