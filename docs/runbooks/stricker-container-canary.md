# Stricker private Container canary

The `stricker-canary` stage of the existing Alchemy stack prepares a private Basic Container, one Durable Object namespace and a manually invoked Workflow on a private Worker. The source is a generated Stricker card roster with 47,899,239 bytes and 12,456 vehicles per census. The daily inventory gate stays at 0 of 3. [Hollander placement measurements](hollanderstores-runtime.md)

Boat builds the existing crawler and its synthetic origin into a pinned linux/amd64 Bun image. The image context includes a Dockerfile and the single compiled server module. Ingress to the image is through its Durable Object. The Worker has no workers.dev URL, route or cron. The Container starts with internet access disabled. It can receive an empty `POST /verify` on port 8080. The application takes no external inventory input, publishes no user data and returns only aggregate counts. Concurrent requests share the same run within the process.

The hosting Durable Object caps the active verification at 100 seconds, sets a two-minute inactivity timer and explicitly destroys the instance when verification finishes or fails. Scale starts at zero with a maximum of one instance. The manual Workflow accepts one fixed instance ID and `{"mode":"synthetic"}`. It checks the response against an exact schema and has no step retries. Alchemy's container port helper may retry a transient connection error. The synthetic image safely coalesces those requests.

## Rehearsal

The image ran on Boat with 1 GiB of memory, no swap, 0.25 vCPU, a read-only root filesystem, a non-root user and Docker networking disabled. Verification took 14.85 seconds. It emitted all expected 12,330 vehicles, protected all 126 rejected identities and counted exactly 126 synthetic roster POSTs across the 63-yard census. The measured cgroup peak was 534,237,184 bytes with zero OOM events. The image used 3.741 CPU seconds. A second constrained Docker run completed in 11.198 seconds. Its two simultaneous calls returned the same receipt, which passed the Worker’s exact schema. The staged Alchemy Worker measured 390,444 bytes (SHA-256 `58bb24c948bc260ea8a719e8073f1aa15b187bd32e60a936135883b592d0e50b`). Network-isolated workerd checked its Durable Object and Workflow exports and returned empty HTTP 404s for all three tested public entry paths. These measurements apply to the Linux rehearsal. A deployed Cloudflare run will have its own cold start, routing and resource accounting.

## Prepare the release

From the reviewed clean worktree, export the source to a credential-free linux/amd64 Boat. Use the pinned Bun 1.4.4, a Docker buildx driver supporting OCI output, Python 3.11+ and a project-private release directory. Give the Boat access to the pinned Bun image and package registry. All application builds and tests run there.

```sh
git archive --format=tar --output=/tmp/stricker-source.tar HEAD .gitignore edge
boat scp /tmp/stricker-source.tar "$box:/home/user/stricker-source.tar"
```

On Boat, run the build script from that archive. The last line is the release manifest SHA-256. Record it directly from the build output.

```sh
export PATH="$HOME/.bun/bin:$PATH"
tar -xOf /home/user/stricker-source.tar edge/apps/hosted/cloud/scripts/build-stricker-release.sh |
  bash -s -- /home/user/stricker-source.tar /home/user/stricker-release
```

