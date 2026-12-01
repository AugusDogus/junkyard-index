# Stricker private Container canary

The `stricker-canary` stage of the existing Alchemy stack prepares a private Basic Container, one Durable Object namespace and a manually invoked Workflow on a private Worker. The source is a generated Stricker card roster with 47,899,239 bytes and 12,456 vehicles per census. The daily inventory gate stays at 0 of 3. [Hollander placement measurements](hollanderstores-runtime.md)

The stage builds the existing crawler and its synthetic origin into a pinned linux/amd64 Bun image. The image context includes a Dockerfile and the single compiled server module. Ingress to the image is through its Durable Object. The Worker has no workers.dev URL, route or cron. The Container starts with internet access disabled. It can receive an empty `POST /verify` on port 8080. The application takes no external inventory input, publishes no user data and returns only aggregate counts. Concurrent requests share the same run within the process.

The hosting Durable Object caps the active verification at 100 seconds, sets a two-minute inactivity timer and explicitly destroys the instance when verification finishes or fails. Scale starts at zero with a maximum of one instance. The manual Workflow accepts one fixed instance ID and `{"mode":"synthetic"}`. It checks the response against an exact schema and has no step retries. Alchemy's container port helper may retry a transient connection error. The synthetic image safely coalesces those requests.

## Rehearsal

The image ran on Boat with 1 GiB of memory, no swap, 0.25 vCPU, a read-only root filesystem, a non-root user and Docker networking disabled. Verification took 14.85 seconds. It emitted all expected 12,330 vehicles, protected all 126 rejected identities and counted exactly 126 synthetic roster POSTs across the 63-yard census. The measured cgroup peak was 534,237,184 bytes with zero OOM events. The image used 3.741 CPU seconds. A second constrained Docker run completed in 11.198 seconds. Its two simultaneous calls returned the same receipt, which passed the Worker’s exact schema. The Alchemy-generated Worker module measured 390,799 bytes (SHA-256 `93d7de4719b32f9a1735649e52eec9595ffbc76e82c32d1fbc6aeb783c7e0818`). Network-isolated workerd checked its Durable Object and Workflow exports and returned empty HTTP 404s for all three tested public entry paths. These measurements apply to the Linux rehearsal. A deployed Cloudflare run will have its own cold start, routing and resource accounting.

The edge check evaluates the actual Alchemy stack with an empty local state. It verifies the resource graph and image binding, builds the Worker, and loads its actual Durable Object and Workflow exports in workerd. The default handler rejects ordinary HTTP access. Run the frozen checks and generate the image context on a disposable linux/amd64 host.

```sh
cd edge
bun install --frozen-lockfile
bun run check
bun run --cwd packages/crawlers canary:build
docker build --platform linux/amd64 -t junkyard-stricker-synthetic packages/crawlers/dist/stricker-canary
docker run --detach --name junkyard-stricker-synthetic --network none --read-only --user bun --cpus .25 --memory 1g --memory-swap 1g junkyard-stricker-synthetic
docker exec junkyard-stricker-synthetic bun -e 'const r=await fetch("http://127.0.0.1:8080/verify",{method:"POST"}); if(!r.ok) throw new Error(String(r.status)); console.log(await r.json())'
docker rm --force junkyard-stricker-synthetic
docker image rm junkyard-stricker-synthetic
```

## Deployed verification

Run with the dedicated project profile and existing project-owned Alchemy state. Inspect the stage plan before deployment. Its only resources are the image context build, Stricker image, private Worker and manual Workflow. The Worker metadata declares the single Durable Object class and Container binding.

```sh
cd edge/apps/hosted/cloud
bun --bun ./node_modules/.bin/alchemy plan --profile junkyard-index-rewrite --stage stricker-canary
bun --bun ./node_modules/.bin/alchemy deploy --profile junkyard-index-rewrite --stage stricker-canary
```

The stack reports the stage Worker and the Workflow name `junkyard-index-rewrite-stricker-synthetic-canary`. Through the account-scoped Cloudflare API, create one Workflow instance using `POST /accounts/{account_id}/workflows/{workflow_name}/instances` with the body below. A duplicate ID means the existing run should be inspected. Poll `GET /accounts/{account_id}/workflows/{workflow_name}/instances/stricker-synthetic-12456-v1` and retain the terminal aggregate result. [Workflow API](https://developers.cloudflare.com/api/resources/workflows/subresources/instances/methods/create/)

```json
{"id":"stricker-synthetic-12456-v1","params":{"mode":"synthetic"}}
```

A passing receipt records `synthetic: true`, source `hollanderstores`, yard `strickerauto`, 47,899,239 body bytes, 12,456 rows, 12,330 emitted, 126 protected and 126 roster POSTs. Inspect the exact canary instance and Container state after terminal completion. Use the same Alchemy state, stack, profile and stage to destroy this canary. Verify its Worker, Workflow and Container application are gone. The pinned Alchemy provider deletes the application and leaves its registry image. Record the exact canary repository and digest during deployment, remove the canary tag and confirm its removal. Retain only the scrubbed aggregate receipt. [Cloudflare image management](https://developers.cloudflare.com/containers/guides/image-management/)

```sh
./node_modules/.bin/alchemy destroy --stage stricker-canary --profile junkyard-index-rewrite
```

## Marginal cost

Preparing the canary changes Cloudflare and PlanetScale recurring cost by $0 per month. A deployed, idle, scale-from-zero canary incurs no Container compute while no instance runs. The managed image consumes part of the 50 GB shared registry quota. Cloudflare lists no separate retained-image price. This stage never connects to PlanetScale. [Container lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/) · [Registry limits](https://developers.cloudflare.com/containers/platform/limits/)

Basic allocates 1 GiB memory, 0.25 vCPU and 4 GB disk. After the included allocations, 120 running seconds at full CPU cost $0.0009336 for Container compute. That estimate uses 120 GiB-seconds at $0.0000025, 30 active vCPU-seconds at $0.000020 and 480 GB-seconds at $0.00000007. At idle while still running, the same period costs $0.0003336. Prepare and rehearse on Boat separately from any deployed charges. [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)

Actual invoice impact depends on remaining account-wide allowances. One run can cost $0 within those allowances. Crossing a Durable Object overage block can add $12.50 for duration and $0.15 for requests. Workers and Workflows share Worker request and CPU charges. Workflow steps and retained state have separate allowances. Budget $16 for a single short run confined to one billing period, including headroom for these other dimensions. Confirm the account's renewal window before any billed run near a boundary. Private billing balances and a live platform invocation are unverified. [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)