The frozen edge check synthesizes the source and staged versions of the same stack. Both declare a private Worker, one Container and a manual Workflow, with the Durable Object namespace bound to the Worker. Workerd loads the actual module and its exports. A separately exercised native Container provider created the synthetic application with the immutable image reference, zero Docker calls and zero registry authentication requests. The image copy sets mode 0644 so the non-root Bun user can read the module even when the release is built under a private umask. Before sealing, the producer loads the exact archived manifest, runs it without networking under Basic resource limits and checks its real response against the Worker receipt schema. The verified manifest was `sha256:65e81c8878be859952e45f2cb0ff5dfa03418a992376bf7d9e3b48c6d07abd4a`. [Pinned Container provider](https://unpkg.com/alchemy@2.0.0-beta.80/src/Cloudflare/Containers/ContainerProvider.ts)

Copy the four files to a private directory on the trusted host. Set `pin` to the independently recorded build output. Use the same reviewed Git revision and frozen dependency installation when applying or destroying. The canary imports only its own source and the pinned providers. A fresh owner worktree can reuse this project's existing installation by linking the two provider dependencies after the lockfiles compare equal.

```sh
umask 077
mkdir -p "$release"
for artifact in main.js release.json stricker.oci.tar stricker.oci.tar.digest; do
  boat scp "$box:/home/user/stricker-release/$artifact" "$release/$artifact"
done
cmp edge/bun.lock "$frozen_checkout/edge/bun.lock"
modules=edge/apps/hosted/cloud/node_modules
mkdir -p "$modules"
for dependency in alchemy effect; do
  test -e "$modules/$dependency" || ln -s "$frozen_checkout/$modules/$dependency" "$modules/$dependency"
done
control=edge/apps/hosted/cloud/scripts/stricker-release.py
python3 "$control" verify "$release" "$pin"
```

Use regctl v0.11.1 on the trusted host. The linux/amd64 executable from `docker.io/regclient/regctl:v0.11.1@sha256:6c756e866a46ae5b801ec9cd56575a8984a9e11d2cc1af0537b1968bcad50dd8` has SHA-256 `bce86818a118eab321519a145b83f1117e955a5cb60e0d286154db1b0934e47d`. The registry helper also uses Bash, jq, curl and Python. It streams the verified OCI archive directly to Cloudflare.

## Publish and apply

The Cloudflare registry credential endpoint accepts account-level registry permissions and a TTL in minutes. A repository scope is unavailable. Keep the project API credential provisioned through Executor and the temporary registry login on the trusted machine. The helper uses a private temporary login file and addresses only the project repository and tag. Use this Bash function with shell tracing disabled to supply a fresh five-minute login over stdin. [Registry credential API](https://developers.cloudflare.com/api/resources/containers/subresources/registries/subresources/credentials/methods/generate)

```sh
set +x
set -o pipefail
account=2eb48085dd191ee2016d4a0d28498a68
export CLOUDFLARE_ACCOUNT_ID="$account"
api="https://api.cloudflare.com/client/v4/accounts/$account"
registry_login() {
  curl -q --fail --silent --show-error --proto '=https' --config - \
    --json '{"permissions":["pull","push"],"expiration_minutes":5}' \
    "$api/containers/registries/registry.cloudflare.com/credentials" <<EOF | jq -ce '.result'
header = "Authorization: Bearer ${CLOUDFLARE_API_TOKEN:?}"
EOF
}
registry_login | python3 "$control" publish "$release" "$pin"
python3 "$control" plan "$release" "$pin"
```

Inspect the native plan for exactly `StrickerImage`, `StrickerCanary` and `StrickerCanaryRun`. The deployment uses Alchemy's native `script` upload, Worker migration, Container binding, Workflow and digest-qualified prepushed image handling. Alchemy resolves the project's exported account and token when both are set, or its named profile otherwise. The stage checks the resolved account and private state directory. Every operation fixes the named profile and stage and holds a private lock at `~/.local/state/junkyard-index/stricker-canary/operation.lock`. Its `.alchemy/state` and release pin must survive any interrupted operation. The native CLI uses the same directory throughout recovery. A synthetic rehearsal rejected two competing commands and verified that an independent parallel-stage state survived plan, apply and destroy.

```sh
python3 "$control" deploy "$release" "$pin"
```

## Invoke and destroy

Record the deployed Worker name and Container application ID from the native outputs and project stage state. With the trusted account credentials, submit exactly one `POST /accounts/{account_id}/workflows/junkyard-index-rewrite-stricker-synthetic-canary/instances` with this body. Check that the returned `result.id` equals `stricker-synthetic-12456-v1`. On a conflict, inspect the existing fixed instance. Poll the instance URL ending in `/instances/stricker-synthetic-12456-v1` until terminal. [Workflow API](https://developers.cloudflare.com/api/resources/workflows/subresources/instances/methods/create/)

```json
{"instance_id":"stricker-synthetic-12456-v1","params":{"mode":"synthetic"}}
```

The required receipt is `status=passed`, `synthetic=true`, source `hollanderstores`, yard `strickerauto`, 47,899,239 body bytes, 12,456 rows, 12,330 emitted, 126 protected, 126 roster POSTs and a nonnegative integer elapsed time. Preserve the aggregate receipt. On failure or timeout, record the terminal diagnostic and destroy the stage. Confirm the account's Worker script, Workflow and Container application lookups return absence for the recorded names and ID. Restore the pinned state if a destroy is interrupted.

```sh
python3 "$control" destroy "$release" "$pin"
registry_login | python3 "$control" unpublish "$release" "$pin"
```

Alchemy deletes the Container application. The registry helper separately verifies the exact tag digest, deletes only `junkyard-index-stricker-canary:synthetic-v1`, verifies tag absence and reports whether the manifest still resolves by digest. An untagged readable manifest remains a potential consumer of the shared registry quota. Account-wide garbage collection affects other projects and is outside this operation. [Cloudflare image management](https://developers.cloudflare.com/containers/guides/image-management/)

## Cloudflare verification, December 1, 2026

The private Stricker Workflow completed at 01:21:00.938 UTC. Its one successful step processed the synthetic 47,899,239-byte roster in 5,298 ms. End-to-end time was 7.172 seconds. It read 12,456 rows, emitted 12,330 vehicles, protected 126 identities and recorded 126 synthetic roster POSTs. The fixed run made zero yard requests. An earlier invocation sent the incorrect REST field, received a generated ID and stopped at the instance guard with zero steps.

Cloudflare served all 390,444 Worker bytes at the staged SHA-256 digest. The full upload started in 50 ms. Both workers.dev and previews were disabled. The Basic Container referenced the pinned OCI manifest and the Worker's Durable Object namespace. Alchemy created and destroyed all three resources.

After teardown, the Worker, Workflow definition and Container application each returned HTTP 404. The Durable Object namespace disappeared from the account list. The release tag was absent. Cloudflare still served the untagged digest and the two terminal Workflow execution records. The temporary project token was revoked. The isolated synthetic result qualifies the Basic Container for Stricker placement. The daily ingestion gate remains at 0 of 3.

## Marginal cost

Preparing the canary changes Cloudflare and PlanetScale recurring cost by $0 per month. A deployed, idle, scale-from-zero canary incurs no Container compute while no instance runs. The managed image consumes part of the 50 GB shared registry quota. Cloudflare lists no separate retained-image price. This stage never connects to PlanetScale. [Container lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/) · [Registry limits](https://developers.cloudflare.com/containers/platform/limits/)

Basic allocates 1 GiB memory, 0.25 vCPU and 4 GB disk. After the included allocations, 120 running seconds at full CPU cost $0.0009336 for Container compute. That estimate uses 120 GiB-seconds at $0.0000025, 30 active vCPU-seconds at $0.000020 and 480 GB-seconds at $0.00000007. At idle while still running, the same period costs $0.0003336. Prepare and rehearse on Boat separately from any deployed charges. [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)

Actual invoice impact depends on remaining account-wide allowances. One run can cost $0 within those allowances. Crossing a Durable Object overage block can add $12.50 for duration and $0.15 for requests. Workers and Workflows share Worker request and CPU charges. Workflow steps and retained state have separate allowances. Budget $16 for a single short run confined to one billing period, including headroom for these other dimensions. Confirm the account's renewal window before any billed run near a boundary. Cloudflare Workers Paid covered the December 1 run in the billing cycle through December 22. Incremental recurring cost was $0/month. The invoice impact of the short run and retained records is unverified. [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)
